import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ABSORBER,
  BACK,
  CELL_COUNT,
  EMPTY,
  MAX_HOPS,
  PORT_COUNT,
  SLASH,
  UNKNOWN,
  boardToString,
  canonicalBoardKey,
  checkMarksAgainstProbes,
  computeSignature,
  countObjects,
  decodeBoard,
  encodeBoard,
  formatPortLabel,
  oppositePort,
  stringToBoard,
  trace,
  transformBoard,
} from '../shared/trace.ts';
import { formatShareText } from '../shared/share.ts';
import { BANK_DAYS, PUZZLE_BANK } from './bank.ts';
import { isIsoDate } from './puzzle.ts';
import { countSolutions, minTouchingRays } from './solver.ts';

function makeSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function makeRandomBoard(nextUint: () => number, k: number): Uint8Array {
  const board = new Uint8Array(CELL_COUNT);
  let placed = 0;
  while (placed < k) {
    const idx = nextUint() % CELL_COUNT;
    if (board[idx] === EMPTY) {
      board[idx] = (nextUint() % 3) + 1;
      placed += 1;
    }
  }
  return board;
}

void test('reversibility, finite hops (<=50), and no self-returns across 100 random boards x 20 ports', () => {
  const rng = makeSeededRng(20261201);
  for (let b = 0; b < 100; b++) {
    const k = 3 + (b % 4); // 3..6 objects
    const board = makeRandomBoard(rng, k);
    for (let p = 0; p < PORT_COUNT; p++) {
      const res = trace(board, p);
      assert.ok(
        res.hops >= 1 && res.hops <= MAX_HOPS,
        `Board ${b} port ${p} hops out of range: ${res.hops}`
      );
      if (!res.absorbed) {
        assert.notEqual(res.exit, null);
        const exitPort = res.exit!;
        assert.notEqual(
          exitPort,
          p,
          `Self-return detected on board ${b} port ${p}`
        );
        const rev = trace(board, exitPort);
        assert.equal(rev.absorbed, false);
        assert.equal(rev.exit, p);
        assert.equal(rev.hops, res.hops);
        assert.equal(rev.bounces, res.bounces);
      } else {
        assert.equal(res.exit, null);
      }
    }
  }
});

void test('5 hand-calculated fixture boards verify exact (exit, hops, absorbed, bounces)', () => {
  // Fixture 1: Empty board — all rays pass straight through in 5 hops, 0 bounces
  const empty = stringToBoard('.........................');
  for (let p = 0; p < PORT_COUNT; p++) {
    const res = trace(empty, p);
    assert.deepEqual(res, {
      port: p,
      exit: oppositePort(p),
      hops: 5,
      absorbed: false,
      bounces: 0,
    });
  }

  // Fixture 2: Single SLASH at (0,0)
  // Port 0 enters (0,0) going down -> '/' sends left -> exits port 19 in 1 hop, 1 bounce.
  // Port 5 enters row 0 from right -> traverses (0,4)..(0,0), hits '/' -> goes down (1,0)..(4,0) -> exits port 14 in 9 hops, 1 bounce.
  const f2 = stringToBoard('/........................');
  assert.deepEqual(trace(f2, 0), {
    port: 0,
    exit: 19,
    hops: 1,
    absorbed: false,
    bounces: 1,
  });
  assert.deepEqual(trace(f2, 5), {
    port: 5,
    exit: 14,
    hops: 9,
    absorbed: false,
    bounces: 1,
  });

  // Fixture 3: Single BACK at (2,2)
  // Port 2 enters col 2 from top: (0,2),(1,2),(2,2) hits '\' -> goes right (2,3),(2,4) -> exits port 7 in 5 hops, 1 bounce.
  const f3 = stringToBoard('............\\............');
  assert.deepEqual(trace(f3, 2), {
    port: 2,
    exit: 7,
    hops: 5,
    absorbed: false,
    bounces: 1,
  });

  // Fixture 4: Multi-bounce zig-zag: '/' at (1,1) and '\' at (1,3)
  // Wait: port 1 enters col 1 from top -> (0,1),(1,1) '/' -> left -> (1,0) -> exits port 18 in 3 hops, 1 bounce.
  // Port 13 enters col 1 from bottom -> (4,1),(3,1),(2,1),(1,1) '/' -> right -> (1,2),(1,3) '\' -> down -> (2,3),(3,3),(4,3) -> exits port 11 in 9 hops, 2 bounces!
  const f4 = stringToBoard('....../.\\................');
  assert.deepEqual(trace(f4, 13), {
    port: 13,
    exit: 11,
    hops: 9,
    absorbed: false,
    bounces: 2,
  });

  // Fixture 5: Mirror deflecting into Absorber: '\' at (0,1) and 'A' at (0,4)
  // Port 1 enters (0,1) from top -> '\' sends right -> (0,2),(0,3),(0,4) 'A' -> absorbed in 4 hops, 1 bounce!
  // Port 5 enters (0,4) from right -> immediately hits 'A' -> absorbed in 1 hop, 0 bounces!
  const f5 = stringToBoard('.\\..A....................');
  assert.deepEqual(trace(f5, 1), {
    port: 1,
    exit: null,
    hops: 4,
    absorbed: true,
    bounces: 1,
  });
  assert.deepEqual(trace(f5, 5), {
    port: 5,
    exit: null,
    hops: 1,
    absorbed: true,
    bounces: 0,
  });
});

void test('encodeBoard/decodeBoard (50-bit BigInt), boardToString/stringToBoard, and D4 canonicalBoardKey invariance', () => {
  // Include objects in the last cells (indices 22, 23, 24 -> bits 44..49) to catch any 32-bit overflow
  const str = '/....\\.......A......../\\A';
  const board = stringToBoard(str);
  assert.equal(boardToString(board), str);
  assert.equal(countObjects(board), 6);

  const encoded = encodeBoard(board);
  const decoded = decodeBoard(encoded);
  assert.equal(boardToString(decoded), str);

  // Verify D4 canonical key is identical across all 8 dihedral symmetries
  const baseKey = canonicalBoardKey(board);
  for (let s = 0; s < 8; s++) {
    const transformed = transformBoard(board, s);
    assert.equal(
      canonicalBoardKey(transformed),
      baseKey,
      `Canonical key diverged for D4 symmetry ${s}`
    );
  }

  assert.throws(() => stringToBoard('too-short'));
  assert.throws(() => stringToBoard('........................X'));

  // Overflow bits (>= 2^50) must be rejected by decodeBoard
  const overflowEncoded = (1n << 50n).toString(36);
  assert.throws(() => decodeBoard(overflowEncoded));
  assert.equal(MAX_HOPS, 52);

  // Calendar-valid ISO date check
  assert.equal(isIsoDate('2026-12-05'), true);
  assert.equal(isIsoDate('2028-02-29'), true);
  assert.equal(isIsoDate('2026-02-30'), false);
  assert.equal(isIsoDate('2026-99-99'), false);
});

void test('PUZZLE_BANK integrity (1,095 days) and spot-checked solver uniqueness across K=3, 4, 5', () => {
  assert.equal(PUZZLE_BANK.length, BANK_DAYS);
  assert.equal(PUZZLE_BANK.length, 1095);

  const seenDates = new Set<string>();
  const spotIndices: number[] = [];

  for (let i = 0; i < PUZZLE_BANK.length; i++) {
    const entry = PUZZLE_BANK[i]!;
    assert.ok(!seenDates.has(entry.d), `Duplicate date in bank: ${entry.d}`);
    seenDates.add(entry.d);

    assert.ok(entry.k >= 3 && entry.k <= 5, `Unexpected k=${entry.k} on ${entry.d}`);
    assert.ok(entry.a >= 0 && entry.a <= 2, `Unexpected a=${entry.a} on ${entry.d}`);
    assert.equal(entry.par, entry.ep + 2, `par !== ep + 2 on ${entry.d}`);
    assert.ok(
      entry.op >= 0 && entry.op < PORT_COUNT,
      `Invalid opening port ${entry.op} on ${entry.d}`
    );

    const board = decodeBoard(entry.b);
    assert.equal(countObjects(board), entry.k, `Object count mismatch on ${entry.d}`);

    let absCount = 0;
    for (let idx = 0; idx < CELL_COUNT; idx++) {
      if (board[idx] === ABSORBER) absCount += 1;
    }
    assert.equal(absCount, entry.a, `Absorber count mismatch on ${entry.d}`);

    // Opening port must not be a straight-through miss
    const opRes = trace(board, entry.op);
    assert.ok(
      opRes.absorbed || opRes.exit !== oppositePort(entry.op) || opRes.hops !== 5,
      `Opening port ${entry.op} is a straight miss on ${entry.d}`
    );

    // Collect 21 spot-check entries spanning all weekdays (K=3, 4, 5)
    if (i < 14 || i === 500 || i === 501 || i === 502 || i === 1091 || i === 1092 || i === 1093 || i === 1094) {
      spotIndices.push(i);
    }
  }

  for (const idx of spotIndices) {
    const entry = PUZZLE_BANK[idx]!;
    const board = decodeBoard(entry.b);
    const sig = computeSignature(board);
    assert.equal(
      countSolutions(sig, entry.k, 2),
      1,
      `Bank entry #${idx} (${entry.d}, K=${entry.k}) is not uniquely solvable`
    );
    assert.ok(
      minTouchingRays(board) >= 2,
      `Bank entry #${idx} (${entry.d}) has an object touched by < 2 distinct rays`
    );
  }
});

void test('formatShareText is strictly spoiler-free, Reddit-Markdown-safe, and reports penalty scores accurately', () => {
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  for (let i = 0; i < weekdays.length; i++) {
    for (const status of ['win', 'rev'] as const) {
      const wrongAttempts = status === 'win' ? i % 3 : 3;
      const text = formatShareText({
        puzzleNumber: 31 + i,
        weekday: weekdays[i]!,
        k: 4,
        probedPorts: [1, 7, 12, 16, 19],
        pings: 5,
        par: 6,
        wrongAttempts,
        status,
        streak: status === 'win' ? 12 : 0,
      });

      assert.equal(text.includes('/'), false, `Share text leaked '/': ${text}`);
      assert.equal(text.includes('\\'), false, `Share text leaked '\\': ${text}`);
      assert.equal(text.includes('A'), false, `Share text leaked 'A': ${text}`);
      assert.ok(text.startsWith('```\n') && text.endsWith('\n```'));
      assert.ok(text.includes('▒▒▒▒▒'));
      assert.ok(text.includes('●'));
      assert.ok(text.includes('SONDE #'));
      if (status === 'win' && wrongAttempts > 0) {
        const expectedScore = 5 + wrongAttempts * 3;
        assert.ok(
          text.includes(`score ${expectedScore}`),
          `Missing penalty score in share text: ${text}`
        );
      }
    }
  }

  // Human-readable port labels across all 4 perimeter sides
  assert.equal(formatPortLabel(0), 'Top-1');
  assert.equal(formatPortLabel(4), 'Top-5');
  assert.equal(formatPortLabel(5), 'Right-1');
  assert.equal(formatPortLabel(9), 'Right-5');
  assert.equal(formatPortLabel(14), 'Bottom-1');
  assert.equal(formatPortLabel(10), 'Bottom-5');
  assert.equal(formatPortLabel(19), 'Left-1');
  assert.equal(formatPortLabel(15), 'Left-5');
});

void test('checkMarksAgainstProbes handles exact, conflicting, and partial UNKNOWN boards', () => {
  const entry = PUZZLE_BANK[0]!;
  const trueBoard = decodeBoard(entry.b);
  const sig = computeSignature(trueBoard);
  const probes = [sig[entry.op]!, sig[(entry.op + 3) % 20]!, sig[(entry.op + 9) % 20]!];

  // 1. Exact concrete board -> 0 conflicts
  const exactCheck = checkMarksAgainstProbes(
    trueBoard,
    probes,
    entry.k,
    entry.k
  );
  assert.deepEqual(exactCheck, {
    conflictPorts: [],
    totalChecked: probes.length,
  });

  // 2. Partial board (only 1 object marked, rest UNKNOWN) -> 0 false conflicts
  const partialMarks = new Uint8Array(CELL_COUNT).fill(UNKNOWN);
  for (let i = 0; i < CELL_COUNT; i++) {
    if (trueBoard[i] !== EMPTY) {
      partialMarks[i] = trueBoard[i]!;
      break;
    }
  }
  const partialCheck = checkMarksAgainstProbes(
    partialMarks,
    probes,
    1,
    entry.k
  );
  assert.deepEqual(partialCheck.conflictPorts, []);

  // 3. Conflicting mark right on port 0 entry cell (0,0) when port 0 is straight-through empty
  const simpleBoard = stringToBoard('............\\...../......');
  const simpleSig = computeSignature(simpleBoard);
  const port0Probe = simpleSig[0]!; // straight through col 0 in 5 hops
  const port2Probe = simpleSig[2]!; // hits '\' at (2,2)

  // Place wrong ABSORBER at (0,0) while leaving rest UNKNOWN (placedCount=1 < targetK=2)
  const badPartial = new Uint8Array(CELL_COUNT).fill(UNKNOWN);
  badPartial[0] = ABSORBER;
  const badCheck = checkMarksAgainstProbes(
    badPartial,
    [port0Probe, port2Probe],
    1,
    2
  );
  assert.deepEqual(badCheck.conflictPorts, [0]);

  // 4. Full wrong concrete board flags exact conflicting probes
  const wrongConcrete = new Uint8Array(CELL_COUNT).fill(EMPTY);
  wrongConcrete[0] = SLASH;
  wrongConcrete[24] = BACK;
  const wrongCheck = checkMarksAgainstProbes(
    wrongConcrete,
    [port0Probe, port2Probe],
    2,
    2
  );
  assert.deepEqual(wrongCheck.conflictPorts, [0, 2]);
});
