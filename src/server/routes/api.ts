import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { context, reddit, redis } from '@devvit/web/server';
import { isT1, type T1, type T2, type T3 } from '@devvit/web/shared';
import {
  ABSORBER,
  CELL_COUNT,
  PORT_COUNT,
  boardToString,
  checkMarksAgainstProbes,
  computeSignature,
  countObjects,
  signaturesEqual,
  stringToBoard,
} from '../../shared/trace.ts';
import { formatShareText } from '../../shared/share.ts';
import type {
  ApiErrorResponse,
  DifficultyTier,
  DraftMarksResponse,
  GameStatus,
  GiveUpResponse,
  HeatmapData,
  InitResponse,
  LeaderboardEntry,
  ProbeResponse,
  PublicProbe,
  ShareResponse,
  SplashResponse,
  StreakInfo,
  SubmitResponse,
  TierStatusMap,
} from '../../shared/api.ts';
import {
  addDaysUtc,
  getPuzzleForDate,
  getStateScopeForTier,
  getTodayUtcDate,
  parseDifficultyTier,
  parseUtcDateMs,
  resolvePostDate,
  toPublicProbe,
  type ResolvedPuzzle,
} from '../puzzle.ts';
import { buildCommunityHeatmap } from '../heatmap.ts';

const USER_STATE_TTL_SECONDS = 21 * 24 * 60 * 60;
const AGGREGATE_TTL_SECONDS = 90 * 24 * 60 * 60;
const STREAK_TTL_SECONDS = 365 * 24 * 60 * 60;
const USER_LOCK_TTL_MS = 10_000;
const STREAK_LOCK_TTL_MS = 5_000;
const MAX_WRONG_ATTEMPTS = 3;
const PENALTY_PER_MISS = 3;
const LB_TIME_BUCKET = 10_000_000;
const DRAFT_MARKS_RE = /^[?./\\A]{25}$/;

export type ApiContext = {
  postId?: T3 | undefined;
  userId?: T2 | undefined;
  loid?: string | undefined;
  username?: string | undefined;
  subredditName?: string | undefined;
  postData?: Record<string, unknown> | undefined;
};

export type ApiRedis = {
  get(key: string): Promise<string | undefined>;
  set(
    key: string,
    value: string,
    options?: { nx?: boolean; expiration?: Date }
  ): Promise<string>;
  del(...keys: string[]): Promise<void>;
  expire(key: string, seconds: number): Promise<void>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hSet(key: string, fieldValues: Record<string, string>): Promise<number>;
  hIncrBy(key: string, field: string, value: number): Promise<number>;
  zAdd(
    key: string,
    ...members: Array<{ member: string; score: number }>
  ): Promise<number>;
  zScore(key: string, member: string): Promise<number | undefined>;
  zRange(
    key: string,
    start: number | string,
    stop: number | string,
    options?: { by: 'rank' | 'score' | 'lex'; reverse?: boolean }
  ): Promise<Array<{ member: string; score: number }>>;
};

export type ApiRedditUser = {
  getUserFlairBySubreddit(
    subreddit: string
  ): Promise<{ flairText?: string | undefined } | undefined>;
};

export type ApiReddit = {
  submitComment(options: {
    id: T1 | T3;
    text: string;
    runAs?: 'APP' | 'USER';
  }): Promise<{ id: string }>;
  setUserFlair(options: {
    subredditName: string;
    username: string;
    text?: string;
  }): Promise<void>;
  getUserByUsername?: (
    username: string
  ) => Promise<ApiRedditUser | undefined>;
  getCurrentUsername?: () => Promise<string | undefined>;
};

export type ApiDeps = {
  getContext: () => ApiContext;
  redis: ApiRedis;
  reddit: ApiReddit;
  getTodayUtc?: () => string;
  getNowMs?: () => number;
};

export function computeFlairTier(streak: StreakInfo): string {
  if (streak.cur >= 100) return 'Principal';
  if (streak.cur >= 30 && streak.parPlus / Math.max(1, streak.wins) >= 0.5) {
    return 'Physicist';
  }
  if (streak.cur >= 7) return 'Technician';
  return 'Intern';
}

export function formatUserFlairText(streak: StreakInfo): string {
  const tier = computeFlairTier(streak);
  return `🔬 Par+ ×${streak.parPlus} · 🔥${streak.cur} (${tier})`;
}

function parseIntSafe(raw: string | undefined, fallback = 0): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseSeq(seqRaw: string | undefined): number[] {
  if (!seqRaw) return [];
  const out: number[] = [];
  for (const part of seqRaw.split(',')) {
    const n = Number.parseInt(part, 10);
    if (Number.isInteger(n) && n >= 0 && n < PORT_COUNT) {
      out.push(n);
    }
  }
  return out;
}

function parseGameStatus(raw: string | undefined): GameStatus {
  if (raw === 'win') return 'win';
  if (raw === 'rev') return 'rev';
  return 'play';
}

function countAbsorbers(board: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < CELL_COUNT; i++) {
    if (board[i] === ABSORBER) count += 1;
  }
  return count;
}

function buildProbesFromSeq(
  puzzle: ResolvedPuzzle,
  seqPorts: readonly number[]
): PublicProbe[] {
  const probes: PublicProbe[] = [];
  for (const p of seqPorts) {
    const res = puzzle.signature[p];
    if (res) {
      probes.push(toPublicProbe(res));
    }
  }
  return probes;
}

function countWinSolvers(distRaw: Record<string, string>): number {
  let totalSolvers = 0;
  for (const [scoreKey, countStr] of Object.entries(distRaw)) {
    if (scoreKey === 'rev' || !/^\d+$/.test(scoreKey)) continue;
    const score = Number.parseInt(scoreKey, 10);
    if (!Number.isFinite(score)) continue;
    const count = parseIntSafe(countStr, 0);
    if (count > 0) {
      totalSolvers += count;
    }
  }
  return totalSolvers;
}

export function computeRankStats(
  distRaw: Record<string, string>,
  playerScore: number
): { percentile: number; totalSolvers: number } {
  let total = 0;
  let totalSolvers = 0;
  let betterOrEqual = 0;

  for (const [scoreKey, countStr] of Object.entries(distRaw)) {
    const count = parseIntSafe(countStr, 0);
    if (count <= 0) continue;

    if (scoreKey === 'rev') {
      total += count;
      continue;
    }

    const score = Number.parseInt(scoreKey, 10);
    if (!Number.isFinite(score)) continue;
    total += count;
    totalSolvers += count;
    if (score <= playerScore) {
      betterOrEqual += count;
    }
  }

  if (total <= 0) {
    return { percentile: 1, totalSolvers: Math.max(1, totalSolvers) };
  }
  const percentile = Math.max(
    1,
    Math.min(100, Math.round((betterOrEqual / total) * 100))
  );
  return { percentile, totalSolvers };
}

function isDuplicatePort(
  puzzle: ResolvedPuzzle,
  port: number,
  mask: number,
  seqPorts: readonly number[]
): boolean {
  if (port === puzzle.opening.port) return true;
  if (puzzle.opening.exit !== null && port === puzzle.opening.exit) return true;
  if ((mask & (1 << port)) !== 0) return true;
  for (const prevPort of seqPorts) {
    const prev = puzzle.signature[prevPort];
    if (prev && !prev.absorbed && prev.exit === port) {
      return true;
    }
  }
  return false;
}

type LockOutcome<T> = { locked: true } | { locked: false; value: T };

async function withTokenizedLock<T>(
  redisClient: ApiRedis,
  lockKey: string,
  ttlMs: number,
  fn: () => Promise<T>
): Promise<LockOutcome<T>> {
  const token = randomUUID();
  const acquired = await redisClient.set(lockKey, token, {
    nx: true,
    expiration: new Date(Date.now() + ttlMs),
  });
  if (acquired !== 'OK') {
    return { locked: true };
  }

  try {
    const value = await fn();
    return { locked: false, value };
  } finally {
    try {
      const current = await redisClient.get(lockKey);
      if (current === token) {
        await redisClient.del(lockKey);
      }
    } catch (releaseError) {
      console.warn(`Failed to release Redis lock ${lockKey}:`, releaseError);
    }
  }
}

const defaultDeps: ApiDeps = {
  getContext: () => context,
  redis,
  reddit,
  getTodayUtc: getTodayUtcDate,
  getNowMs: () => Date.now(),
};

export function createApiRouter(deps: ApiDeps = defaultDeps): Hono {
  const router = new Hono();
  const getTodayUtc = deps.getTodayUtc ?? getTodayUtcDate;
  const getNowMs = deps.getNowMs ?? (() => Date.now());

  const resolveUsername = async (
    ctx: ApiContext
  ): Promise<string | undefined> => {
    if (ctx.username && ctx.username.trim().length > 0) {
      return ctx.username.trim();
    }
    if (typeof deps.reddit.getCurrentUsername === 'function') {
      try {
        const fetched = await deps.reddit.getCurrentUsername();
        if (fetched && fetched.trim().length > 0) {
          return fetched.trim();
        }
      } catch (error) {
        console.warn('Non-fatal: failed to resolve current username:', error);
      }
    }
    return undefined;
  };

  const getLeaderboard = async (
    scope: string,
    currentUsername: string | undefined
  ): Promise<LeaderboardEntry[]> => {
    const entries = await deps.redis.zRange(`lb:${scope}`, 0, 4, { by: 'rank' });
    return entries.map((item, idx) => ({
      rank: idx + 1,
      username: item.member,
      score: Math.floor(item.score / LB_TIME_BUCKET),
      isMe: currentUsername !== undefined && item.member === currentUsername,
    }));
  };

  const getTierStatuses = async (
    date: string,
    userId: string
  ): Promise<TierStatusMap> => {
    const [easyRaw, medRaw, hardRaw] = await Promise.all([
      deps.redis.hGetAll(`u:${getStateScopeForTier(date, 'easy')}:${userId}`),
      deps.redis.hGetAll(`u:${getStateScopeForTier(date, 'med')}:${userId}`),
      deps.redis.hGetAll(`u:${getStateScopeForTier(date, 'hard')}:${userId}`),
    ]);
    return {
      easy: parseGameStatus(easyRaw['st']),
      med: parseGameStatus(medRaw['st']),
      hard: parseGameStatus(hardRaw['st']),
    };
  };

  const getDiscussionUrl = async (
    ctx: ApiContext
  ): Promise<string | undefined> => {
    if (!ctx.postId || !ctx.subredditName) return undefined;
    const cleanPostId = ctx.postId.replace(/^t3_/, '');
    const threadId = await deps.redis.get(`thread:${ctx.postId}`);
    if (isT1(threadId)) {
      const cleanCommentId = threadId.replace(/^t1_/, '');
      return `https://www.reddit.com/r/${ctx.subredditName}/comments/${cleanPostId}/comment/${cleanCommentId}/`;
    }
    return `https://www.reddit.com/r/${ctx.subredditName}/comments/${cleanPostId}/`;
  };

  const getHeatmap = async (puzzle: ResolvedPuzzle): Promise<HeatmapData> => {
    const scope = puzzle.stateScope;
    const [openingRaw, uniqueRaw] = await Promise.all([
      deps.redis.hGetAll(`hmo:${scope}`),
      deps.redis.hGetAll(`hmu:${scope}`),
    ]);
    const openingCounts: number[] = [];
    const uniqueCounts: number[] = [];

    for (let p = 0; p < PORT_COUNT; p++) {
      const key = String(p);
      openingCounts.push(parseIntSafe(openingRaw[key], 0));
      uniqueCounts.push(parseIntSafe(uniqueRaw[key], 0));
    }

    return buildCommunityHeatmap(puzzle, openingCounts, uniqueCounts);
  };

  const getStreak = async (userId: string): Promise<StreakInfo> => {
    const raw = await deps.redis.hGetAll(`st:${userId}`);
    return {
      cur: parseIntSafe(raw['cur'], 0),
      best: parseIntSafe(raw['best'], 0),
      wins: parseIntSafe(raw['wins'], 0),
      parPlus: parseIntSafe(raw['parPlus'], 0),
    };
  };

  const updateStreakOnWin = async (
    userId: string,
    date: string,
    score: number,
    par: number
  ): Promise<StreakInfo> => {
    const lockKey = `lock:st:${userId}`;
    const execute = async (): Promise<StreakInfo> => {
      const key = `st:${userId}`;
      const raw = await deps.redis.hGetAll(key);
      const oldCur = parseIntSafe(raw['cur'], 0);
      const oldBest = parseIntSafe(raw['best'], 0);
      const oldWins = parseIntSafe(raw['wins'], 0);
      const oldParPlus = parseIntSafe(raw['parPlus'], 0);
      const lastDate = raw['last'] ?? '';

      if (lastDate === date) {
        return {
          cur: oldCur,
          best: oldBest,
          wins: oldWins,
          parPlus: oldParPlus,
        };
      }

      const today = getTodayUtc();
      const recentCutoff = addDaysUtc(today, -1);
      const wins = oldWins + 1;
      const parPlus = oldParPlus + (score <= par ? 1 : 0);

      let cur = oldCur;
      let best = oldBest;
      let nextLast = lastDate;

      // Only advance active streak chronologically for current/yesterday puzzles (protects against archive inflation & lastDate wipe)
      if (date > lastDate && date >= recentCutoff) {
        const yesterday = addDaysUtc(date, -1);
        cur = lastDate === yesterday ? oldCur + 1 : 1;
        best = Math.max(oldBest, cur);
        nextLast = date;
      }

      await deps.redis.hSet(key, {
        cur: String(cur),
        best: String(best),
        last: nextLast,
        wins: String(wins),
        parPlus: String(parPlus),
      });
      await deps.redis.expire(key, STREAK_TTL_SECONDS);

      return { cur, best, wins, parPlus };
    };

    const locked = await withTokenizedLock(
      deps.redis,
      lockKey,
      STREAK_LOCK_TTL_MS,
      execute
    );
    if (!locked.locked) {
      return locked.value;
    }
    // If streak lock was momentarily contended, fall back to direct execution rather than failing a valid win
    return execute();
  };

  const resetActiveStreak = async (
    userId: string,
    date: string
  ): Promise<StreakInfo> => {
    const lockKey = `lock:st:${userId}`;
    const execute = async (): Promise<StreakInfo> => {
      const key = `st:${userId}`;
      const raw = await deps.redis.hGetAll(key);
      const oldCur = parseIntSafe(raw['cur'], 0);
      const oldBest = parseIntSafe(raw['best'], 0);
      const oldWins = parseIntSafe(raw['wins'], 0);
      const oldParPlus = parseIntSafe(raw['parPlus'], 0);
      const lastDate = raw['last'] ?? '';

      if (oldBest === 0 && oldWins === 0 && oldCur === 0) {
        return { cur: 0, best: 0, wins: 0, parPlus: 0 };
      }

      const today = getTodayUtc();
      const recentCutoff = addDaysUtc(today, -1);

      // Only reset active streak if player has NOT already won a tier today (date > lastDate)
      if (date > lastDate && date >= recentCutoff) {
        await deps.redis.hSet(key, {
          cur: '0',
          best: String(oldBest),
          last: lastDate,
          wins: String(oldWins),
          parPlus: String(oldParPlus),
        });
        await deps.redis.expire(key, STREAK_TTL_SECONDS);
        return { cur: 0, best: oldBest, wins: oldWins, parPlus: oldParPlus };
      }

      return {
        cur: oldCur,
        best: oldBest,
        wins: oldWins,
        parPlus: oldParPlus,
      };
    };

    const locked = await withTokenizedLock(
      deps.redis,
      lockKey,
      STREAK_LOCK_TTL_MS,
      execute
    );
    if (!locked.locked) {
      return locked.value;
    }
    return execute();
  };

  const maybeUpdateUserFlair = async (
    username: string | undefined,
    subredditName: string | undefined,
    streak: StreakInfo
  ): Promise<void> => {
    if (!username || !subredditName) return;
    try {
      if (typeof deps.reddit.getUserByUsername === 'function') {
        const user = await deps.reddit.getUserByUsername(username);
        if (user) {
          const existing = await user.getUserFlairBySubreddit(subredditName);
          const existingText = existing?.flairText?.trim() ?? '';
          if (existingText.length > 0 && !existingText.startsWith('🔬')) {
            return;
          }
        }
      }
      await deps.reddit.setUserFlair({
        subredditName,
        username,
        text: formatUserFlairText(streak),
      });
    } catch (error) {
      console.warn('Non-fatal: failed to update user flair:', error);
    }
  };

  router.get('/splash', async (c) => {
    const ctx = deps.getContext();
    const date = await resolvePostDate(ctx.postId, deps.redis, ctx.postData, {
      readOnly: true,
    });
    const puzzle = getPuzzleForDate(date);
    const userId = ctx.userId;

    if (!userId) {
      const distRaw = await deps.redis.hGetAll(`dist:${date}`);
      const response: SplashResponse = {
        date,
        puzzleNumber: puzzle.puzzleNumber,
        weekday: puzzle.weekday,
        k: puzzle.k,
        a: puzzle.a,
        par: puzzle.par,
        totalSolvers: countWinSolvers(distRaw),
        authenticated: false,
        userStatus: 'play',
        streakCur: 0,
      };
      return c.json<SplashResponse>(response, 200);
    }

    const [distRaw, uRaw, stRaw] = await Promise.all([
      deps.redis.hGetAll(`dist:${date}`),
      deps.redis.hGetAll(`u:${date}:${userId}`),
      deps.redis.hGetAll(`st:${userId}`),
    ]);

    const userStatus = parseGameStatus(uRaw['st']);
    const streakCur = parseIntSafe(stRaw['cur'], 0);
    const response: SplashResponse = {
      date,
      puzzleNumber: puzzle.puzzleNumber,
      weekday: puzzle.weekday,
      k: puzzle.k,
      a: puzzle.a,
      par: puzzle.par,
      totalSolvers: countWinSolvers(distRaw),
      authenticated: true,
      userStatus,
      streakCur,
    };

    if (userStatus === 'win') {
      const pings = parseSeq(uRaw['seq']).length;
      const wrongAttempts = parseIntSafe(uRaw['sub'], 0);
      response.userScore = parseIntSafe(
        uRaw['sc'],
        pings + wrongAttempts * PENALTY_PER_MISS
      );
    }

    return c.json<SplashResponse>(response, 200);
  });

  router.get('/init', async (c) => {
    const ctx = deps.getContext();
    const userId = ctx.userId;
    const date = await resolvePostDate(ctx.postId, deps.redis, ctx.postData, {
      readOnly: !userId,
    });
    const requestedTier = parseDifficultyTier(c.req.query('tier'));
    const puzzle = getPuzzleForDate(date, requestedTier);
    const scope = puzzle.stateScope;

    // Logged-out visitor: read-only preview, zero Redis writes, never reveals board
    if (!userId) {
      const unauthResponse: InitResponse = {
        date,
        tier: puzzle.tier,
        puzzleNumber: puzzle.puzzleNumber,
        weekday: puzzle.weekday,
        k: puzzle.k,
        a: puzzle.a,
        par: puzzle.par,
        opening: puzzle.opening,
        myProbes: [],
        pings: 0,
        wrongAttempts: 0,
        attemptsLeft: MAX_WRONG_ATTEMPTS,
        status: 'play',
        streak: { cur: 0, best: 0, wins: 0, parPlus: 0 },
        authenticated: false,
        canPostToThread: false,
        shared: false,
      };
      return c.json<InitResponse>(unauthResponse, 200);
    }

    const userStateKey = `u:${scope}:${userId}`;
    const [uRaw, streak, tierStatuses] = await Promise.all([
      deps.redis.hGetAll(userStateKey),
      getStreak(userId),
      getTierStatuses(date, userId),
    ]);

    const seqPorts = parseSeq(uRaw['seq']);
    const myProbes = buildProbesFromSeq(puzzle, seqPorts);
    const pings = seqPorts.length;
    const wrongAttempts = parseIntSafe(uRaw['sub'], 0);
    const attemptsLeft = Math.max(0, MAX_WRONG_ATTEMPTS - wrongAttempts);
    const status = parseGameStatus(uRaw['st']);
    const shared = uRaw['shared'] === '1';
    const canPostToThread = Boolean(ctx.postId);
    const rawDraft = uRaw['draft'];
    const draftMarks =
      typeof rawDraft === 'string' && DRAFT_MARKS_RE.test(rawDraft)
        ? rawDraft
        : undefined;

    const response: InitResponse = {
      date,
      tier: puzzle.tier,
      tierStatuses,
      puzzleNumber: puzzle.puzzleNumber,
      weekday: puzzle.weekday,
      k: puzzle.k,
      a: puzzle.a,
      par: puzzle.par,
      opening: puzzle.opening,
      myProbes,
      pings,
      wrongAttempts,
      attemptsLeft,
      status,
      streak,
      authenticated: true,
      canPostToThread,
      shared,
      ...(draftMarks !== undefined ? { draftMarks } : {}),
    };

    if (status !== 'play') {
      const currentUsername = await resolveUsername(ctx);
      const [heatmap, distRaw, leaderboard, discussionUrl] = await Promise.all([
        getHeatmap(puzzle),
        status === 'win'
          ? deps.redis.hGetAll(`dist:${scope}`)
          : Promise.resolve({}),
        getLeaderboard(scope, currentUsername),
        getDiscussionUrl(ctx),
      ]);

      const completionStreak = parseIntSafe(uRaw['scStreak'], streak.cur);
      response.board = boardToString(puzzle.board);
      response.heatmap = heatmap;
      response.leaderboard = leaderboard;
      if (discussionUrl !== undefined) {
        response.discussionUrl = discussionUrl;
      }
      response.shareText = formatShareText({
        puzzleNumber: puzzle.puzzleNumber,
        weekday: puzzle.weekday,
        k: puzzle.k,
        tier: puzzle.tier,
        probedPorts: seqPorts,
        pings,
        par: puzzle.par,
        wrongAttempts,
        status,
        streak: completionStreak,
      });

      if (status === 'win') {
        const score = parseIntSafe(
          uRaw['sc'],
          pings + wrongAttempts * PENALTY_PER_MISS
        );
        const rank = computeRankStats(distRaw, score);
        response.score = score;
        response.percentile = rank.percentile;
        response.totalSolvers = rank.totalSolvers;
      }
    }

    return c.json<InitResponse>(response, 200);
  });

  router.post('/probe', async (c) => {
    const ctx = deps.getContext();
    const userId = ctx.userId;
    if (!userId) {
      return c.json<ApiErrorResponse>(
        { error: 'Sign in to Reddit to play SONDE' },
        401
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json<ApiErrorResponse>({ error: 'Invalid JSON body' }, 400);
    }

    if (
      typeof body !== 'object' ||
      body === null ||
      !('port' in body) ||
      typeof body.port !== 'number' ||
      !Number.isInteger(body.port) ||
      body.port < 0 ||
      body.port >= PORT_COUNT
    ) {
      return c.json<ApiErrorResponse>(
        { error: 'port must be an integer between 0 and 19' },
        400
      );
    }

    const port = body.port;
    const requestedTier: DifficultyTier | undefined =
      ('tier' in body ? parseDifficultyTier(body.tier) : undefined) ??
      parseDifficultyTier(c.req.query('tier'));
    const date = await resolvePostDate(ctx.postId, deps.redis, ctx.postData);
    const puzzle = getPuzzleForDate(date, requestedTier);
    const scope = puzzle.stateScope;
    const lockKey = `lock:u:${scope}:${userId}`;

    const locked = await withTokenizedLock(
      deps.redis,
      lockKey,
      USER_LOCK_TTL_MS,
      async (): Promise<
        | { ok: false; status: 400; error: string }
        | { ok: true; payload: ProbeResponse }
      > => {
        const userStateKey = `u:${scope}:${userId}`;
        const uRaw = await deps.redis.hGetAll(userStateKey);
        const status = parseGameStatus(uRaw['st']);
        if (status !== 'play') {
          return {
            ok: false,
            status: 400,
            error: 'Puzzle is already completed',
          };
        }

        const mask = parseIntSafe(uRaw['mask'], 0);
        const seqPorts = parseSeq(uRaw['seq']);
        const probeRes = puzzle.signature[port];
        if (!probeRes) {
          return { ok: false, status: 400, error: 'Invalid port' };
        }

        if (isDuplicatePort(puzzle, port, mask, seqPorts)) {
          return {
            ok: true,
            payload: {
              probe: toPublicProbe(probeRes),
              pings: seqPorts.length,
              dup: true,
            },
          };
        }

        const nextMask = mask | (1 << port);
        const nextSeq = [...seqPorts, port];
        const nextN = nextSeq.length;
        const wrongAttempts = parseIntSafe(uRaw['sub'], 0);

        await deps.redis.hSet(userStateKey, {
          mask: String(nextMask),
          seq: nextSeq.join(','),
          n: String(nextN),
          sub: String(wrongAttempts),
          st: 'play',
          shared: uRaw['shared'] ?? '0',
        });
        await deps.redis.expire(userStateKey, USER_STATE_TTL_SECONDS);

        const hmuKey = `hmu:${scope}`;
        const hmoKey = `hmo:${scope}`;
        const heatmapOps: Promise<unknown>[] = [
          deps.redis.hIncrBy(hmuKey, String(port), 1),
          deps.redis.expire(hmuKey, AGGREGATE_TTL_SECONDS),
        ];
        if (nextN === 1) {
          heatmapOps.push(
            deps.redis.hIncrBy(hmoKey, String(port), 1),
            deps.redis.expire(hmoKey, AGGREGATE_TTL_SECONDS)
          );
        }
        await Promise.all(heatmapOps);

        return {
          ok: true,
          payload: {
            probe: toPublicProbe(probeRes),
            pings: nextN,
            dup: false,
          },
        };
      }
    );

    if (locked.locked) {
      return c.json<ApiErrorResponse>(
        { error: 'Another probe is already in flight, please wait' },
        429
      );
    }

    if (!locked.value.ok) {
      return c.json<ApiErrorResponse>(
        { error: locked.value.error },
        locked.value.status
      );
    }

    return c.json<ProbeResponse>(locked.value.payload, 200);
  });

  router.post('/submit', async (c) => {
    const ctx = deps.getContext();
    const userId = ctx.userId;
    if (!userId) {
      return c.json<ApiErrorResponse>(
        { error: 'Sign in to Reddit to play SONDE' },
        401
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json<ApiErrorResponse>({ error: 'Invalid JSON body' }, 400);
    }

    if (
      typeof body !== 'object' ||
      body === null ||
      !('guess' in body) ||
      typeof body.guess !== 'string'
    ) {
      return c.json<ApiErrorResponse>({ error: 'guess string is required' }, 400);
    }

    const requestedTier: DifficultyTier | undefined =
      ('tier' in body ? parseDifficultyTier(body.tier) : undefined) ??
      parseDifficultyTier(c.req.query('tier'));
    const date = await resolvePostDate(ctx.postId, deps.redis, ctx.postData);
    const puzzle = getPuzzleForDate(date, requestedTier);
    const scope = puzzle.stateScope;

    let guessBoard: Uint8Array;
    try {
      guessBoard = stringToBoard(body.guess);
    } catch {
      return c.json<ApiErrorResponse>(
        { error: 'Invalid guess format: expected 25 chars of . / \\ A' },
        400
      );
    }

    const placedCount = countObjects(guessBoard);
    if (placedCount !== puzzle.k) {
      return c.json<ApiErrorResponse>(
        {
          error: `Place exactly ${puzzle.k} objects before submitting (currently ${placedCount})`,
        },
        400
      );
    }

    const absorberCount = countAbsorbers(guessBoard);
    if (absorberCount !== puzzle.a) {
      return c.json<ApiErrorResponse>(
        {
          error: `Place ${puzzle.a} absorber(s) and ${puzzle.k - puzzle.a} mirror(s)`,
        },
        400
      );
    }

    const lockKey = `lock:u:${scope}:${userId}`;
    let flairStreakToApply: StreakInfo | null = null;
    let resolvedFlairUsername: string | undefined = undefined;

    const locked = await withTokenizedLock(
      deps.redis,
      lockKey,
      USER_LOCK_TTL_MS,
      async (): Promise<
        | { ok: false; status: 400; error: string }
        | { ok: true; payload: SubmitResponse }
      > => {
        const userStateKey = `u:${scope}:${userId}`;
        const uRaw = await deps.redis.hGetAll(userStateKey);
        const status = parseGameStatus(uRaw['st']);
        if (status !== 'play') {
          return {
            ok: false,
            status: 400,
            error: 'Puzzle is already completed',
          };
        }

        const seqPorts = parseSeq(uRaw['seq']);
        const pings = seqPorts.length;
        const wrongAttempts = parseIntSafe(uRaw['sub'], 0);
        const guessSig = computeSignature(guessBoard);
        const isCorrect = signaturesEqual(guessSig, puzzle.signature);

        if (isCorrect) {
          const score = pings + wrongAttempts * PENALTY_PER_MISS;
          const distKey = `dist:${scope}`;
          const lbKey = `lb:${scope}`;

          const [streak, currentUsername] = await Promise.all([
            updateStreakOnWin(userId, date, score, puzzle.par),
            resolveUsername(ctx),
          ]);
          flairStreakToApply = streak;
          resolvedFlairUsername = currentUsername;

          const writeOps: Promise<unknown>[] = [
            deps.redis.hSet(userStateKey, {
              mask: uRaw['mask'] ?? '0',
              seq: uRaw['seq'] ?? '',
              n: String(pings),
              sub: String(wrongAttempts),
              st: 'win',
              sc: String(score),
              scStreak: String(streak.cur),
              shared: uRaw['shared'] ?? '0',
            }),
            deps.redis.expire(userStateKey, USER_STATE_TTL_SECONDS),
            deps.redis.hIncrBy(distKey, String(score), 1),
            deps.redis.expire(distKey, AGGREGATE_TTL_SECONDS),
          ];

          // Anti-spoiler guard: require at least 1 fired probe to qualify for public Top-5 leaderboard
          if (currentUsername && pings >= 1) {
            const existingLbScore = await deps.redis.zScore(
              lbKey,
              currentUsername
            );
            if (existingLbScore === undefined) {
              const dayStartMs = parseUtcDateMs(date);
              const elapsedSec = Math.max(
                0,
                Math.min(
                  LB_TIME_BUCKET - 1,
                  Math.floor((getNowMs() - dayStartMs) / 1000)
                )
              );
              const compositeScore = score * LB_TIME_BUCKET + elapsedSec;
              writeOps.push(
                deps.redis.zAdd(lbKey, {
                  member: currentUsername,
                  score: compositeScore,
                }),
                deps.redis.expire(lbKey, AGGREGATE_TTL_SECONDS)
              );
            }
          }

          await Promise.all(writeOps);

          const [distRaw, heatmap, leaderboard, discussionUrl] =
            await Promise.all([
              deps.redis.hGetAll(distKey),
              getHeatmap(puzzle),
              getLeaderboard(scope, currentUsername),
              getDiscussionUrl(ctx),
            ]);

          const rank = computeRankStats(distRaw, score);
          const shareText = formatShareText({
            puzzleNumber: puzzle.puzzleNumber,
            weekday: puzzle.weekday,
            k: puzzle.k,
            tier: puzzle.tier,
            probedPorts: seqPorts,
            pings,
            par: puzzle.par,
            wrongAttempts,
            status: 'win',
            streak: streak.cur,
          });

          return {
            ok: true,
            payload: {
              result: 'win',
              board: boardToString(puzzle.board),
              score,
              pings,
              wrongAttempts,
              percentile: rank.percentile,
              totalSolvers: rank.totalSolvers,
              streak,
              heatmap,
              shareText,
              leaderboard,
              ...(discussionUrl !== undefined ? { discussionUrl } : {}),
            },
          };
        }

        // Wrong guess
        const revealedProbes: PublicProbe[] = [
          puzzle.opening,
          ...buildProbesFromSeq(puzzle, seqPorts),
        ];
        const check = checkMarksAgainstProbes(
          guessBoard,
          revealedProbes,
          puzzle.k,
          puzzle.k
        );
        const conflicts = check.conflictPorts.length;
        const nextWrong = wrongAttempts + 1;
        const attemptsLeft = Math.max(0, MAX_WRONG_ATTEMPTS - nextWrong);

        if (attemptsLeft === 0) {
          const distKey = `dist:${scope}`;
          const [streak, currentUsername] = await Promise.all([
            resetActiveStreak(userId, date),
            resolveUsername(ctx),
          ]);

          await Promise.all([
            deps.redis.hSet(userStateKey, {
              mask: uRaw['mask'] ?? '0',
              seq: uRaw['seq'] ?? '',
              n: String(pings),
              sub: String(nextWrong),
              st: 'rev',
              scStreak: String(streak.cur),
              shared: uRaw['shared'] ?? '0',
            }),
            deps.redis.expire(userStateKey, USER_STATE_TTL_SECONDS),
            deps.redis.hIncrBy(distKey, 'rev', 1),
            deps.redis.expire(distKey, AGGREGATE_TTL_SECONDS),
          ]);

          const [heatmap, leaderboard, discussionUrl] = await Promise.all([
            getHeatmap(puzzle),
            getLeaderboard(scope, currentUsername),
            getDiscussionUrl(ctx),
          ]);
          const shareText = formatShareText({
            puzzleNumber: puzzle.puzzleNumber,
            weekday: puzzle.weekday,
            k: puzzle.k,
            tier: puzzle.tier,
            probedPorts: seqPorts,
            pings,
            par: puzzle.par,
            wrongAttempts: nextWrong,
            status: 'rev',
            streak: streak.cur,
          });

          return {
            ok: true,
            payload: {
              result: 'rev',
              conflicts,
              wrongAttempts: nextWrong,
              attemptsLeft: 0,
              board: boardToString(puzzle.board),
              streak,
              heatmap,
              shareText,
              leaderboard,
              ...(discussionUrl !== undefined ? { discussionUrl } : {}),
            },
          };
        }

        await deps.redis.hSet(userStateKey, {
          mask: uRaw['mask'] ?? '0',
          seq: uRaw['seq'] ?? '',
          n: String(pings),
          sub: String(nextWrong),
          st: 'play',
          shared: uRaw['shared'] ?? '0',
        });
        await deps.redis.expire(userStateKey, USER_STATE_TTL_SECONDS);

        return {
          ok: true,
          payload: {
            result: 'wrong',
            conflicts,
            wrongAttempts: nextWrong,
            attemptsLeft,
            penaltyPerMiss: PENALTY_PER_MISS,
          },
        };
      }
    );

    if (locked.locked) {
      return c.json<ApiErrorResponse>(
        { error: 'Submission already in progress, please wait' },
        429
      );
    }

    if (!locked.value.ok) {
      return c.json<ApiErrorResponse>(
        { error: locked.value.error },
        locked.value.status
      );
    }

    // Update user flair outside Redis lock so slow Reddit API calls never hold the lock
    if (flairStreakToApply) {
      await maybeUpdateUserFlair(
        resolvedFlairUsername,
        ctx.subredditName,
        flairStreakToApply
      );
    }

    return c.json<SubmitResponse>(locked.value.payload, 200);
  });

  router.post('/draft', async (c) => {
    const ctx = deps.getContext();
    const userId = ctx.userId;
    if (!userId) {
      return c.json<ApiErrorResponse>(
        { error: 'Sign in to Reddit to save draft marks' },
        401
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json<ApiErrorResponse>({ error: 'Invalid JSON body' }, 400);
    }

    if (
      typeof body !== 'object' ||
      body === null ||
      !('marks' in body) ||
      typeof body.marks !== 'string' ||
      !DRAFT_MARKS_RE.test(body.marks)
    ) {
      return c.json<ApiErrorResponse>(
        { error: 'Invalid draft marks format: expected 25 chars of ? . / \\ A' },
        400
      );
    }

    const requestedTier: DifficultyTier | undefined =
      ('tier' in body ? parseDifficultyTier(body.tier) : undefined) ??
      parseDifficultyTier(c.req.query('tier'));
    const date = await resolvePostDate(ctx.postId, deps.redis, ctx.postData);
    const puzzle = getPuzzleForDate(date, requestedTier);
    const userStateKey = `u:${puzzle.stateScope}:${userId}`;
    const uRaw = await deps.redis.hGetAll(userStateKey);
    const status = parseGameStatus(uRaw['st']);
    if (status !== 'play') {
      return c.json<DraftMarksResponse>({ ok: true }, 200);
    }

    await deps.redis.hSet(userStateKey, {
      draft: body.marks,
    });
    await deps.redis.expire(userStateKey, USER_STATE_TTL_SECONDS);

    return c.json<DraftMarksResponse>({ ok: true }, 200);
  });

  router.post('/giveup', async (c) => {
    const ctx = deps.getContext();
    const userId = ctx.userId;
    if (!userId) {
      return c.json<ApiErrorResponse>(
        { error: 'Sign in to Reddit to play SONDE' },
        401
      );
    }

    let bodyTier: DifficultyTier | undefined = undefined;
    try {
      const parsed: unknown = await c.req.json();
      if (typeof parsed === 'object' && parsed !== null && 'tier' in parsed) {
        bodyTier = parseDifficultyTier(parsed.tier);
      }
    } catch {
      // Optional JSON body on /giveup
    }
    const requestedTier = bodyTier ?? parseDifficultyTier(c.req.query('tier'));
    const date = await resolvePostDate(ctx.postId, deps.redis, ctx.postData);
    const puzzle = getPuzzleForDate(date, requestedTier);
    const scope = puzzle.stateScope;
    const lockKey = `lock:u:${scope}:${userId}`;

    const locked = await withTokenizedLock(
      deps.redis,
      lockKey,
      USER_LOCK_TTL_MS,
      async (): Promise<
        | { ok: false; status: 400; error: string }
        | { ok: true; payload: GiveUpResponse }
      > => {
        const userStateKey = `u:${scope}:${userId}`;
        const uRaw = await deps.redis.hGetAll(userStateKey);
        const status = parseGameStatus(uRaw['st']);
        if (status !== 'play') {
          return {
            ok: false,
            status: 400,
            error: 'Puzzle is already completed',
          };
        }

        const seqPorts = parseSeq(uRaw['seq']);
        const pings = seqPorts.length;
        const wrongAttempts = parseIntSafe(uRaw['sub'], 0);
        const distKey = `dist:${scope}`;

        const [streak, currentUsername] = await Promise.all([
          resetActiveStreak(userId, date),
          resolveUsername(ctx),
        ]);

        await Promise.all([
          deps.redis.hSet(userStateKey, {
            mask: uRaw['mask'] ?? '0',
            seq: uRaw['seq'] ?? '',
            n: String(pings),
            sub: String(wrongAttempts),
            st: 'rev',
            scStreak: String(streak.cur),
            shared: uRaw['shared'] ?? '0',
          }),
          deps.redis.expire(userStateKey, USER_STATE_TTL_SECONDS),
          deps.redis.hIncrBy(distKey, 'rev', 1),
          deps.redis.expire(distKey, AGGREGATE_TTL_SECONDS),
        ]);

        const [heatmap, leaderboard, discussionUrl] = await Promise.all([
          getHeatmap(puzzle),
          getLeaderboard(scope, currentUsername),
          getDiscussionUrl(ctx),
        ]);
        const shareText = formatShareText({
          puzzleNumber: puzzle.puzzleNumber,
          weekday: puzzle.weekday,
          k: puzzle.k,
          tier: puzzle.tier,
          probedPorts: seqPorts,
          pings,
          par: puzzle.par,
          wrongAttempts,
          status: 'rev',
          streak: streak.cur,
        });

        return {
          ok: true,
          payload: {
            status: 'rev',
            board: boardToString(puzzle.board),
            streak,
            heatmap,
            shareText,
            leaderboard,
            ...(discussionUrl !== undefined ? { discussionUrl } : {}),
          },
        };
      }
    );

    if (locked.locked) {
      return c.json<ApiErrorResponse>(
        { error: 'Action already in progress, please wait' },
        429
      );
    }

    if (!locked.value.ok) {
      return c.json<ApiErrorResponse>(
        { error: locked.value.error },
        locked.value.status
      );
    }

    return c.json<GiveUpResponse>(locked.value.payload, 200);
  });

  router.post('/share', async (c) => {
    const ctx = deps.getContext();
    const userId = ctx.userId;
    if (!userId) {
      return c.json<ApiErrorResponse>(
        { error: 'Sign in to Reddit to play SONDE' },
        401
      );
    }

    const postId = ctx.postId;
    if (!postId) {
      return c.json<ShareResponse>(
        {
          ok: false,
          fallbackCopy: true,
          message:
            'Post context unavailable — result copied to clipboard instead.',
        },
        200
      );
    }

    let bodyTier: DifficultyTier | undefined = undefined;
    try {
      const parsed: unknown = await c.req.json();
      if (typeof parsed === 'object' && parsed !== null && 'tier' in parsed) {
        bodyTier = parseDifficultyTier(parsed.tier);
      }
    } catch {
      // Optional JSON body on /share
    }
    const requestedTier = bodyTier ?? parseDifficultyTier(c.req.query('tier'));
    const date = await resolvePostDate(postId, deps.redis, ctx.postData);
    const puzzle = getPuzzleForDate(date, requestedTier);
    const scope = puzzle.stateScope;
    const lockKey = `lock:u:${scope}:${userId}`;

    const locked = await withTokenizedLock(
      deps.redis,
      lockKey,
      USER_LOCK_TTL_MS,
      async (): Promise<
        | { ok: false; status: 400; error: string }
        | { ok: true; payload: ShareResponse }
      > => {
        const userStateKey = `u:${scope}:${userId}`;
        const [uRaw, streak] = await Promise.all([
          deps.redis.hGetAll(userStateKey),
          getStreak(userId),
        ]);

        const status = parseGameStatus(uRaw['st']);
        if (status !== 'win' && status !== 'rev') {
          return {
            ok: false,
            status: 400,
            error: 'Finish or reveal the puzzle before sharing',
          };
        }

        if (uRaw['shared'] === '1') {
          return {
            ok: true,
            payload: {
              ok: true,
              commentId: uRaw['shareCommentId'] ?? '',
              alreadyShared: true,
            },
          };
        }

        const seqPorts = parseSeq(uRaw['seq']);
        const pings = seqPorts.length;
        const wrongAttempts = parseIntSafe(uRaw['sub'], 0);
        const completionStreak = parseIntSafe(uRaw['scStreak'], streak.cur);
        const shareText = formatShareText({
          puzzleNumber: puzzle.puzzleNumber,
          weekday: puzzle.weekday,
          k: puzzle.k,
          tier: puzzle.tier,
          probedPorts: seqPorts,
          pings,
          par: puzzle.par,
          wrongAttempts,
          status,
          streak: completionStreak,
        });

        const threadId = await deps.redis.get(`thread:${postId}`);
        const targetId = isT1(threadId) ? threadId : postId;

        try {
          const comment = await deps.reddit.submitComment({
            id: targetId,
            text: shareText,
            runAs: 'USER',
          });

          await deps.redis.hSet(userStateKey, {
            shared: '1',
            shareCommentId: comment.id,
          });
          await deps.redis.expire(userStateKey, USER_STATE_TTL_SECONDS);

          return {
            ok: true,
            payload: {
              ok: true,
              commentId: comment.id,
            },
          };
        } catch (error) {
          console.warn(
            'Direct comment share failed, falling back to copy:',
            error
          );
          return {
            ok: true,
            payload: {
              ok: false,
              fallbackCopy: true,
              message:
                'Direct thread posting is unavailable here — copied to clipboard instead.',
            },
          };
        }
      }
    );

    if (locked.locked) {
      return c.json<ApiErrorResponse>(
        { error: 'Share already in progress, please wait' },
        429
      );
    }

    if (!locked.value.ok) {
      return c.json<ApiErrorResponse>(
        { error: locked.value.error },
        locked.value.status
      );
    }

    return c.json<ShareResponse>(locked.value.payload, 200);
  });

  return router;
}

export const api = createApiRouter();
