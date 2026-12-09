import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ABSORBER,
  BACK,
  CELL_COUNT,
  EMPTY,
  PORT_COUNT,
  SLASH,
  boardToString,
} from '../shared/trace.ts';
import { getPuzzleForDate, resolvePostDate } from './puzzle.ts';
import {
  buildCommunityHeatmap,
  clearHeatmapCacheForTests,
  hasSimulatedHeatmapCached,
} from './heatmap.ts';
import {
  computeFlairTier,
  computeRankStats,
  createApiRouter,
  formatUserFlairText,
  type ApiContext,
  type ApiReddit,
  type ApiRedditUser,
  type ApiRedis,
} from './routes/api.ts';
import { buildPostNavigateUrl, createMenuRouter } from './routes/menu.ts';

class InMemoryRedis implements ApiRedis {
  strings = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();
  zsets = new Map<string, Map<string, number>>();
  ttls = new Map<string, number>();

  async get(key: string): Promise<string | undefined> {
    return this.strings.get(key);
  }

  async set(
    key: string,
    value: string,
    options?: { nx?: boolean; expiration?: Date }
  ): Promise<string> {
    if (options?.nx && this.strings.has(key)) {
      return '';
    }
    this.strings.set(key, value);
    if (options?.expiration) {
      const ttlSeconds = Math.max(
        0,
        Math.round((options.expiration.getTime() - Date.now()) / 1000)
      );
      this.ttls.set(key, ttlSeconds);
    }
    return 'OK';
  }

  async del(...keys: string[]): Promise<void> {
    for (const k of keys) {
      this.strings.delete(k);
      this.hashes.delete(k);
      this.zsets.delete(k);
    }
  }

  async expire(key: string, seconds: number): Promise<void> {
    this.ttls.set(key, seconds);
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    const map = this.hashes.get(key);
    const out: Record<string, string> = {};
    if (!map) return out;
    for (const [k, v] of map.entries()) {
      out[k] = v;
    }
    return out;
  }

  async hSet(key: string, fieldValues: Record<string, string>): Promise<number> {
    let map = this.hashes.get(key);
    if (!map) {
      map = new Map<string, string>();
      this.hashes.set(key, map);
    }
    let added = 0;
    for (const [k, v] of Object.entries(fieldValues)) {
      if (!map.has(k)) added += 1;
      map.set(k, v);
    }
    return added;
  }

  async hIncrBy(key: string, field: string, value: number): Promise<number> {
    let map = this.hashes.get(key);
    if (!map) {
      map = new Map<string, string>();
      this.hashes.set(key, map);
    }
    const cur = Number.parseInt(map.get(field) ?? '0', 10);
    const next = (Number.isFinite(cur) ? cur : 0) + value;
    map.set(field, String(next));
    return next;
  }

  async zAdd(
    key: string,
    ...members: Array<{ member: string; score: number }>
  ): Promise<number> {
    let zset = this.zsets.get(key);
    if (!zset) {
      zset = new Map<string, number>();
      this.zsets.set(key, zset);
    }
    let added = 0;
    for (const item of members) {
      if (!zset.has(item.member)) {
        added += 1;
      }
      zset.set(item.member, item.score);
    }
    return added;
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.zsets.get(key)?.get(member);
  }

  async zRange(
    key: string,
    start: number | string,
    stop: number | string,
    options?: { by: 'rank' | 'score' | 'lex'; reverse?: boolean }
  ): Promise<Array<{ member: string; score: number }>> {
    const zset = this.zsets.get(key);
    if (!zset || zset.size === 0) return [];

    const sorted = Array.from(zset.entries())
      .map(([member, score]) => ({ member, score }))
      .sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        if (a.member < b.member) return -1;
        if (a.member > b.member) return 1;
        return 0;
      });

    if (options?.reverse) {
      sorted.reverse();
    }

    const by = options?.by ?? 'rank';
    if (by === 'score') {
      const parseBound = (v: number | string, isMin: boolean): number => {
        if (typeof v === 'number') return v;
        if (v === '-inf') return Number.NEGATIVE_INFINITY;
        if (v === '+inf' || v === 'inf') return Number.POSITIVE_INFINITY;
        const parsed = Number(v);
        return Number.isFinite(parsed)
          ? parsed
          : isMin
            ? Number.NEGATIVE_INFINITY
            : Number.POSITIVE_INFINITY;
      };
      const minScore = parseBound(start, true);
      const maxScore = parseBound(stop, false);
      return sorted.filter(
        (item) => item.score >= minScore && item.score <= maxScore
      );
    }

    if (by === 'lex') {
      return sorted;
    }

    const len = sorted.length;
    const rawStart =
      typeof start === 'number' ? start : Number.parseInt(start, 10);
    const rawStop = typeof stop === 'number' ? stop : Number.parseInt(stop, 10);
    let s = rawStart < 0 ? len + rawStart : rawStart;
    let e = rawStop < 0 ? len + rawStop : rawStop;
    if (s < 0) s = 0;
    if (e >= len) e = len - 1;
    if (s > e || s >= len) return [];
    return sorted.slice(s, e + 1);
  }
}

type MockCommentCall = {
  id: string;
  text: string;
  runAs?: 'APP' | 'USER';
};

type MockFlairCall = {
  subredditName: string;
  username: string;
  text?: string;
};

class MockReddit implements ApiReddit {
  comments: MockCommentCall[] = [];
  flairs: MockFlairCall[] = [];
  existingFlairByUser = new Map<string, string>();
  currentUsername: string | undefined = undefined;
  failComment = false;
  failFlair = false;

  async submitComment(options: {
    id: `t1_${string}` | `t3_${string}`;
    text: string;
    runAs?: 'APP' | 'USER';
  }): Promise<{ id: string }> {
    if (this.failComment) {
      throw new Error('USER_ACTION_FORBIDDEN');
    }
    this.comments.push(options);
    return { id: `t1_mock_${this.comments.length}` };
  }

  async setUserFlair(options: {
    subredditName: string;
    username: string;
    text?: string;
  }): Promise<void> {
    if (this.failFlair) {
      throw new Error('FLAIR_PERMISSION_DENIED');
    }
    this.flairs.push(options);
  }

  async getUserByUsername(
    username: string
  ): Promise<ApiRedditUser | undefined> {
    const flairText = this.existingFlairByUser.get(username);
    return {
      getUserFlairBySubreddit: async () =>
        flairText !== undefined ? { flairText } : undefined,
    };
  }

  async getCurrentUsername(): Promise<string | undefined> {
    return this.currentUsername;
  }
}

function makeWrongGuessMatchingKA(
  trueBoard: Uint8Array,
  k: number,
  a: number
): string {
  // Deterministic wrong board with exact k objects and exact a absorbers
  const wrong = new Uint8Array(CELL_COUNT).fill(EMPTY);
  let placedAbs = 0;
  let placedMirrors = 0;
  const targetMirrors = k - a;

  for (let i = CELL_COUNT - 1; i >= 0; i--) {
    const trueCell = trueBoard[i] ?? EMPTY;
    if (placedAbs < a && trueCell !== ABSORBER) {
      wrong[i] = ABSORBER;
      placedAbs += 1;
    } else if (placedMirrors < targetMirrors) {
      wrong[i] = trueCell === SLASH ? BACK : SLASH;
      placedMirrors += 1;
    }
    if (placedAbs === a && placedMirrors === targetMirrors) break;
  }
  return boardToString(wrong);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

void test('Logged-out loid visitor gets read-only /init (no board, no Redis writes) and 401 on mutations', async () => {
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();
  const date = '2026-12-05';
  await redis.set('post:t3_anon1', date);

  const router = createApiRouter({
    getContext: () => ({
      postId: 't3_anon1',
      loid: 'anon_session_xyz',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });

  const initRes = await router.request('/init');
  assert.equal(initRes.status, 200);
  const initJson: unknown = await initRes.json();
  assert.ok(isRecord(initJson));
  assert.equal(initJson['authenticated'], false);
  assert.equal(initJson['canPostToThread'], false);
  assert.equal('board' in initJson, false);
  assert.equal(redis.hashes.size, 0);

  const probeRes = await router.request('/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port: 0 }),
  });
  assert.equal(probeRes.status, 401);

  const submitRes = await router.request('/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guess: '.........................' }),
  });
  assert.equal(submitRes.status, 401);

  const giveUpRes = await router.request('/giveup', { method: 'POST' });
  assert.equal(giveUpRes.status, 401);

  const shareRes = await router.request('/share', { method: 'POST' });
  assert.equal(shareRes.status, 401);
});

void test('GET /api/init omits board while playing and POST /api/probe deduplicates & locks correctly', async () => {
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();
  const date = '2026-12-05';
  const puzzle = getPuzzleForDate(date);
  await redis.set('post:t3_test1', date);

  const ctx: ApiContext = {
    postId: 't3_test1',
    userId: 't2_alice',
    username: 'alice',
    subredditName: 'sondetest',
  };
  const router = createApiRouter({
    getContext: () => ctx,
    redis,
    reddit,
    getTodayUtc: () => date,
  });

  const initRes = await router.request('/init');
  assert.equal(initRes.status, 200);
  const initJson: unknown = await initRes.json();
  assert.ok(isRecord(initJson));
  assert.equal(initJson['authenticated'], true);
  assert.equal(initJson['status'], 'play');
  assert.equal(initJson['pings'], 0);
  assert.equal(initJson['attemptsLeft'], 3);
  assert.equal('board' in initJson, false);

  // Concurrent probe lock returns 429
  await redis.set(`lock:u:${date}:t2_alice`, 'other-token');
  const lockedProbe = await router.request('/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port: 0 }),
  });
  assert.equal(lockedProbe.status, 429);
  await redis.del(`lock:u:${date}:t2_alice`);

  // Opening port & exit partner -> dup: true, pings 0
  const dupOpen = await router.request('/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port: puzzle.opening.port }),
  });
  const dupOpenJson: unknown = await dupOpen.json();
  assert.ok(isRecord(dupOpenJson));
  assert.equal(dupOpenJson['dup'], true);
  assert.equal(dupOpenJson['pings'], 0);

  if (puzzle.opening.exit !== null) {
    const dupOpenExit = await router.request('/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: puzzle.opening.exit }),
    });
    const dupOpenExitJson: unknown = await dupOpenExit.json();
    assert.ok(isRecord(dupOpenExitJson));
    assert.equal(dupOpenExitJson['dup'], true);
    assert.equal(dupOpenExitJson['pings'], 0);
  }

  let freshPort = -1;
  let freshExit = -1;
  for (let p = 0; p < PORT_COUNT; p++) {
    if (p === puzzle.opening.port || p === puzzle.opening.exit) continue;
    const sig = puzzle.signature[p];
    if (sig && !sig.absorbed && sig.exit !== null) {
      freshPort = p;
      freshExit = sig.exit;
      break;
    }
  }
  assert.ok(freshPort >= 0 && freshExit >= 0);

  const firstProbe = await router.request('/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port: freshPort }),
  });
  const firstJson: unknown = await firstProbe.json();
  assert.ok(isRecord(firstJson));
  assert.equal(firstJson['dup'], false);
  assert.equal(firstJson['pings'], 1);

  const partnerProbe = await router.request('/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port: freshExit }),
  });
  const partnerJson: unknown = await partnerProbe.json();
  assert.ok(isRecord(partnerJson));
  assert.equal(partnerJson['dup'], true);
  assert.equal(partnerJson['pings'], 1);
});

void test('POST /api/submit enforces absorberCount, records rev in dist, computes Top 1% rank, guards custom flair, and protects archive streaks', async () => {
  const date = '2026-12-06'; // Sunday: K=5, A in {1, 2}
  const puzzle = getPuzzleForDate(date);
  const wrongGuess = makeWrongGuessMatchingKA(puzzle.board, puzzle.k, puzzle.a);
  const correctGuess = boardToString(puzzle.board);

  // Build a guess with exact K objects but WRONG absorber count (all SLASH)
  const wrongAbsBoard = new Uint8Array(CELL_COUNT).fill(EMPTY);
  for (let i = 0; i < puzzle.k; i++) {
    wrongAbsBoard[i] = puzzle.a > 0 ? SLASH : ABSORBER;
  }
  const wrongAbsGuess = boardToString(wrongAbsBoard);

  // --- Scenario A: 400 absorber guard, 3rd-miss rev in dist, streak reset ---
  const redisA = new InMemoryRedis();
  const redditA = new MockReddit();
  await redisA.set('post:t3_subA', date);
  await redisA.hSet('st:t2_bob', {
    cur: '5',
    best: '9',
    last: '2026-12-05',
    wins: '10',
    parPlus: '6',
  });
  const routerA = createApiRouter({
    getContext: () => ({
      postId: 't3_subA',
      userId: 't2_bob',
      username: 'bob',
      subredditName: 'sondetest',
    }),
    redis: redisA,
    reddit: redditA,
    getTodayUtc: () => date,
  });

  // Wrong absorber count -> 400 with NO penalty
  const badAbsRes = await routerA.request('/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guess: wrongAbsGuess }),
  });
  assert.equal(badAbsRes.status, 400);

  // 3 wrong guesses -> reveal + dist['rev'] incremented
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await routerA.request('/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guess: wrongGuess }),
    });
    const json: unknown = await res.json();
    assert.ok(isRecord(json));
    assert.equal(json['result'], 'wrong');
    assert.equal(json['attemptsLeft'], 3 - attempt);
  }

  const revRes = await routerA.request('/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guess: wrongGuess }),
  });
  const revJson: unknown = await revRes.json();
  assert.ok(isRecord(revJson));
  assert.equal(revJson['result'], 'rev');
  const distA = await redisA.hGetAll(`dist:${date}`);
  assert.equal(distA['rev'], '1');

  // --- Scenario B: Inverted rank fix (Top 1% for #1 of 100, Top 100% for worst) ---
  const rankTop = computeRankStats({ '1': '1', '5': '89', rev: '10' }, 1);
  assert.equal(rankTop.percentile, 1);
  assert.equal(rankTop.totalSolvers, 90);
  const rankWorst = computeRankStats({ '1': '1', '5': '99' }, 5);
  assert.equal(rankWorst.percentile, 100);
  const rankWithRevs = computeRankStats({ '2': '1', rev: '9' }, 2);
  assert.equal(rankWithRevs.percentile, 10);
  assert.equal(rankWithRevs.totalSolvers, 1);

  // --- Scenario C: Concurrent lock 429, custom mod flair preserved, SONDE flair updated ---
  const redisC = new InMemoryRedis();
  const redditC = new MockReddit();
  redditC.existingFlairByUser.set('moduser', 'Subreddit Mod');
  await redisC.set('post:t3_subC', date);
  const routerC = createApiRouter({
    getContext: () => ({
      postId: 't3_subC',
      userId: 't2_mod',
      username: 'moduser',
      subredditName: 'sondetest',
    }),
    redis: redisC,
    reddit: redditC,
    getTodayUtc: () => date,
  });

  await redisC.set(`lock:u:${date}:t2_mod`, 'held-token');
  const lockedSub = await routerC.request('/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guess: correctGuess }),
  });
  assert.equal(lockedSub.status, 429);
  await redisC.del(`lock:u:${date}:t2_mod`);

  const modWin = await routerC.request('/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guess: correctGuess }),
  });
  assert.equal(modWin.status, 200);
  assert.equal(redditC.flairs.length, 0); // Custom mod flair was NOT overwritten!

  // --- Scenario D: Archive puzzle solve does NOT inflate streak or overwrite newer lastDate ---
  const redisD = new InMemoryRedis();
  const redditD = new MockReddit();
  const archiveDate = '2026-12-01';
  const archivePuzzle = getPuzzleForDate(archiveDate);
  await redisD.set('post:t3_arch', archiveDate);
  await redisD.hSet('st:t2_cara', {
    cur: '6',
    best: '6',
    last: '2026-12-06',
    wins: '6',
    parPlus: '4',
  });
  const routerD = createApiRouter({
    getContext: () => ({
      postId: 't3_arch',
      userId: 't2_cara',
      username: 'cara',
      subredditName: 'sondetest',
    }),
    redis: redisD,
    reddit: redditD,
    getTodayUtc: () => '2026-12-06',
  });

  const archWin = await routerD.request('/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guess: boardToString(archivePuzzle.board) }),
  });
  assert.equal(archWin.status, 200);
  const archSt = await redisD.hGetAll('st:t2_cara');
  assert.equal(archSt['cur'], '6'); // Not inflated!
  assert.equal(archSt['last'], '2026-12-06'); // Not overwritten with 2026-12-01!
  assert.equal(archSt['wins'], '7');
  assert.equal(redditD.flairs.length, 1);

  assert.equal(
    computeFlairTier({ cur: 100, best: 100, wins: 100, parPlus: 20 }),
    'Principal'
  );
  assert.ok(
    formatUserFlairText({ cur: 30, best: 30, wins: 30, parPlus: 16 }).includes(
      '(Physicist)'
    )
  );
});

void test('POST /api/giveup records rev, POST /api/share deduplicates & falls back, and menu.ts URL/200 behavior', async () => {
  const date = '2026-12-07';
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();
  await redis.set('post:t3_share1', date);
  await redis.set('thread:t3_share1', 't1_pinned_thread');
  await redis.hSet('st:t2_dan', {
    cur: '4',
    best: '8',
    last: '2026-12-06',
    wins: '12',
    parPlus: '7',
  });

  const router = createApiRouter({
    getContext: () => ({
      postId: 't3_share1',
      userId: 't2_dan',
      username: 'dan',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });

  const giveUpRes = await router.request('/giveup', { method: 'POST' });
  assert.equal(giveUpRes.status, 200);
  const dist = await redis.hGetAll(`dist:${date}`);
  assert.equal(dist['rev'], '1');

  const share1 = await router.request('/share', { method: 'POST' });
  const share1Json: unknown = await share1.json();
  assert.ok(isRecord(share1Json));
  assert.equal(share1Json['ok'], true);
  assert.equal(reddit.comments.length, 1);
  assert.equal(reddit.comments[0]?.id, 't1_pinned_thread');
  assert.equal(reddit.comments[0]?.runAs, 'USER');

  const share2 = await router.request('/share', { method: 'POST' });
  const share2Json: unknown = await share2.json();
  assert.ok(isRecord(share2Json));
  assert.equal(share2Json['alreadyShared'], true);
  assert.equal(reddit.comments.length, 1);

  reddit.failComment = true;
  const routerFb = createApiRouter({
    getContext: () => ({
      postId: 't3_share1',
      userId: 't2_erin',
      username: 'erin',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });
  await routerFb.request('/giveup', { method: 'POST' });
  const fbRes = await routerFb.request('/share', { method: 'POST' });
  const fbJson: unknown = await fbRes.json();
  assert.ok(isRecord(fbJson));
  assert.equal(fbJson['ok'], false);
  assert.equal(fbJson['fallbackCopy'], true);

  // resolvePostDate must NOT mutate Redis when neither post:{postId} nor postData exists
  const resolvedFallbackDate = await resolvePostDate('t3_unknown', redis, {});
  assert.equal(typeof resolvedFallbackDate, 'string');
  assert.equal(await redis.get('post:t3_unknown'), undefined);

  // Menu URL helper strips t3_ prefix and prefers post.url; menu error returns HTTP 200
  assert.equal(
    buildPostNavigateUrl({ postId: 't3_abc123' }, 'sonde'),
    'https://www.reddit.com/r/sonde/comments/abc123'
  );
  assert.equal(
    buildPostNavigateUrl(
      { postId: 't3_abc123', url: 'https://www.reddit.com/r/sonde/comments/abc123/sonde_001/' },
      'sonde'
    ),
    'https://www.reddit.com/r/sonde/comments/abc123/sonde_001/'
  );
  const failingMenu = createMenuRouter({
    createPost: async () => {
      throw new Error('boom');
    },
    getSubredditName: () => 'sonde',
  });
  const menuErrRes = await failingMenu.request('/post-create', {
    method: 'POST',
  });
  assert.equal(menuErrRes.status, 200);
  const menuErrJson: unknown = await menuErrRes.json();
  assert.ok(isRecord(menuErrJson));
  assert.equal(typeof menuErrJson['showToast'], 'string');
});

void test('Heatmap skips Monte Carlo sim at n >= 50, accounts for reversible partner ray usage, and enforces trapOpener > 0%', () => {
  clearHeatmapCacheForTests();
  const puzzle = getPuzzleForDate('2026-12-09');

  // Pick a non-free high-info port with a non-absorbed exit partner
  let targetPort = -1;
  let partnerPort = -1;
  for (let p = 0; p < PORT_COUNT; p++) {
    if (p === puzzle.opening.port || p === puzzle.opening.exit) continue;
    const sig = puzzle.signature[p];
    if (sig && !sig.absorbed && sig.exit !== null) {
      targetPort = p;
      partnerPort = sig.exit;
      break;
    }
  }
  assert.ok(targetPort >= 0 && partnerPort >= 0);

  // Calling directly with n = 60 must NOT run/cache the 500-agent simulation
  const open60 = new Array<number>(PORT_COUNT).fill(0);
  const use60 = new Array<number>(PORT_COUNT).fill(0);
  open60[targetPort] = 60;
  use60[targetPort] = 60; // partnerPort has 0 direct hits, but effective ray usage is 100%!
  const hm60 = buildCommunityHeatmap(puzzle, open60, use60);
  assert.equal(hm60.sourceLabel, 'Community · 60 players');
  assert.equal(hasSimulatedHeatmapCached('2026-12-09'), false);
  // partnerPort must NOT be flagged as 0% blindspot because its reversible ray was probed by 100%!
  assert.notEqual(hm60.blindspot?.port, partnerPort);

  // If all openings are on a high-info port (no low-info port > 0%), trapOpener must be null or strictly low-info with pct > 0
  if (hm60.trapOpener !== null) {
    assert.ok(hm60.trapOpener.pct > 0);
  }

  // Cold-start blending at n = 0, 19, 35
  const zeros = new Array<number>(PORT_COUNT).fill(0);
  const hm0 = buildCommunityHeatmap(puzzle, zeros, zeros);
  assert.equal(hm0.sourceLabel, 'Lab simulation · n=500');
  assert.equal(hasSimulatedHeatmapCached('2026-12-09'), true);

  const open19 = new Array<number>(PORT_COUNT).fill(0);
  open19[targetPort] = 19;
  const hm19 = buildCommunityHeatmap(puzzle, open19, open19);
  assert.deepEqual(hm19.openingPct, hm0.openingPct);

  // Verify human-readable port labels (no raw "port 12") in heatmap notes
  if (hm0.blindspot) {
    assert.match(hm0.blindspot.note, /(Top|Right|Bottom|Left)-[1-5]/);
  }
  if (hm0.trapOpener) {
    assert.match(hm0.trapOpener.note, /(Top|Right|Bottom|Left)-[1-5]/);
  }

  const open35 = new Array<number>(PORT_COUNT).fill(0);
  open35[targetPort] = 35;
  const hm35 = buildCommunityHeatmap(puzzle, open35, open35);
  assert.equal(hm35.sourceLabel, 'Blended lab + community · 35 players');
});

void test('POST /api/draft validates format, requires auth, persists draftMarks to GET /api/init, and ignores writes after completion', async () => {
  const date = '2026-12-14';
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();
  await redis.set('post:t3_draft1', date);

  // Logged-out visitor gets 401
  const anonRouter = createApiRouter({
    getContext: () => ({
      postId: 't3_draft1',
      loid: 'anon_draft',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });
  const unauthRes = await anonRouter.request('/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ marks: '?????????????????????????' }),
  });
  assert.equal(unauthRes.status, 401);

  const authRouter = createApiRouter({
    getContext: () => ({
      postId: 't3_draft1',
      userId: 't2_draftuser',
      username: 'draftuser',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });

  // Invalid format -> 400
  const badRes = await authRouter.request('/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ marks: 'too-short' }),
  });
  assert.equal(badRes.status, 400);

  // Valid 25-char draft string saves & comes back via /init
  const validDraft = '/?.\\?A???????????..??????';
  const okRes = await authRouter.request('/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ marks: validDraft }),
  });
  assert.equal(okRes.status, 200);

  const initRes = await authRouter.request('/init');
  const initJson: unknown = await initRes.json();
  assert.ok(isRecord(initJson));
  assert.equal(initJson['draftMarks'], validDraft);

  // After giveup, draft endpoint is a clean 200 no-op and preserves stored draft
  await authRouter.request('/giveup', { method: 'POST' });
  const afterRes = await authRouter.request('/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ marks: '?????????????????????????' }),
  });
  assert.equal(afterRes.status, 200);
  const storedAfter = await redis.hGetAll(`u:${date}:t2_draftuser`);
  assert.equal(storedAfter['draft'], validDraft);
});

void test('Daily Easy/Med/Hard tiers isolate progress, update tierStatuses, and preserve same-day streak when giving up a harder tier', async () => {
  const date = '2026-12-05'; // Saturday: canonical tier is hard (K=5)
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();
  await redis.set('post:t3_tiers1', date);

  const router = createApiRouter({
    getContext: () => ({
      postId: 't3_tiers1',
      userId: 't2_tierplayer',
      username: 'tierplayer',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });

  // Verify Easy (K=3), Med (K=4), Hard (K=5) are all available on the same day
  const easyInit = await (await router.request('/init?tier=easy')).json();
  const medInit = await (await router.request('/init?tier=med')).json();
  const hardInit = await (await router.request('/init?tier=hard')).json();
  assert.ok(isRecord(easyInit) && isRecord(medInit) && isRecord(hardInit));
  assert.equal(easyInit['tier'], 'easy');
  assert.equal(easyInit['k'], 3);
  assert.equal(medInit['tier'], 'med');
  assert.equal(medInit['k'], 4);
  assert.equal(hardInit['tier'], 'hard');
  assert.equal(hardInit['k'], 5);

  // Fire 1 probe and solve Easy -> streak becomes 1, tierStatuses.easy === 'win'
  const easyPuzzle = getPuzzleForDate(date, 'easy');
  const probePort = (easyPuzzle.opening.port + 1) % PORT_COUNT;
  await router.request('/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port: probePort, tier: 'easy' }),
  });
  const easyWin = await (
    await router.request('/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guess: boardToString(easyPuzzle.board),
        tier: 'easy',
      }),
    })
  ).json();
  assert.ok(isRecord(easyWin));
  assert.equal(easyWin['result'], 'win');
  assert.ok(
    typeof easyWin['shareText'] === 'string' &&
      easyWin['shareText'].includes('Easy')
  );

  // Give up on Hard the same day -> must NOT wipe streak earned from Easy today!
  const hardGiveUp = await (
    await router.request('/giveup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier: 'hard' }),
    })
  ).json();
  assert.ok(isRecord(hardGiveUp));
  assert.equal(hardGiveUp['status'], 'rev');
  const streakAfter = await redis.hGetAll('st:t2_tierplayer');
  assert.equal(streakAfter['cur'], '1');

  // Re-init on Med shows easy='win', med='play', hard='rev'
  const medAfter = await (await router.request('/init?tier=med')).json();
  assert.ok(isRecord(medAfter));
  assert.deepEqual(medAfter['tierStatuses'], {
    easy: 'win',
    med: 'play',
    hard: 'rev',
  });
});

void test('GET /api/splash returns live win solver count (excluding rev), omits board, and performs zero Redis writes', async () => {
  const date = '2026-12-08';
  const puzzle = getPuzzleForDate(date);
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();

  await redis.set('post:t3_splash1', date);
  await redis.hSet(`dist:${date}`, {
    '1': '2',
    '4': '5',
    rev: '9',
  });
  await redis.hSet(`u:${date}:t2_winner`, {
    st: 'win',
    sc: '3',
    seq: '1,2,3',
    sub: '0',
  });
  await redis.hSet('st:t2_winner', {
    cur: '6',
    best: '8',
    wins: '10',
    parPlus: '5',
  });
  await redis.hSet(`u:${date}:t2_revuser`, {
    st: 'rev',
    seq: '1',
    sub: '3',
  });

  const snapshotSizes = () => ({
    strings: redis.strings.size,
    hashes: redis.hashes.size,
    zsets: redis.zsets.size,
    ttls: redis.ttls.size,
  });

  const before = snapshotSizes();

  // Logged-out visitor
  const anonRouter = createApiRouter({
    getContext: () => ({
      postId: 't3_splash1',
      loid: 'anon_splash_1',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });
  const anonRes = await anonRouter.request('/splash');
  assert.equal(anonRes.status, 200);
  const anonJson: unknown = await anonRes.json();
  assert.ok(isRecord(anonJson));
  assert.equal(anonJson['date'], date);
  assert.equal(anonJson['puzzleNumber'], puzzle.puzzleNumber);
  assert.equal(anonJson['weekday'], puzzle.weekday);
  assert.equal(anonJson['k'], puzzle.k);
  assert.equal(anonJson['a'], puzzle.a);
  assert.equal(anonJson['par'], puzzle.par);
  assert.equal(anonJson['totalSolvers'], 7); // 2 + 5 wins; excludes rev=9
  assert.equal(anonJson['authenticated'], false);
  assert.equal(anonJson['userStatus'], 'play');
  assert.equal(anonJson['streakCur'], 0);
  assert.equal('userScore' in anonJson, false);
  assert.equal('board' in anonJson, false);
  assert.equal('opening' in anonJson, false);
  assert.deepEqual(snapshotSizes(), before);

  // Authenticated winning player
  const winRouter = createApiRouter({
    getContext: () => ({
      postId: 't3_splash1',
      userId: 't2_winner',
      username: 'winner',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });
  const winRes = await winRouter.request('/splash');
  assert.equal(winRes.status, 200);
  const winJson: unknown = await winRes.json();
  assert.ok(isRecord(winJson));
  assert.equal(winJson['totalSolvers'], 7);
  assert.equal(winJson['authenticated'], true);
  assert.equal(winJson['userStatus'], 'win');
  assert.equal(winJson['userScore'], 3);
  assert.equal(winJson['streakCur'], 6);
  assert.equal('board' in winJson, false);
  assert.deepEqual(snapshotSizes(), before);

  // Authenticated revealed player omits userScore
  const revRouter = createApiRouter({
    getContext: () => ({
      postId: 't3_splash1',
      userId: 't2_revuser',
      username: 'revuser',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });
  const revRes = await revRouter.request('/splash');
  assert.equal(revRes.status, 200);
  const revJson: unknown = await revRes.json();
  assert.ok(isRecord(revJson));
  assert.equal(revJson['userStatus'], 'rev');
  assert.equal('userScore' in revJson, false);
  assert.deepEqual(snapshotSizes(), before);
});

void test('Daily Top-5 leaderboard orders by lowest pings then earliest timestamp, sets 90d TTL, flags isMe, and formats discussionUrl', async () => {
  const date = '2026-12-10';
  const puzzle = getPuzzleForDate(date);
  const correctGuess = boardToString(puzzle.board);
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();
  const baseDayMs = Date.parse('2026-12-10T00:00:00.000Z');

  await redis.set('post:t3_lbpost', date);
  await redis.set('thread:t3_lbpost', 't1_pin789');

  // Collect 4 non-opening distinct ports so we can vary ping scores cleanly
  const distinctPorts: number[] = [];
  const seen = new Set<number>([puzzle.opening.port]);
  if (puzzle.opening.exit !== null) seen.add(puzzle.opening.exit);
  for (let p = 0; p < PORT_COUNT && distinctPorts.length < 4; p++) {
    if (seen.has(p)) continue;
    const sig = puzzle.signature[p];
    if (!sig) continue;
    distinctPorts.push(p);
    seen.add(p);
    if (!sig.absorbed && sig.exit !== null) seen.add(sig.exit);
  }
  assert.ok(distinctPorts.length >= 4);

  const runWin = async (opts: {
    userId: `t2_${string}`;
    username?: string;
    fallbackUsername?: string;
    probeCount: number;
    secondsOfDay: number;
  }): Promise<Record<string, unknown>> => {
    reddit.currentUsername = opts.fallbackUsername;
    const router = createApiRouter({
      getContext: () => ({
        postId: 't3_lbpost',
        userId: opts.userId,
        ...(opts.username !== undefined ? { username: opts.username } : {}),
        subredditName: 'sondetest',
      }),
      redis,
      reddit,
      getTodayUtc: () => date,
      getNowMs: () => baseDayMs + opts.secondsOfDay * 1000,
    });

    for (let i = 0; i < opts.probeCount; i++) {
      const port = distinctPorts[i];
      assert.ok(port !== undefined);
      const pr = await router.request('/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port }),
      });
      assert.equal(pr.status, 200);
    }

    const sub = await router.request('/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guess: correctGuess }),
    });
    assert.equal(sub.status, 200);
    const json: unknown = await sub.json();
    assert.ok(isRecord(json));
    return json;
  };

  // 0-ping spoiler solve still wins personally, but MUST NOT enter the public Top-5 leaderboard
  const zeroWinJson = await runWin({
    userId: 't2_u0',
    username: 'spoiler_zero',
    probeCount: 0,
    secondsOfDay: 100,
  });
  assert.equal(zeroWinJson['result'], 'win');
  assert.equal(zeroWinJson['score'], 0);

  // 6 legitimate solvers (pings >= 1): tie on score 2 (early_two at 1000s vs late_two at 5000s), score 1 best, score 3 x2, score 4 pushed out of Top 5
  await runWin({
    userId: 't2_u1',
    username: 'late_two',
    probeCount: 2,
    secondsOfDay: 5000,
  });
  await runWin({
    userId: 't2_u2',
    username: 'early_two',
    probeCount: 2,
    secondsOfDay: 1000,
  });
  await runWin({
    userId: 't2_u3',
    username: 'sixth_four',
    probeCount: 4,
    secondsOfDay: 500,
  });
  await runWin({
    userId: 't2_u4',
    username: 'mid_three_late',
    probeCount: 3,
    secondsOfDay: 9000,
  });
  await runWin({
    userId: 't2_u5',
    // No ctx.username -> exercises fallback reddit.getCurrentUsername() for BOTH leaderboard AND auto-flair!
    fallbackUsername: 'mid_three_early',
    probeCount: 3,
    secondsOfDay: 2000,
  });
  const bestWinJson = await runWin({
    userId: 't2_u6',
    username: 'ace_one',
    probeCount: 1,
    secondsOfDay: 40_000,
  });

  // Verify fallback username user ALSO got flair updated!
  assert.ok(
    reddit.flairs.some((f) => f.username === 'mid_three_early'),
    'Fallback getCurrentUsername() user did not receive flair update'
  );

  // Verify 90d TTL on lb:{date}
  assert.equal(redis.ttls.get(`lb:${date}`), 90 * 24 * 60 * 60);

  // Verify discussionUrl strips t3_ and t1_ cleanly on win response
  assert.equal(
    bestWinJson['discussionUrl'],
    'https://www.reddit.com/r/sondetest/comments/lbpost/comment/pin789/'
  );

  // Verify Top-5 ordering (spoiler_zero excluded!) and isMe flag for ace_one
  const lb = bestWinJson['leaderboard'];
  assert.ok(Array.isArray(lb));
  assert.deepEqual(lb, [
    { rank: 1, username: 'ace_one', score: 1, isMe: true },
    { rank: 2, username: 'early_two', score: 2, isMe: false },
    { rank: 3, username: 'late_two', score: 2, isMe: false },
    { rank: 4, username: 'mid_three_early', score: 3, isMe: false },
    { rank: 5, username: 'mid_three_late', score: 3, isMe: false },
  ]);

  // Verify GET /api/init for completed user highlights their own isMe via fallback getCurrentUsername
  reddit.currentUsername = 'mid_three_early';
  const initRouter = createApiRouter({
    getContext: () => ({
      postId: 't3_lbpost',
      userId: 't2_u5',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });
  const initRes = await initRouter.request('/init');
  assert.equal(initRes.status, 200);
  const initJson: unknown = await initRes.json();
  assert.ok(isRecord(initJson));
  assert.equal(
    initJson['discussionUrl'],
    'https://www.reddit.com/r/sondetest/comments/lbpost/comment/pin789/'
  );
  assert.deepEqual(initJson['leaderboard'], [
    { rank: 1, username: 'ace_one', score: 1, isMe: false },
    { rank: 2, username: 'early_two', score: 2, isMe: false },
    { rank: 3, username: 'late_two', score: 2, isMe: false },
    { rank: 4, username: 'mid_three_early', score: 3, isMe: true },
    { rank: 5, username: 'mid_three_late', score: 3, isMe: false },
  ]);

  // Verify discussionUrl fallback when thread:{postId} is absent on POST /api/giveup
  await redis.del('thread:t3_lbpost');
  const giveUpRouter = createApiRouter({
    getContext: () => ({
      postId: 't3_lbpost',
      userId: 't2_quitter',
      username: 'quitter',
      subredditName: 'sondetest',
    }),
    redis,
    reddit,
    getTodayUtc: () => date,
  });
  const giveUpRes = await giveUpRouter.request('/giveup', { method: 'POST' });
  assert.equal(giveUpRes.status, 200);
  const giveUpJson: unknown = await giveUpRes.json();
  assert.ok(isRecord(giveUpJson));
  assert.equal(
    giveUpJson['discussionUrl'],
    'https://www.reddit.com/r/sondetest/comments/lbpost/'
  );
  assert.ok(Array.isArray(giveUpJson['leaderboard']));
  assert.equal(giveUpJson['leaderboard'].length, 5);
});

void test('Read-only /splash and logged-out /init perform zero Redis writes with postData.date and missing post:{postId}, while non-readOnly backfill sets 365d TTL', async () => {
  const date = '2026-12-11';
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();

  // No pre-seeded post:t3_cold1 key in Redis; date comes from ctx.postData
  const router = createApiRouter({
    getContext: () => ({
      postId: 't3_cold1',
      loid: 'anon_cold',
      subredditName: 'sondetest',
      postData: { date },
    }),
    redis,
    reddit,
    getTodayUtc: () => '2026-12-20',
  });

  const splashRes = await router.request('/splash');
  assert.equal(splashRes.status, 200);
  const splashJson: unknown = await splashRes.json();
  assert.ok(isRecord(splashJson));
  assert.equal(splashJson['date'], date);
  assert.equal(redis.strings.size, 0);
  assert.equal(redis.hashes.size, 0);
  assert.equal(redis.zsets.size, 0);
  assert.equal(redis.ttls.size, 0);

  const initRes = await router.request('/init');
  assert.equal(initRes.status, 200);
  const initJson: unknown = await initRes.json();
  assert.ok(isRecord(initJson));
  assert.equal(initJson['date'], date);
  assert.equal(redis.strings.size, 0);
  assert.equal(redis.hashes.size, 0);
  assert.equal(redis.zsets.size, 0);
  assert.equal(redis.ttls.size, 0);

  // Non-readOnly resolvePostDate backfills post:{postId} with 365d TTL
  const backfilled = await resolvePostDate('t3_cold1', redis, { date });
  assert.equal(backfilled, date);
  assert.equal(await redis.get('post:t3_cold1'), date);
  const ttl = redis.ttls.get('post:t3_cold1') ?? 0;
  assert.ok(ttl >= 365 * 24 * 60 * 60 - 5 && ttl <= 365 * 24 * 60 * 60 + 5);
});

void test('Leaderboard tie-breaker stays chronological across UTC midnight and preserves first solve if user state expires', async () => {
  const date = '2026-12-12';
  const puzzle = getPuzzleForDate(date);
  const correctGuess = boardToString(puzzle.board);
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();
  await redis.set('post:t3_mid1', date);

  // Find 2 distinct non-opening ports
  const distinctPorts: number[] = [];
  const seen = new Set<number>([puzzle.opening.port]);
  if (puzzle.opening.exit !== null) seen.add(puzzle.opening.exit);
  for (let p = 0; p < PORT_COUNT && distinctPorts.length < 2; p++) {
    if (seen.has(p)) continue;
    const sig = puzzle.signature[p];
    if (!sig) continue;
    distinctPorts.push(p);
    seen.add(p);
    if (!sig.absorbed && sig.exit !== null) seen.add(sig.exit);
  }
  assert.ok(distinctPorts.length >= 2);

  const solveAt = async (opts: {
    userId: `t2_${string}`;
    username: string;
    probeCount: number;
    isoTimestamp: string;
  }): Promise<Record<string, unknown>> => {
    const router = createApiRouter({
      getContext: () => ({
        postId: 't3_mid1',
        userId: opts.userId,
        username: opts.username,
        subredditName: 'sondetest',
      }),
      redis,
      reddit,
      getTodayUtc: () => date,
      getNowMs: () => Date.parse(opts.isoTimestamp),
    });

    for (let i = 0; i < opts.probeCount; i++) {
      const port = distinctPorts[i];
      assert.ok(port !== undefined);
      const pr = await router.request('/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port }),
      });
      assert.equal(pr.status, 200);
    }

    const res = await router.request('/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guess: correctGuess }),
    });
    assert.equal(res.status, 200);
    const json: unknown = await res.json();
    assert.ok(isRecord(json));
    return json;
  };

  // Next-day solver (D+1 00:05Z) submits first in wall-clock test order, same 2 pings
  await solveAt({
    userId: 't2_nextday',
    username: 'next_day_solver',
    probeCount: 2,
    isoTimestamp: '2026-12-13T00:05:00.000Z',
  });

  // Same-day solver (D 23:00Z) with equal 2 pings MUST rank #1 ahead of D+1 00:05Z!
  const sameDayRes = await solveAt({
    userId: 't2_sameday',
    username: 'same_day_solver',
    probeCount: 2,
    isoTimestamp: '2026-12-12T23:00:00.000Z',
  });

  assert.deepEqual(sameDayRes['leaderboard'], [
    { rank: 1, username: 'same_day_solver', score: 2, isMe: true },
    { rank: 2, username: 'next_day_solver', score: 2, isMe: false },
  ]);

  const originalComposite = await redis.zScore(
    `lb:${date}`,
    'next_day_solver'
  );
  assert.ok(originalComposite !== undefined);

  // Simulate 21d u:{date}:{userId} TTL expiry and replay in 0 pings -> must NOT overwrite lb:{date}!
  await redis.del(`u:${date}:t2_nextday`);
  const replayRes = await solveAt({
    userId: 't2_nextday',
    username: 'next_day_solver',
    probeCount: 0,
    isoTimestamp: '2027-01-10T12:00:00.000Z',
  });

  assert.equal(
    await redis.zScore(`lb:${date}`, 'next_day_solver'),
    originalComposite
  );
  assert.deepEqual(replayRes['leaderboard'], [
    { rank: 1, username: 'same_day_solver', score: 2, isMe: false },
    { rank: 2, username: 'next_day_solver', score: 2, isMe: true },
  ]);
});
