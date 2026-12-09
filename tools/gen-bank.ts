import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ABSORBER,
  BACK,
  CELL_COUNT,
  EMPTY,
  PORT_COUNT,
  SLASH,
  canonicalBoardKey,
  computeSignature,
  encodeBoard,
  trace,
  type ObservableProbe,
} from '../src/shared/trace.ts';
import {
  countSolutions,
  countSolutionsPartial,
  minTouchingRays,
  selectOpeningPort,
} from '../src/server/solver.ts';

export const EPOCH_DATE = '2026-12-01';
export const BANK_DAYS = 1095;

type DaySpec = {
  k: number;
  aOptions: readonly number[];
  epMin: number;
  epMax: number;
};

type BankEntry = {
  d: string;
  b: string;
  k: number;
  a: number;
  ep: number;
  par: number;
  op: number;
};

class Sha256Prng {
  private readonly seed: string;
  private counter = 0;
  private buf: Buffer = Buffer.alloc(0);
  private offset = 0;

  constructor(seed: string) {
    this.seed = seed;
  }

  private refill(): void {
    this.buf = createHash('sha256')
      .update(`${this.seed}:${this.counter}`)
      .digest();
    this.counter += 1;
    this.offset = 0;
  }

  nextUint32(): number {
    if (this.offset + 4 > this.buf.length) {
      this.refill();
    }
    const val = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return val;
  }

  nextInt(maxExclusive: number): number {
    return this.nextUint32() % maxExclusive;
  }
}

function addDaysUtc(isoDate: string, days: number): string {
  const parts = isoDate.split('-');
  const y = Number(parts[0] ?? 2026);
  const m = Number(parts[1] ?? 12);
  const d = Number(parts[2] ?? 1);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function getUtcWeekday(isoDate: string): number {
  const parts = isoDate.split('-');
  const y = Number(parts[0] ?? 2026);
  const m = Number(parts[1] ?? 12);
  const d = Number(parts[2] ?? 1);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function getDaySpec(weekday: number): DaySpec {
  switch (weekday) {
    case 1: // Mon
      return { k: 3, aOptions: [1], epMin: 2, epMax: 5 };
    case 2: // Tue
      return { k: 3, aOptions: [0, 1], epMin: 3, epMax: 6 };
    case 3: // Wed
      return { k: 4, aOptions: [1], epMin: 4, epMax: 7 };
    case 4: // Thu
      return { k: 4, aOptions: [2], epMin: 4, epMax: 7 };
    case 5: // Fri
      return { k: 4, aOptions: [0], epMin: 4, epMax: 8 };
    case 6: // Sat
      return { k: 5, aOptions: [1], epMin: 5, epMax: 9 };
    case 0: // Sun
    default:
      return { k: 5, aOptions: [1, 2], epMin: 5, epMax: 10 };
  }
}

function randomBoard(rng: Sha256Prng, k: number, a: number): Uint8Array {
  const board = new Uint8Array(CELL_COUNT);
  const indices: number[] = [];
  for (let i = 0; i < CELL_COUNT; i++) indices.push(i);

  // Partial Fisher-Yates for k positions
  for (let i = 0; i < k; i++) {
    const j = i + rng.nextInt(CELL_COUNT - i);
    const tmp = indices[i] ?? i;
    indices[i] = indices[j] ?? j;
    indices[j] = tmp;
  }

  for (let i = 0; i < k; i++) {
    const pos = indices[i] ?? 0;
    if (i < a) {
      board[pos] = ABSORBER;
    } else {
      board[pos] = rng.nextInt(2) === 0 ? SLASH : BACK;
    }
  }
  return board;
}

function buildOneEditPerturbations(board: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const occupied: number[] = [];
  const empty: number[] = [];
  for (let i = 0; i < CELL_COUNT; i++) {
    const cell = board[i] ?? EMPTY;
    if (cell === EMPTY) empty.push(i);
    else occupied.push(i);
  }

  for (const idx of occupied) {
    const orig = board[idx] ?? EMPTY;
    // Flip object type in place
    for (const alt of [SLASH, BACK, ABSORBER]) {
      if (alt === orig) continue;
      const copy = new Uint8Array(board);
      copy[idx] = alt;
      out.push(copy);
    }
    // Move object to any empty cell (keeping type)
    for (const dst of empty) {
      const copy = new Uint8Array(board);
      copy[idx] = EMPTY;
      copy[dst] = orig;
      out.push(copy);
    }
  }
  return out;
}

function probeOutcomeKey(probe: ObservableProbe): number {
  if (probe.absorbed) return -probe.hops;
  return (probe.exit ?? 0) * 64 + probe.hops;
}

function computeCegisEntropyPar(
  board: Uint8Array,
  sig: readonly ObservableProbe[],
  k: number,
  a: number,
  op: number,
  rng: Sha256Prng
): number {
  const partialSig: Array<ObservableProbe | null> = new Array<ObservableProbe | null>(
    PORT_COUNT
  ).fill(null);
  const resolved = new Set<number>();

  const applyProbe = (p: number): void => {
    const res = sig[p];
    if (!res) return;
    partialSig[p] = res;
    resolved.add(p);
    if (!res.absorbed && res.exit !== null) {
      const rev = sig[res.exit];
      if (rev) {
        partialSig[res.exit] = rev;
        resolved.add(res.exit);
      }
    }
  };

  // Start with the free opening probe already revealed
  applyProbe(op);

  const opKey = probeOutcomeKey(sig[op]!);
  let pool: Uint8Array[] = [board];

  const perturbations = buildOneEditPerturbations(board);
  for (const cand of perturbations) {
    if (probeOutcomeKey(trace(cand, op)) === opKey) {
      pool.push(cand);
    }
  }
  for (let i = 0; i < 400; i++) {
    const cand = randomBoard(rng, k, a);
    if (probeOutcomeKey(trace(cand, op)) === opKey) {
      pool.push(cand);
    }
  }

  let ep = 0;

  while (ep < PORT_COUNT) {
    if (pool.length <= 1) {
      const check = countSolutionsPartial(partialSig, k, 2, board);
      if (check.count === 1) {
        return ep;
      }
      if (check.counterexample) {
        pool.push(check.counterexample);
      } else {
        // Should not happen if count >= 2, fall back safely
        break;
      }
    }

    let bestPort = -1;
    let bestEntropy = -1;
    const poolSize = pool.length;

    for (let p = 0; p < PORT_COUNT; p++) {
      if (resolved.has(p)) continue;
      const counts = new Map<number, number>();
      for (let i = 0; i < poolSize; i++) {
        const cand = pool[i];
        if (!cand) continue;
        const key = probeOutcomeKey(trace(cand, p));
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      let entropy = 0;
      for (const cnt of counts.values()) {
        const prob = cnt / poolSize;
        entropy -= prob * Math.log2(prob);
      }
      if (entropy > bestEntropy + 1e-12) {
        bestEntropy = entropy;
        bestPort = p;
      }
    }

    if (bestPort === -1) break;

    ep += 1;
    applyProbe(bestPort);
    const targetKey = probeOutcomeKey(sig[bestPort]!);
    pool = pool.filter((cand) => probeOutcomeKey(trace(cand, bestPort)) === targetKey);
  }

  return ep;
}

function generateDay(
  date: string,
  recentCanonKeys: ReadonlySet<string>
): { entry: BankEntry; canonKey: string } {
  const weekday = getUtcWeekday(date);
  const spec = getDaySpec(weekday);
  const rng = new Sha256Prng(`SONDE_2026_V1:${date}`);

  for (let attempt = 0; attempt < 5000; attempt++) {
    const a = spec.aOptions[rng.nextInt(spec.aOptions.length)] ?? spec.aOptions[0] ?? 1;
    const board = randomBoard(rng, spec.k, a);
    const sig = computeSignature(board);

    // Invariant 3: At least 1 ray has bounces >= 2
    let hasMultiBounce = false;
    for (let p = 0; p < PORT_COUNT; p++) {
      const r = sig[p];
      if (r && r.bounces >= 2) {
        hasMultiBounce = true;
        break;
      }
    }
    if (!hasMultiBounce) continue;

    // Invariant 2: Every placed object touched by >= 2 distinct rays
    if (minTouchingRays(board) < 2) continue;

    // Invariant 4: D4 canonical key not in previous 90 days
    const canonKey = canonicalBoardKey(board);
    if (recentCanonKeys.has(canonKey)) continue;

    // Invariant 1: Globally unique solution
    if (countSolutions(sig, spec.k, 2) !== 1) continue;

    // Invariant 5: Deterministic opening port with bounces >= 1 && !absorbed
    const op = selectOpeningPort(board, rng.nextUint32());

    // CEGIS Entropy-Par
    const ep = computeCegisEntropyPar(board, sig, spec.k, a, op, rng);

    // Check target ep range (relax slightly only if extreme attempts)
    const relax = attempt > 1500 ? 1 : 0;
    if (ep < spec.epMin - relax || ep > spec.epMax + relax) {
      continue;
    }

    return {
      entry: {
        d: date,
        b: encodeBoard(board),
        k: spec.k,
        a,
        ep,
        par: ep + 2,
        op,
      },
      canonKey,
    };
  }

  throw new Error(`Failed to generate valid puzzle for ${date}`);
}

function main(): void {
  const startMs = Date.now();
  const entries: BankEntry[] = [];
  const rollingKeys: string[] = [];
  const recentSet = new Set<string>();
  const epByDay = new Map<number, number[]>();

  for (let dayIdx = 0; dayIdx < BANK_DAYS; dayIdx++) {
    const date = addDaysUtc(EPOCH_DATE, dayIdx);
    const { entry, canonKey } = generateDay(date, recentSet);
    entries.push(entry);

    rollingKeys.push(canonKey);
    recentSet.add(canonKey);
    if (rollingKeys.length > 90) {
      const evicted = rollingKeys.shift();
      if (evicted !== undefined && !rollingKeys.includes(evicted)) {
        recentSet.delete(evicted);
      }
    }

    const wd = getUtcWeekday(date);
    const arr = epByDay.get(wd) ?? [];
    arr.push(entry.ep);
    epByDay.set(wd, arr);
  }

  const lines: string[] = [
    '// AUTO-GENERATED by tools/gen-bank.ts — DO NOT EDIT MANUALLY',
    '// SERVER-ONLY: Never import this file from src/client/ or src/shared/.',
    '',
    'export type BankEntry = {',
    '  readonly d: string;',
    '  readonly b: string;',
    '  readonly k: number;',
    '  readonly a: number;',
    '  readonly ep: number;',
    '  readonly par: number;',
    '  readonly op: number;',
    '};',
    '',
    `export const EPOCH_DATE = '${EPOCH_DATE}';`,
    `export const BANK_DAYS = ${BANK_DAYS};`,
    '',
    'export const PUZZLE_BANK: readonly BankEntry[] = [',
  ];

  for (const e of entries) {
    lines.push(
      `  { d: '${e.d}', b: '${e.b}', k: ${e.k}, a: ${e.a}, ep: ${e.ep}, par: ${e.par}, op: ${e.op} },`
    );
  }

  lines.push('];');
  lines.push('');

  const outPath = resolve(import.meta.dirname, '..', 'src', 'server', 'bank.ts');
  writeFileSync(outPath, lines.join('\n'), 'utf8');

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  console.log(`Generated ${entries.length} days (${EPOCH_DATE} .. ${entries[entries.length - 1]?.d}) in ${elapsedSec}s -> ${outPath}`);

  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  for (let wd = 0; wd < 7; wd++) {
    const arr = epByDay.get(wd) ?? [];
    const min = Math.min(...arr);
    const max = Math.max(...arr);
    const avg = (arr.reduce((s, v) => s + v, 0) / Math.max(1, arr.length)).toFixed(2);
    console.log(`  ${dayNames[wd]}: n=${arr.length}, ep min=${min}, max=${max}, avg=${avg}`);
  }
}

main();
