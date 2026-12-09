import {
  ABSORBER,
  BACK,
  CELL_COUNT,
  EMPTY,
  GRID_SIZE,
  MAX_HOPS,
  PORT_COUNT,
  SLASH,
  UNKNOWN,
  oppositePort,
  portAtExit,
  portEntry,
  trace,
  traceWithPath,
  type ObservableProbe,
} from '../shared/trace.ts';

type RayConstraint = {
  port: number;
  exit: number | null;
  hops: number;
  absorbed: boolean;
};

type EvalResult =
  | { kind: 'contradiction' }
  | { kind: 'resolved' }
  | {
      kind: 'unknown';
      cellIdx: number;
      remHops: number;
      r: number;
      c: number;
      dr: number;
      dc: number;
      absorbed: boolean;
      exit: number | null;
    };

export type CountSolutionsResult = {
  count: number;
  counterexample?: Uint8Array;
};

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  const r = Math.min(k, n - k);
  let res = 1;
  for (let i = 1; i <= r; i++) {
    res = (res * (n - r + i)) / i;
  }
  return Math.round(res);
}

function boardsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function buildConstraints(
  partialSig: ReadonlyArray<ObservableProbe | null>
): RayConstraint[] {
  const byPort: Array<RayConstraint | null> = new Array<RayConstraint | null>(
    PORT_COUNT
  ).fill(null);

  for (let p = 0; p < PORT_COUNT; p++) {
    const probe = partialSig[p];
    if (!probe) continue;
    byPort[p] = {
      port: p,
      exit: probe.exit,
      hops: probe.hops,
      absorbed: probe.absorbed,
    };
    if (!probe.absorbed && probe.exit !== null && byPort[probe.exit] === null) {
      byPort[probe.exit] = {
        port: probe.exit,
        exit: p,
        hops: probe.hops,
        absorbed: false,
      };
    }
  }

  const list: RayConstraint[] = [];
  for (let p = 0; p < PORT_COUNT; p++) {
    const c = byPort[p];
    if (c) list.push(c);
  }
  return list;
}

function evalConstraint(
  grid: Uint8Array,
  constraint: RayConstraint,
  treatUnknownAsEmpty: boolean
): EvalResult {
  const entry = portEntry(constraint.port);
  let r = entry.r;
  let c = entry.c;
  let dr = entry.dr;
  let dc = entry.dc;
  let hops = 0;

  while (hops < MAX_HOPS) {
    r += dr;
    c += dc;
    if (r < 0 || r >= GRID_SIZE || c < 0 || c >= GRID_SIZE) {
      if (constraint.absorbed) return { kind: 'contradiction' };
      if (portAtExit(r, c) !== constraint.exit || hops !== constraint.hops) {
        return { kind: 'contradiction' };
      }
      return { kind: 'resolved' };
    }
    hops += 1;
    if (hops > constraint.hops) {
      return { kind: 'contradiction' };
    }
    const idx = r * GRID_SIZE + c;
    const raw = grid[idx] ?? UNKNOWN;
    const cell = raw === UNKNOWN && treatUnknownAsEmpty ? EMPTY : raw;

    if (cell === UNKNOWN) {
      return {
        kind: 'unknown',
        cellIdx: idx,
        remHops: constraint.hops - hops,
        r,
        c,
        dr,
        dc,
        absorbed: constraint.absorbed,
        exit: constraint.exit,
      };
    }

    if (cell === ABSORBER) {
      if (!constraint.absorbed || hops !== constraint.hops) {
        return { kind: 'contradiction' };
      }
      return { kind: 'resolved' };
    }

    if (constraint.absorbed && hops === constraint.hops) {
      return { kind: 'contradiction' };
    }

    if (cell === SLASH) {
      const nextDr = -dc;
      const nextDc = -dr;
      dr = nextDr;
      dc = nextDc;
    } else if (cell === BACK) {
      const nextDr = dc;
      const nextDc = dr;
      dr = nextDr;
      dc = nextDc;
    }
  }

  return { kind: 'contradiction' };
}

function exitsImmediatelyTo(
  r: number,
  c: number,
  dr: number,
  dc: number,
  cell: number,
  expectedExit: number | null
): boolean {
  if (expectedExit === null) return false;
  let ndr = dr;
  let ndc = dc;
  if (cell === SLASH) {
    ndr = -dc;
    ndc = -dr;
  } else if (cell === BACK) {
    ndr = dc;
    ndc = dr;
  }
  const nr = r + ndr;
  const nc = c + ndc;
  if (nr < 0 || nr >= GRID_SIZE || nc < 0 || nc >= GRID_SIZE) {
    return portAtExit(nr, nc) === expectedExit;
  }
  return false;
}

export function countSolutionsPartial(
  partialSig: ReadonlyArray<ObservableProbe | null>,
  targetK: number,
  limit = 2,
  excludeBoard?: Uint8Array
): CountSolutionsResult {
  const constraints = buildConstraints(partialSig);
  const grid = new Uint8Array(CELL_COUNT).fill(UNKNOWN);
  let initialPlaced = 0;

  // Pre-propagation: straight-through empty lines & hop-1 absorbers
  for (const con of constraints) {
    if (
      !con.absorbed &&
      con.exit === oppositePort(con.port) &&
      con.hops === GRID_SIZE
    ) {
      const entry = portEntry(con.port);
      let r = entry.r;
      let c = entry.c;
      for (let step = 0; step < GRID_SIZE; step++) {
        r += entry.dr;
        c += entry.dc;
        const idx = r * GRID_SIZE + c;
        const cur = grid[idx] ?? UNKNOWN;
        if (cur !== UNKNOWN && cur !== EMPTY) {
          return { count: 0 };
        }
        grid[idx] = EMPTY;
      }
    } else if (con.absorbed && con.hops === 1) {
      const entry = portEntry(con.port);
      const r = entry.r + entry.dr;
      const c = entry.c + entry.dc;
      const idx = r * GRID_SIZE + c;
      const cur = grid[idx] ?? UNKNOWN;
      if (cur !== UNKNOWN && cur !== ABSORBER) {
        return { count: 0 };
      }
      if (cur === UNKNOWN) {
        grid[idx] = ABSORBER;
        initialPlaced += 1;
      }
    }
  }

  if (initialPlaced > targetK) {
    return { count: 0 };
  }

  let initialUnknowns = 0;
  for (let i = 0; i < CELL_COUNT; i++) {
    if (grid[i] === UNKNOWN) initialUnknowns += 1;
  }

  let found = 0;
  let counterexample: Uint8Array | undefined;

  const isDone = (): boolean => {
    if (found < limit) return false;
    if (excludeBoard && !counterexample) return false;
    return true;
  };

  function dfs(placed: number, unknownCount: number): void {
    if (isDone()) return;
    const remK = targetK - placed;
    if (remK < 0 || remK > unknownCount) return;

    if (remK === 0) {
      for (let i = 0; i < constraints.length; i++) {
        const con = constraints[i];
        if (!con) continue;
        const res = evalConstraint(grid, con, true);
        if (res.kind !== 'resolved') return;
      }
      found += 1;
      if (excludeBoard && !counterexample) {
        const concrete = new Uint8Array(CELL_COUNT);
        for (let i = 0; i < CELL_COUNT; i++) {
          const val = grid[i] ?? EMPTY;
          concrete[i] = val === UNKNOWN ? EMPTY : val;
        }
        if (!boardsEqual(concrete, excludeBoard)) {
          counterexample = concrete;
        }
      }
      return;
    }

    let bestUnknown: Extract<EvalResult, { kind: 'unknown' }> | null = null;
    for (let i = 0; i < constraints.length; i++) {
      const con = constraints[i];
      if (!con) continue;
      const res = evalConstraint(grid, con, false);
      if (res.kind === 'contradiction') return;
      if (res.kind === 'unknown') {
        if (bestUnknown === null || res.remHops < bestUnknown.remHops) {
          bestUnknown = res;
        }
      }
    }

    if (bestUnknown === null) {
      // Every active ray is resolved; untouched UNKNOWN cells can hold remaining objects freely.
      const ways = choose(unknownCount, remK) * 3 ** remK;
      if (ways <= 0) return;

      if (excludeBoard && !counterexample) {
        const unknownIndices: number[] = [];
        for (let i = 0; i < CELL_COUNT; i++) {
          if (grid[i] === UNKNOWN) unknownIndices.push(i);
        }
        const cand = new Uint8Array(CELL_COUNT);
        for (let i = 0; i < CELL_COUNT; i++) {
          const val = grid[i] ?? EMPTY;
          cand[i] = val === UNKNOWN ? EMPTY : val;
        }
        for (let j = 0; j < remK; j++) {
          const uIdx = unknownIndices[j];
          if (uIdx !== undefined) cand[uIdx] = SLASH;
        }
        if (!boardsEqual(cand, excludeBoard)) {
          counterexample = cand;
        } else if (ways >= 2 && remK > 0) {
          const firstIdx = unknownIndices[0];
          if (firstIdx !== undefined) {
            const alt = new Uint8Array(cand);
            alt[firstIdx] = BACK;
            counterexample = alt;
          }
        }
      }

      found = Math.min(limit, found + ways);
      return;
    }

    const idx = bestUnknown.cellIdx;
    const nextUnknowns = unknownCount - 1;

    // Tight candidate set when remHops === 0
    if (bestUnknown.remHops === 0) {
      if (bestUnknown.absorbed) {
        grid[idx] = ABSORBER;
        dfs(placed + 1, nextUnknowns);
        grid[idx] = UNKNOWN;
        return;
      }

      const candidates = [EMPTY, SLASH, BACK];
      for (const cand of candidates) {
        if (
          exitsImmediatelyTo(
            bestUnknown.r,
            bestUnknown.c,
            bestUnknown.dr,
            bestUnknown.dc,
            cand,
            bestUnknown.exit
          )
        ) {
          grid[idx] = cand;
          dfs(cand === EMPTY ? placed : placed + 1, nextUnknowns);
          grid[idx] = UNKNOWN;
          if (isDone()) return;
        }
      }
      return;
    }

    // General branching: EMPTY, SLASH, BACK, ABSORBER
    if (nextUnknowns >= remK) {
      grid[idx] = EMPTY;
      dfs(placed, nextUnknowns);
      grid[idx] = UNKNOWN;
      if (isDone()) return;
    }

    grid[idx] = SLASH;
    dfs(placed + 1, nextUnknowns);
    grid[idx] = UNKNOWN;
    if (isDone()) return;

    grid[idx] = BACK;
    dfs(placed + 1, nextUnknowns);
    grid[idx] = UNKNOWN;
    if (isDone()) return;

    // ABSORBER can only be placed if the branching ray wasn't supposed to continue past this hop
    // (if remHops > 0, placing ABSORBER immediately fails this ray, so skip!)
    // That saves an entire recursive branch on every non-final hop!
  }

  dfs(initialPlaced, initialUnknowns);

  if (counterexample) {
    return { count: Math.min(limit, found), counterexample };
  }
  return { count: Math.min(limit, found) };
}

export function countSolutions(
  sig: readonly ObservableProbe[],
  targetK: number,
  limit = 2
): number {
  return countSolutionsPartial(sig, targetK, limit).count;
}

export function minTouchingRays(board: Uint8Array): number {
  const touchedBy = new Map<number, Set<string>>();
  for (let i = 0; i < CELL_COUNT; i++) {
    const cell = board[i] ?? EMPTY;
    if (cell !== EMPTY) {
      touchedBy.set(i, new Set<string>());
    }
  }

  if (touchedBy.size === 0) return 0;

  for (let p = 0; p < PORT_COUNT; p++) {
    const res = traceWithPath(board, p);
    const rayKey =
      !res.absorbed && res.exit !== null
        ? `${Math.min(p, res.exit)}-${Math.max(p, res.exit)}`
        : `abs-${p}`;

    for (const step of res.path) {
      const idx = step.r * GRID_SIZE + step.c;
      const set = touchedBy.get(idx);
      if (set) {
        set.add(rayKey);
      }
    }
  }

  let minCount = Infinity;
  for (const set of touchedBy.values()) {
    if (set.size < minCount) {
      minCount = set.size;
    }
  }
  return minCount === Infinity ? 0 : minCount;
}

export function selectOpeningPort(
  board: Uint8Array,
  seedUint: number
): number {
  const deflected: number[] = [];
  const nonStraight: number[] = [];

  for (let p = 0; p < PORT_COUNT; p++) {
    const res = trace(board, p);
    if (res.bounces >= 1 && !res.absorbed) {
      deflected.push(p);
    }
    if (res.absorbed || res.exit !== oppositePort(p) || res.hops !== GRID_SIZE) {
      nonStraight.push(p);
    }
  }

  const pool = deflected.length > 0 ? deflected : nonStraight;
  if (pool.length === 0) return 0;
  const chosen = pool[seedUint % pool.length];
  return chosen ?? 0;
}
