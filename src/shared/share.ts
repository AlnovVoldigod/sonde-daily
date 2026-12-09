import type { DifficultyTier, GameStatus } from './api.ts';

const PENALTY_PER_MISS = 3;

export type ShareTextInput = {
  puzzleNumber: number;
  weekday: string;
  k: number;
  tier?: DifficultyTier;
  probedPorts: readonly number[];
  pings: number;
  par: number;
  wrongAttempts: number;
  status: GameStatus;
  streak: number;
};

function tierTitle(tier: DifficultyTier): string {
  if (tier === 'easy') return 'Easy';
  if (tier === 'med') return 'Med';
  return 'Hard';
}

function ordinalTry(attemptNumber: number): string {
  if (attemptNumber === 1) return '1st try';
  if (attemptNumber === 2) return '2nd try';
  if (attemptNumber === 3) return '3rd try';
  return `${attemptNumber}th try`;
}

export function formatShareText(input: ShareTextInput): string {
  const probed = new Set<number>(input.probedPorts);
  const dot = (port: number): string => (probed.has(port) ? '●' : '·');

  const numStr = String(input.puzzleNumber).padStart(3, '0');
  const tierPart = input.tier ? ` · ${tierTitle(input.tier)}` : '';
  const header = `SONDE #${numStr} · ${input.weekday}${tierPart} · K${input.k}`;

  const topRow = `  ${dot(0)} ${dot(1)} ${dot(2)} ${dot(3)} ${dot(4)}`;
  const middleRows: string[] = [];
  for (let r = 0; r < 5; r++) {
    middleRows.push(`${dot(19 - r)}  ▒▒▒▒▒  ${dot(5 + r)}`);
  }
  const bottomRow = `  ${dot(14)} ${dot(13)} ${dot(12)} ${dot(11)} ${dot(10)}`;

  const pingLabel = input.pings === 1 ? '1 ping' : `${input.pings} pings`;
  const penalty = input.wrongAttempts * PENALTY_PER_MISS;
  const finalScore = input.pings + penalty;

  let summary: string;
  if (input.status === 'win') {
    const scorePart =
      penalty > 0 ? `score ${finalScore} (${pingLabel} +${penalty})` : pingLabel;
    summary = `${scorePart} · par ${input.par} · ${ordinalTry(input.wrongAttempts + 1)} ✓`;
  } else {
    summary = `${pingLabel} · par ${input.par} · revealed`;
  }

  const streakLine =
    input.streak > 0 ? `🔥 streak ${input.streak}` : 'streak 0';

  // Fenced code block preserves leading spaces & newlines cleanly in Reddit Markdown comments
  return [
    '```',
    header,
    topRow,
    ...middleRows,
    bottomRow,
    summary,
    streakLine,
    '```',
  ].join('\n');
}
