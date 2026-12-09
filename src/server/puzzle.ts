import { createHash } from 'node:crypto';
import { context, redis } from '@devvit/web/server';
import {
  ABSORBER,
  BACK,
  CELL_COUNT,
  PORT_COUNT,
  SLASH,
  computeSignature,
  decodeBoard,
  encodeBoard,
  type ProbeResult,
} from '../shared/trace.ts';
import type { DifficultyTier, PublicProbe } from '../shared/api.ts';
import { EPOCH_DATE, PUZZLE_BANK } from './bank.ts';
import {
  countSolutions,
  minTouchingRays,
  selectOpeningPort,
} from './solver.ts';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MS_PER_DAY = 86_400_000;
const POST_DATE_TTL_SECONDS = 365 * 24 * 60 * 60;

export type ResolvedPuzzle = {
  date: string;
  tier: DifficultyTier;
  stateScope: string;
  puzzleNumber: number;
  weekday: string;
  encodedBoard: string;
  board: Uint8Array;
  k: number;
  a: number;
  ep: number;
  par: number;
  op: number;
  signature: ProbeResult[];
  opening: PublicProbe;
};

export function getTierForK(k: number): DifficultyTier {
  if (k <= 3) return 'easy';
  if (k === 4) return 'med';
  return 'hard';
}

export function parseDifficultyTier(value: unknown): DifficultyTier | undefined {
  if (value === 'easy' || value === 'med' || value === 'hard') {
    return value;
  }
  return undefined;
}

export function toPublicProbe(probe: ProbeResult): PublicProbe {
  return {
    port: probe.port,
    exit: probe.exit,
    hops: probe.hops,
    absorbed: probe.absorbed,
  };
}

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parts = value.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) {
    return false;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(dt.getTime())) return false;
  return dt.toISOString().slice(0, 10) === value;
}

export function getTodayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function parseUtcDateMs(date: string): number {
  const parts = date.split('-');
  const y = Number(parts[0] ?? 2026);
  const m = Number(parts[1] ?? 12);
  const d = Number(parts[2] ?? 1);
  return Date.UTC(y, m - 1, d);
}

export function addDaysUtc(date: string, deltaDays: number): string {
  const ms = parseUtcDateMs(date) + deltaDays * MS_PER_DAY;
  return new Date(ms).toISOString().slice(0, 10);
}

export function getWeekdayShort(date: string): string {
  const day = new Date(parseUtcDateMs(date)).getUTCDay();
  return WEEKDAYS[day] ?? 'Mon';
}

export function getPuzzleNumber(date: string): number {
  const diffDays = Math.floor(
    (parseUtcDateMs(date) - parseUtcDateMs(EPOCH_DATE)) / MS_PER_DAY
  );
  return Math.max(1, diffDays + 1);
}

function generateTierPuzzle(
  date: string,
  tier: DifficultyTier,
  isCanonical: boolean
): ResolvedPuzzle {
  const day = new Date(parseUtcDateMs(date)).getUTCDay();
  const k = tier === 'easy' ? 3 : tier === 'med' ? 4 : 5;
  const a =
    tier === 'easy'
      ? day % 2 === 0
        ? 0
        : 1
      : tier === 'med'
        ? 1
        : day === 0
          ? 2
          : 1;
  const stateScope = isCanonical ? date : `${date}:${tier}`;

  let counter = 0;
  let buf = Buffer.alloc(0);
  let offset = 0;
  const nextUint32 = (): number => {
    if (offset + 4 > buf.length) {
      buf = createHash('sha256')
        .update(
          isCanonical
            ? `SONDE_FALLBACK_V1:${date}:${counter}`
            : `SONDE_TIER_V1:${date}:${tier}:${counter}`
        )
        .digest();
      counter += 1;
      offset = 0;
    }
    const val = buf.readUInt32BE(offset);
    offset += 4;
    return val;
  };

  for (let attempt = 0; attempt < 4000; attempt++) {
    const board = new Uint8Array(CELL_COUNT);
    const indices: number[] = [];
    for (let i = 0; i < CELL_COUNT; i++) indices.push(i);
    for (let i = 0; i < k; i++) {
      const j = i + (nextUint32() % (CELL_COUNT - i));
      const tmp = indices[i] ?? i;
      indices[i] = indices[j] ?? j;
      indices[j] = tmp;
    }
    for (let i = 0; i < k; i++) {
      const pos = indices[i] ?? 0;
      board[pos] = i < a ? ABSORBER : nextUint32() % 2 === 0 ? SLASH : BACK;
    }

    const sig = computeSignature(board);
    let hasMultiBounce = false;
    for (let p = 0; p < PORT_COUNT; p++) {
      const r = sig[p];
      if (r && r.bounces >= 2) {
        hasMultiBounce = true;
        break;
      }
    }
    if (!hasMultiBounce) continue;
    if (minTouchingRays(board) < 2) continue;
    if (countSolutions(sig, k, 2) !== 1) continue;

    const op = selectOpeningPort(board, nextUint32());
    const ep = k === 3 ? 3 : k === 4 ? 4 : 5;
    const par = ep + 2;
    const openingProbe = sig[op];
    if (!openingProbe) continue;

    return {
      date,
      tier,
      stateScope,
      puzzleNumber: getPuzzleNumber(date),
      weekday: getWeekdayShort(date),
      encodedBoard: encodeBoard(board),
      board,
      k,
      a,
      ep,
      par,
      op,
      signature: sig,
      opening: toPublicProbe(openingProbe),
    };
  }

  // Ultimate deterministic guard: pick a matching-K entry from PUZZLE_BANK
  const matching = PUZZLE_BANK.filter((e) => getTierForK(e.k) === tier);
  const pool = matching.length > 0 ? matching : PUZZLE_BANK;
  const fallbackIdx =
    Math.abs(Math.floor(parseUtcDateMs(date) / MS_PER_DAY)) % pool.length;
  const entry = pool[fallbackIdx]!;
  const board = decodeBoard(entry.b);
  const sig = computeSignature(board);
  return {
    date,
    tier,
    stateScope,
    puzzleNumber: getPuzzleNumber(date),
    weekday: getWeekdayShort(date),
    encodedBoard: entry.b,
    board,
    k: entry.k,
    a: entry.a,
    ep: entry.ep,
    par: entry.par,
    op: entry.op,
    signature: sig,
    opening: toPublicProbe(sig[entry.op]!),
  };
}

const MAX_TIER_CACHE_SIZE = 64;
const tierPuzzleCache = new Map<string, ResolvedPuzzle>();

function getCanonicalPuzzleForDate(date: string): ResolvedPuzzle {
  const idx = Math.floor(
    (parseUtcDateMs(date) - parseUtcDateMs(EPOCH_DATE)) / MS_PER_DAY
  );
  if (idx >= 0 && idx < PUZZLE_BANK.length) {
    const entry = PUZZLE_BANK[idx];
    if (entry && entry.d === date) {
      const board = decodeBoard(entry.b);
      const signature = computeSignature(board);
      const openingProbe = signature[entry.op];
      if (openingProbe) {
        return {
          date,
          tier: getTierForK(entry.k),
          stateScope: date,
          puzzleNumber: idx + 1,
          weekday: getWeekdayShort(date),
          encodedBoard: entry.b,
          board,
          k: entry.k,
          a: entry.a,
          ep: entry.ep,
          par: entry.par,
          op: entry.op,
          signature,
          opening: toPublicProbe(openingProbe),
        };
      }
    }
  }

  const day = new Date(parseUtcDateMs(date)).getUTCDay();
  const fallbackTier: DifficultyTier =
    day === 1 || day === 2 ? 'easy' : day === 0 || day === 6 ? 'hard' : 'med';
  const cacheKey = `${date}:canonical`;
  const cached = tierPuzzleCache.get(cacheKey);
  if (cached) return cached;
  const generated = generateTierPuzzle(date, fallbackTier, true);
  if (tierPuzzleCache.size >= MAX_TIER_CACHE_SIZE) {
    const oldestKey = tierPuzzleCache.keys().next().value;
    if (oldestKey !== undefined) {
      tierPuzzleCache.delete(oldestKey);
    }
  }
  tierPuzzleCache.set(cacheKey, generated);
  return generated;
}

export function getStateScopeForTier(
  date: string,
  tier: DifficultyTier
): string {
  const canonical = getCanonicalPuzzleForDate(date);
  return canonical.tier === tier ? date : `${date}:${tier}`;
}

export function getPuzzleForDate(
  date: string,
  requestedTier?: DifficultyTier
): ResolvedPuzzle {
  const canonical = getCanonicalPuzzleForDate(date);
  if (!requestedTier || requestedTier === canonical.tier) {
    return canonical;
  }

  const cacheKey = `${date}:${requestedTier}`;
  const cached = tierPuzzleCache.get(cacheKey);
  if (cached) return cached;

  const generated = generateTierPuzzle(date, requestedTier, false);
  if (tierPuzzleCache.size >= MAX_TIER_CACHE_SIZE) {
    const oldestKey = tierPuzzleCache.keys().next().value;
    if (oldestKey !== undefined) {
      tierPuzzleCache.delete(oldestKey);
    }
  }
  tierPuzzleCache.set(cacheKey, generated);
  return generated;
}

export type PostDateRedis = {
  get(key: string): Promise<string | undefined>;
  set(
    key: string,
    value: string,
    options?: { expiration?: Date }
  ): Promise<string>;
};

export type ResolvePostDateOptions = {
  readOnly?: boolean;
};

export async function resolvePostDate(
  postId: string | undefined,
  redisClient: PostDateRedis = redis,
  postDataOverride?: Record<string, unknown> | undefined,
  options?: ResolvePostDateOptions
): Promise<string> {
  if (!postId) {
    return getTodayUtcDate();
  }

  const redisKey = `post:${postId}`;
  const stored = await redisClient.get(redisKey);
  if (stored && isIsoDate(stored)) {
    return stored;
  }

  const postData =
    postDataOverride !== undefined ? postDataOverride : context.postData;
  if (postData && typeof postData === 'object') {
    const rawDate = postData['date'];
    if (typeof rawDate === 'string' && isIsoDate(rawDate)) {
      if (!options?.readOnly) {
        await redisClient.set(redisKey, rawDate, {
          expiration: new Date(Date.now() + POST_DATE_TTL_SECONDS * 1000),
        });
      }
      return rawDate;
    }
  }

  return getTodayUtcDate();
}
