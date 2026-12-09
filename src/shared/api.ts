export type PublicProbe = {
  port: number;
  exit: number | null;
  hops: number;
  absorbed: boolean;
};

export type HeatmapHighlight = {
  port: number;
  pct: number;
  note: string;
};

export type HeatmapData = {
  openingCounts: number[];
  uniqueCounts: number[];
  totalPlayers: number;
  openingPct: number[];
  usagePct: number[];
  infoScores: number[];
  sourceLabel: string;
  blindspot: HeatmapHighlight | null;
  trapOpener: HeatmapHighlight | null;
};

export type StreakInfo = {
  cur: number;
  best: number;
  wins: number;
  parPlus: number;
};

export type GameStatus = 'play' | 'win' | 'rev';

export type DifficultyTier = 'easy' | 'med' | 'hard';

export type TierStatusMap = {
  easy: GameStatus;
  med: GameStatus;
  hard: GameStatus;
};

export type SplashResponse = {
  date: string;
  puzzleNumber: number;
  weekday: string;
  k: number;
  a: number;
  par: number;
  totalSolvers: number;
  authenticated: boolean;
  userStatus: GameStatus;
  userScore?: number;
  streakCur: number;
};

export type LeaderboardEntry = {
  rank: number;
  username: string;
  score: number;
  isMe: boolean;
};

export type InitResponse = {
  date: string;
  tier: DifficultyTier;
  tierStatuses?: TierStatusMap;
  puzzleNumber: number;
  weekday: string;
  k: number;
  a: number;
  par: number;
  opening: PublicProbe;
  myProbes: PublicProbe[];
  pings: number;
  wrongAttempts: number;
  attemptsLeft: number;
  status: GameStatus;
  streak: StreakInfo;
  authenticated: boolean;
  canPostToThread: boolean;
  shared: boolean;
  draftMarks?: string;
  board?: string;
  score?: number;
  percentile?: number;
  totalSolvers?: number;
  heatmap?: HeatmapData;
  shareText?: string;
  leaderboard?: LeaderboardEntry[];
  discussionUrl?: string;
};

export type ProbeRequest = {
  port: number;
  tier?: DifficultyTier;
};

export type DraftMarksRequest = {
  marks: string;
  tier?: DifficultyTier;
};

export type DraftMarksResponse = {
  ok: true;
};

export type ProbeResponse = {
  probe: PublicProbe;
  pings: number;
  dup: boolean;
};

export type SubmitRequest = {
  guess: string;
  tier?: DifficultyTier;
};

export type SubmitWinResponse = {
  result: 'win';
  board: string;
  score: number;
  pings: number;
  wrongAttempts: number;
  percentile: number;
  totalSolvers?: number;
  streak: StreakInfo;
  heatmap: HeatmapData;
  shareText: string;
  leaderboard?: LeaderboardEntry[];
  discussionUrl?: string;
};

export type SubmitWrongResponse = {
  result: 'wrong';
  conflicts: number;
  wrongAttempts: number;
  attemptsLeft: number;
  penaltyPerMiss: number;
};

export type SubmitRevealResponse = {
  result: 'rev';
  conflicts: number;
  wrongAttempts: number;
  attemptsLeft: 0;
  board: string;
  streak: StreakInfo;
  heatmap: HeatmapData;
  shareText: string;
  leaderboard?: LeaderboardEntry[];
  discussionUrl?: string;
};

export type SubmitResponse =
  | SubmitWinResponse
  | SubmitWrongResponse
  | SubmitRevealResponse;

export type GiveUpResponse = {
  status: 'rev';
  board: string;
  streak: StreakInfo;
  heatmap: HeatmapData;
  shareText: string;
  leaderboard?: LeaderboardEntry[];
  discussionUrl?: string;
};

export type ShareSuccessResponse = {
  ok: true;
  commentId: string;
  alreadyShared?: boolean;
};

export type ShareFallbackResponse = {
  ok: false;
  fallbackCopy: true;
  message: string;
};

export type ShareResponse = ShareSuccessResponse | ShareFallbackResponse;

export type ApiErrorResponse = {
  error: string;
};
