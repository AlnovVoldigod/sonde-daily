export const GRID_SIZE = 5;
export const CELL_COUNT = 25;
export const PORT_COUNT = 20;
export const MAX_HOPS = 52;

export const EMPTY = 0;
export const SLASH = 1;
export const BACK = 2;
export const ABSORBER = 3;
export const UNKNOWN = 255;

export type ConcreteCell =
  | typeof EMPTY
  | typeof SLASH
  | typeof BACK
  | typeof ABSORBER;
export type CellValue = ConcreteCell | typeof UNKNOWN;

export type PortEntry = {
  r: number;
  c: number;
  dr: number;
  dc: number;
};

export type ProbeResult = {
  port: number;
  exit: number | null;
  hops: number;
  absorbed: boolean;
  bounces: number;
};

export type PathStep = {
  r: number;
  c: number;
  inDr: number;
  inDc: number;
  outDr: number;
  outDc: number;
  cell: number;
};

export type TracePathResult = ProbeResult & {
  path: PathStep[];
};

export type ObservableProbe = {
  port: number;
  exit: number | null;
  hops: number;
  absorbed: boolean;
};

export type CheckMarksResult = {
  conflictPorts: number[];
  totalChecked: number;
};

export function portEntry(port: number): PortEntry {
  if (port >= 0 && port < 5) {
    return { r: -1, c: port, dr: 1, dc: 0 };
  }
  if (port >= 5 && port < 10) {
    return { r: port - 5, c: GRID_SIZE, dr: 0, dc: -1 };
  }
  if (port >= 10 && port < 15) {
    return { r: GRID_SIZE, c: 14 - port, dr: -1, dc: 0 };
  }
  if (port >= 15 && port < 20) {
    return { r: 19 - port, c: -1, dr: 0, dc: 1 };
  }
  throw new Error(`Invalid port: ${port}`);
}

export function portAtExit(r: number, c: number): number {
  if (r < 0) return c;
  if (c >= GRID_SIZE) return 5 + r;
  if (r >= GRID_SIZE) return 14 - c;
  if (c < 0) return 19 - r;
  throw new Error(`Cell (${r}, ${c}) is not an exit position`);
}

export function oppositePort(port: number): number {
  if (port >= 0 && port < 5) return 14 - port;
  if (port >= 5 && port < 10) return 24 - port;
  if (port >= 10 && port < 15) return 14 - port;
  if (port >= 15 && port < 20) return 24 - port;
  throw new Error(`Invalid port: ${port}`);
}

export function formatPortLabel(port: number): string {
  if (port >= 0 && port < 5) return `Top-${port + 1}`;
  if (port >= 5 && port < 10) return `Right-${port - 4}`;
  if (port >= 10 && port < 15) return `Bottom-${15 - port}`;
  if (port >= 15 && port < 20) return `Left-${20 - port}`;
  return `Port-${port}`;
}

export function trace(board: Uint8Array, port: number): ProbeResult {
  const entry = portEntry(port);
  let r = entry.r;
  let c = entry.c;
  let dr = entry.dr;
  let dc = entry.dc;
  let hops = 0;
  let bounces = 0;

  while (hops < MAX_HOPS) {
    r += dr;
    c += dc;
    if (r < 0 || r >= GRID_SIZE || c < 0 || c >= GRID_SIZE) {
      return {
        port,
        exit: portAtExit(r, c),
        hops,
        absorbed: false,
        bounces,
      };
    }
    hops += 1;
    const cell = board[r * GRID_SIZE + c] ?? EMPTY;
    if (cell === ABSORBER) {
      return {
        port,
        exit: null,
        hops,
        absorbed: true,
        bounces,
      };
    }
    if (cell === SLASH) {
      const nextDr = -dc;
      const nextDc = -dr;
      dr = nextDr;
      dc = nextDc;
      bounces += 1;
    } else if (cell === BACK) {
      const nextDr = dc;
      const nextDc = dr;
      dr = nextDr;
      dc = nextDc;
      bounces += 1;
    }
  }

  return {
    port,
    exit: null,
    hops,
    absorbed: true,
    bounces,
  };
}

export function traceWithPath(
  board: Uint8Array,
  port: number
): TracePathResult {
  const entry = portEntry(port);
  let r = entry.r;
  let c = entry.c;
  let dr = entry.dr;
  let dc = entry.dc;
  let hops = 0;
  let bounces = 0;
  const path: PathStep[] = [];

  while (hops < MAX_HOPS) {
    r += dr;
    c += dc;
    if (r < 0 || r >= GRID_SIZE || c < 0 || c >= GRID_SIZE) {
      return {
        port,
        exit: portAtExit(r, c),
        hops,
        absorbed: false,
        bounces,
        path,
      };
    }
    hops += 1;
    const inDr = dr;
    const inDc = dc;
    const cell = board[r * GRID_SIZE + c] ?? EMPTY;
    if (cell === ABSORBER) {
      path.push({ r, c, inDr, inDc, outDr: 0, outDc: 0, cell });
      return {
        port,
        exit: null,
        hops,
        absorbed: true,
        bounces,
        path,
      };
    }
    if (cell === SLASH) {
      const nextDr = -dc;
      const nextDc = -dr;
      dr = nextDr;
      dc = nextDc;
      bounces += 1;
    } else if (cell === BACK) {
      const nextDr = dc;
      const nextDc = dr;
      dr = nextDr;
      dc = nextDc;
      bounces += 1;
    }
    path.push({ r, c, inDr, inDc, outDr: dr, outDc: dc, cell });
  }

  return {
    port,
    exit: null,
    hops,
    absorbed: true,
    bounces,
    path,
  };
}

export function computeSignature(board: Uint8Array): ProbeResult[] {
  const sig: ProbeResult[] = [];
  for (let p = 0; p < PORT_COUNT; p++) {
    sig.push(trace(board, p));
  }
  return sig;
}

export function signaturesEqual(
  a: readonly ObservableProbe[],
  b: readonly ObservableProbe[]
): boolean {
  if (a.length !== PORT_COUNT || b.length !== PORT_COUNT) {
    return false;
  }
  for (let i = 0; i < PORT_COUNT; i++) {
    const pa = a[i];
    const pb = b[i];
    if (!pa || !pb) return false;
    if (
      pa.exit !== pb.exit ||
      pa.hops !== pb.hops ||
      pa.absorbed !== pb.absorbed
    ) {
      return false;
    }
  }
  return true;
}

export function encodeBoard(board: Uint8Array): string {
  if (board.length !== CELL_COUNT) {
    throw new Error(`Expected ${CELL_COUNT} cells, got ${board.length}`);
  }
  let bits = 0n;
  for (let i = 0; i < CELL_COUNT; i++) {
    const val = BigInt((board[i] ?? EMPTY) & 3);
    bits |= val << BigInt(i * 2);
  }
  return bits.toString(36);
}

export function decodeBoard(encoded: string): Uint8Array {
  const cleaned = encoded.trim().toLowerCase();
  if (cleaned.length === 0) {
    throw new Error('Empty board encoding');
  }
  let bits = 0n;
  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i);
    let digit: number;
    if (code >= 48 && code <= 57) {
      digit = code - 48;
    } else if (code >= 97 && code <= 122) {
      digit = code - 87;
    } else {
      throw new Error(`Invalid base-36 character in board encoding: ${encoded}`);
    }
    bits = bits * 36n + BigInt(digit);
  }
  const maxExclusive = 1n << BigInt(CELL_COUNT * 2);
  if (bits < 0n || bits >= maxExclusive) {
    throw new Error(`Board encoding out of 50-bit range: ${encoded}`);
  }
  const board = new Uint8Array(CELL_COUNT);
  for (let i = 0; i < CELL_COUNT; i++) {
    board[i] = Number((bits >> BigInt(i * 2)) & 3n);
  }
  return board;
}

export function boardToString(board: Uint8Array): string {
  if (board.length !== CELL_COUNT) {
    throw new Error(`Expected ${CELL_COUNT} cells, got ${board.length}`);
  }
  let out = '';
  for (let i = 0; i < CELL_COUNT; i++) {
    const cell = board[i] ?? EMPTY;
    if (cell === SLASH) {
      out += '/';
    } else if (cell === BACK) {
      out += '\\';
    } else if (cell === ABSORBER) {
      out += 'A';
    } else {
      out += '.';
    }
  }
  return out;
}

export function stringToBoard(str: string): Uint8Array {
  if (str.length !== CELL_COUNT) {
    throw new Error(`Board string must be ${CELL_COUNT} chars, got ${str.length}`);
  }
  const board = new Uint8Array(CELL_COUNT);
  for (let i = 0; i < CELL_COUNT; i++) {
    const ch = str.charAt(i);
    if (ch === '.') {
      board[i] = EMPTY;
    } else if (ch === '/') {
      board[i] = SLASH;
    } else if (ch === '\\') {
      board[i] = BACK;
    } else if (ch === 'A') {
      board[i] = ABSORBER;
    } else {
      throw new Error(`Invalid board character "${ch}" at index ${i}`);
    }
  }
  return board;
}

export function countObjects(board: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < CELL_COUNT; i++) {
    const cell = board[i] ?? EMPTY;
    if (cell === SLASH || cell === BACK || cell === ABSORBER) {
      count += 1;
    }
  }
  return count;
}

function swapMirror(cell: number): number {
  if (cell === SLASH) return BACK;
  if (cell === BACK) return SLASH;
  return cell;
}

export function transformBoard(board: Uint8Array, symmetry: number): Uint8Array {
  const out = new Uint8Array(CELL_COUNT);
  const n = GRID_SIZE - 1;
  // Symmetries 0..7 of D4:
  // 0: id (no swap)
  // 1: rot90 CW (swap)
  // 2: rot180 (no swap)
  // 3: rot270 CW (swap)
  // 4: flipH (swap)
  // 5: flipV (swap)
  // 6: transpose main diagonal \ (no swap)
  // 7: reflect anti-diagonal / (no swap)
  const shouldSwap =
    symmetry === 1 || symmetry === 3 || symmetry === 4 || symmetry === 5;

  for (let r = 0; r < GRID_SIZE; r++) {
    for (let c = 0; c < GRID_SIZE; c++) {
      let nr: number;
      let nc: number;
      switch (symmetry) {
        case 0:
          nr = r;
          nc = c;
          break;
        case 1:
          nr = c;
          nc = n - r;
          break;
        case 2:
          nr = n - r;
          nc = n - c;
          break;
        case 3:
          nr = n - c;
          nc = r;
          break;
        case 4:
          nr = r;
          nc = n - c;
          break;
        case 5:
          nr = n - r;
          nc = c;
          break;
        case 6:
          nr = c;
          nc = r;
          break;
        case 7:
          nr = n - c;
          nc = n - r;
          break;
        default:
          throw new Error(`Invalid D4 symmetry index: ${symmetry}`);
      }
      const raw = board[r * GRID_SIZE + c] ?? EMPTY;
      out[nr * GRID_SIZE + nc] = shouldSwap ? swapMirror(raw) : raw;
    }
  }
  return out;
}

export function canonicalBoardKey(board: Uint8Array): string {
  let best = '';
  for (let s = 0; s < 8; s++) {
    const key = boardToString(transformBoard(board, s));
    if (s === 0 || key < best) {
      best = key;
    }
  }
  return best;
}

function canUnknownExitNow(
  r: number,
  c: number,
  dr: number,
  dc: number,
  expectedExit: number | null
): boolean {
  if (expectedExit === null) return false;
  const candidates: ReadonlyArray<[number, number]> = [
    [dr, dc],
    [-dc, -dr],
    [dc, dr],
  ];
  for (const [ndr, ndc] of candidates) {
    const nr = r + ndr;
    const nc = c + ndc;
    if (nr < 0 || nr >= GRID_SIZE || nc < 0 || nc >= GRID_SIZE) {
      if (portAtExit(nr, nc) === expectedExit) {
        return true;
      }
    }
  }
  return false;
}

function isDirectionConflicting(
  marks: Uint8Array,
  startPort: number,
  expectedExit: number | null,
  expectedHops: number,
  expectedAbsorbed: boolean,
  treatUnmarkedAsEmpty: boolean
): boolean {
  const entry = portEntry(startPort);
  let r = entry.r;
  let c = entry.c;
  let dr = entry.dr;
  let dc = entry.dc;
  let hops = 0;

  while (hops < MAX_HOPS) {
    r += dr;
    c += dc;
    if (r < 0 || r >= GRID_SIZE || c < 0 || c >= GRID_SIZE) {
      if (expectedAbsorbed) return true;
      return portAtExit(r, c) !== expectedExit || hops !== expectedHops;
    }
    hops += 1;
    if (hops > expectedHops) {
      return true;
    }
    const raw = marks[r * GRID_SIZE + c] ?? UNKNOWN;
    const cell = raw === UNKNOWN && treatUnmarkedAsEmpty ? EMPTY : raw;

    if (cell === UNKNOWN) {
      if (hops === expectedHops) {
        if (expectedAbsorbed) {
          return false;
        }
        return !canUnknownExitNow(r, c, dr, dc, expectedExit);
      }
      return false;
    }

    if (cell === ABSORBER) {
      return !expectedAbsorbed || hops !== expectedHops;
    }

    if (expectedAbsorbed && hops === expectedHops) {
      return true;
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

  return true;
}

export function checkMarksAgainstProbes(
  marks: Uint8Array,
  probes: readonly ObservableProbe[],
  placedCount: number,
  targetK: number
): CheckMarksResult {
  const treatUnmarkedAsEmpty = placedCount === targetK;
  const conflictPorts: number[] = [];

  for (const probe of probes) {
    let conflicts = isDirectionConflicting(
      marks,
      probe.port,
      probe.exit,
      probe.hops,
      probe.absorbed,
      treatUnmarkedAsEmpty
    );

    if (!conflicts && !probe.absorbed && probe.exit !== null) {
      conflicts = isDirectionConflicting(
        marks,
        probe.exit,
        probe.port,
        probe.hops,
        false,
        treatUnmarkedAsEmpty
      );
    }

    if (conflicts) {
      conflictPorts.push(probe.port);
    }
  }

  return {
    conflictPorts,
    totalChecked: probes.length,
  };
}
