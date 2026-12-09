import './index.css';

import { navigateTo, showToast } from '@devvit/web/client';
import {
  StrictMode,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createRoot } from 'react-dom/client';
import type {
  DifficultyTier,
  GameStatus,
  GiveUpResponse,
  HeatmapData,
  InitResponse,
  LeaderboardEntry,
  ProbeResponse,
  PublicProbe,
  ShareResponse,
  StreakInfo,
  SubmitResponse,
  TierStatusMap,
} from '../shared/api.ts';
import {
  ABSORBER,
  BACK,
  CELL_COUNT,
  EMPTY,
  GRID_SIZE,
  SLASH,
  UNKNOWN,
  boardToString,
  checkMarksAgainstProbes,
  formatPortLabel,
  stringToBoard,
  traceWithPath,
} from '../shared/trace.ts';
import {
  isReducedMotion,
  playAbsorbed,
  playCellMarkSound,
  playCheckOk,
  playError,
  playMarkTap,
  playProbeExit,
  playProbeFire,
  playSubmitReady,
  playUndo,
  playWin,
  setAudioMuted,
  setMusicEnabled,
  stopAmbientMusic,
} from './audio.ts';

type PairStyle = {
  bg: string;
  border: string;
  ray: string;
};

// Modern Okabe-Ito color-blind-friendly 3D tactile palette for up to 10 Exit Pairs (A–J)
// Every non-absorbed probe uses 2 of 20 ports, so <= 10 unique exit pairs can ever exist on a board.
const PAIR_PALETTE: readonly PairStyle[] = [
  { bg: '#F59E0B', border: '#B45309', ray: '#FBBF24' }, // Amber
  { bg: '#0EA5E9', border: '#0369A1', ray: '#38BDF8' }, // Sky
  { bg: '#F43F5E', border: '#BE123C', ray: '#FB7185' }, // Rose
  { bg: '#10B981', border: '#047857', ray: '#34D399' }, // Emerald
  { bg: '#8B5CF6', border: '#6D28D9', ray: '#A78BFA' }, // Violet
  { bg: '#F97316', border: '#C2410C', ray: '#FB923C' }, // Orange
  { bg: '#14B8A6', border: '#0F766E', ray: '#2DD4BF' }, // Teal
  { bg: '#6366F1', border: '#4338CA', ray: '#818CF8' }, // Indigo
  { bg: '#EC4899', border: '#BE185D', ray: '#F472B6' }, // Pink
  { bg: '#84CC16', border: '#4D7C0F', ray: '#A3E635' }, // Lime
] as const;

const DEFAULT_PAIR_STYLE: PairStyle = {
  bg: '#F59E0B',
  border: '#B45309',
  ray: '#FBBF24',
};

const PROBE_LETTERS = 'ABCDEFGHIJKLMNOPQRST';

const HINT_PORT_ORDER = [
  2, 7, 12, 17, 1, 3, 6, 8, 11, 13, 16, 18, 0, 4, 5, 9, 10, 14, 15, 19,
] as const;

const CONFETTI_SPECS = [
  { cls: 'sonde-cf-1', color: '#F59E0B', round: false },
  { cls: 'sonde-cf-2', color: '#0EA5E9', round: true },
  { cls: 'sonde-cf-3', color: '#10B981', round: false },
  { cls: 'sonde-cf-4', color: '#F43F5E', round: true },
  { cls: 'sonde-cf-5', color: '#8B5CF6', round: false },
  { cls: 'sonde-cf-6', color: '#38BDF8', round: true },
  { cls: 'sonde-cf-7', color: '#F97316', round: false },
  { cls: 'sonde-cf-8', color: '#10B981', round: true },
  { cls: 'sonde-cf-9', color: '#EC4899', round: false },
  { cls: 'sonde-cf-10', color: '#F59E0B', round: true },
  { cls: 'sonde-cf-11', color: '#84CC16', round: false },
  { cls: 'sonde-cf-12', color: '#6366F1', round: true },
] as const;

type PortSide = 'top' | 'right' | 'bottom' | 'left';

type GuideTab = 'guide' | 'warmup';

type ProbeBadge = {
  letter: string;
  bg: string;
  border: string;
  ray: string;
  hops: number;
  absorbed: boolean;
  isOpening: boolean;
  sourcePort: number;
  exitPort: number | null;
};

type BannerMessage = {
  tone: 'neutral' | 'warn' | 'error' | 'ok';
  text: string;
};

type HeatmapLayer = 'usage' | 'opening';

type RevealTraceMode = 'selected' | 'all';

type MarkTool = 'cycle' | number;

type MarkHistoryState = {
  marks: number[];
  history: number[][];
};

type SafeFetchResult = {
  ok: boolean;
  status: number;
  json: unknown;
};

type KeyboardActions = {
  selectTool: (tool: MarkTool) => void;
  undo: () => void;
  check: () => void;
  submit: () => void;
  toggleMute: () => void;
  toggleGuide: () => void;
  canInteractPlay: boolean;
  hasAbsorbers: boolean;
  guideOpen: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPublicProbe(value: unknown): value is PublicProbe {
  if (!isRecord(value)) return false;
  return (
    typeof value['port'] === 'number' &&
    (typeof value['exit'] === 'number' || value['exit'] === null) &&
    typeof value['hops'] === 'number' &&
    typeof value['absorbed'] === 'boolean'
  );
}

function isStreakInfo(value: unknown): value is StreakInfo {
  if (!isRecord(value)) return false;
  return (
    typeof value['cur'] === 'number' &&
    typeof value['best'] === 'number' &&
    typeof value['wins'] === 'number' &&
    typeof value['parPlus'] === 'number'
  );
}

function isGameStatus(value: unknown): value is GameStatus {
  return value === 'play' || value === 'win' || value === 'rev';
}

function isDifficultyTier(value: unknown): value is DifficultyTier {
  return value === 'easy' || value === 'med' || value === 'hard';
}

function isOptionalTierStatuses(
  value: unknown
): value is TierStatusMap | undefined {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return (
    isGameStatus(value['easy']) &&
    isGameStatus(value['med']) &&
    isGameStatus(value['hard'])
  );
}

function isLeaderboardEntry(value: unknown): value is LeaderboardEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value['rank'] === 'number' &&
    typeof value['username'] === 'string' &&
    typeof value['score'] === 'number' &&
    typeof value['isMe'] === 'boolean'
  );
}

function isOptionalLeaderboard(
  value: unknown
): value is LeaderboardEntry[] | undefined {
  if (value === undefined) return true;
  return Array.isArray(value) && value.every(isLeaderboardEntry);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isInitResponse(value: unknown): value is InitResponse {
  if (!isRecord(value)) return false;
  return (
    typeof value['date'] === 'string' &&
    isDifficultyTier(value['tier']) &&
    isOptionalTierStatuses(value['tierStatuses']) &&
    typeof value['puzzleNumber'] === 'number' &&
    typeof value['weekday'] === 'string' &&
    typeof value['k'] === 'number' &&
    typeof value['a'] === 'number' &&
    typeof value['par'] === 'number' &&
    isPublicProbe(value['opening']) &&
    Array.isArray(value['myProbes']) &&
    typeof value['pings'] === 'number' &&
    typeof value['wrongAttempts'] === 'number' &&
    typeof value['attemptsLeft'] === 'number' &&
    isGameStatus(value['status']) &&
    isStreakInfo(value['streak']) &&
    typeof value['authenticated'] === 'boolean' &&
    typeof value['canPostToThread'] === 'boolean' &&
    typeof value['shared'] === 'boolean' &&
    isOptionalString(value['draftMarks']) &&
    isOptionalLeaderboard(value['leaderboard']) &&
    isOptionalString(value['discussionUrl'])
  );
}

function isProbeResponse(value: unknown): value is ProbeResponse {
  if (!isRecord(value)) return false;
  return (
    isPublicProbe(value['probe']) &&
    typeof value['pings'] === 'number' &&
    typeof value['dup'] === 'boolean'
  );
}

function isSubmitResponse(value: unknown): value is SubmitResponse {
  if (!isRecord(value)) return false;
  const result = value['result'];
  if (result === 'wrong') return true;
  if (result === 'win' || result === 'rev') {
    return (
      isOptionalLeaderboard(value['leaderboard']) &&
      isOptionalString(value['discussionUrl'])
    );
  }
  return false;
}

function isGiveUpResponse(value: unknown): value is GiveUpResponse {
  if (!isRecord(value)) return false;
  return (
    value['status'] === 'rev' &&
    typeof value['board'] === 'string' &&
    isStreakInfo(value['streak']) &&
    typeof value['shareText'] === 'string' &&
    isOptionalLeaderboard(value['leaderboard']) &&
    isOptionalString(value['discussionUrl'])
  );
}

function isShareResponse(value: unknown): value is ShareResponse {
  if (!isRecord(value)) return false;
  return typeof value['ok'] === 'boolean';
}

function extractErrorMessage(value: unknown, fallback: string): string {
  if (isRecord(value) && typeof value['error'] === 'string') {
    return value['error'];
  }
  return fallback;
}

async function fetchJson(
  url: string,
  init?: RequestInit
): Promise<SafeFetchResult> {
  const res = await fetch(url, init);
  const rawText = await res.text();
  if (!rawText) {
    return { ok: res.ok, status: res.status, json: null };
  }
  try {
    return { ok: res.ok, status: res.status, json: JSON.parse(rawText) };
  } catch {
    return {
      ok: res.ok,
      status: res.status,
      json: { error: `Server returned HTTP ${res.status}` },
    };
  }
}

function nextCellMark(current: number, hasAbsorbers: boolean): number {
  if (current === UNKNOWN) return EMPTY;
  if (current === EMPTY) return SLASH;
  if (current === SLASH) return BACK;
  if (current === BACK) return hasAbsorbers ? ABSORBER : UNKNOWN;
  return UNKNOWN;
}

function marksToDraftString(marks: readonly number[]): string {
  let out = '';
  for (let i = 0; i < CELL_COUNT; i++) {
    const val = marks[i] ?? UNKNOWN;
    if (val === EMPTY) out += '.';
    else if (val === SLASH) out += '/';
    else if (val === BACK) out += '\\';
    else if (val === ABSORBER) out += 'A';
    else out += '?';
  }
  return out;
}

function draftStringToMarks(draft: string): number[] | null {
  if (draft.length !== CELL_COUNT) return null;
  const out = new Array<number>(CELL_COUNT).fill(UNKNOWN);
  for (let i = 0; i < CELL_COUNT; i++) {
    const ch = draft.charAt(i);
    if (ch === '.') out[i] = EMPTY;
    else if (ch === '/') out[i] = SLASH;
    else if (ch === '\\') out[i] = BACK;
    else if (ch === 'A') out[i] = ABSORBER;
    else if (ch === '?') out[i] = UNKNOWN;
    else return null;
  }
  return out;
}

function countMarkBreakdown(marks: readonly number[]): {
  mirrors: number;
  absorbers: number;
  total: number;
} {
  let mirrors = 0;
  let absorbers = 0;
  for (let i = 0; i < marks.length; i++) {
    const cell = marks[i];
    if (cell === SLASH || cell === BACK) {
      mirrors += 1;
    } else if (cell === ABSORBER) {
      absorbers += 1;
    }
  }
  return { mirrors, absorbers, total: mirrors + absorbers };
}

function getPortSide(port: number): PortSide {
  if (port < 5) return 'top';
  if (port < 10) return 'right';
  if (port < 15) return 'bottom';
  return 'left';
}

function getVaultRippleOrigin(port: number): { left: string; top: string } {
  if (port < 5) {
    return { left: `${((port + 0.5) / 5) * 100}%`, top: '8%' };
  }
  if (port < 10) {
    return { left: '92%', top: `${((port - 5 + 0.5) / 5) * 100}%` };
  }
  if (port < 15) {
    return { left: `${((14 - port + 0.5) / 5) * 100}%`, top: '92%' };
  }
  return { left: '8%', top: `${((19 - port + 0.5) / 5) * 100}%` };
}

const DIFFICULTY_TIERS: ReadonlyArray<{
  id: DifficultyTier;
  label: string;
  activeClass: string;
}> = [
  {
    id: 'easy',
    label: 'Easy',
    activeClass: 'bg-emerald-500 text-white shadow-xs',
  },
  {
    id: 'med',
    label: 'Med',
    activeClass: 'bg-amber-500 text-white shadow-xs',
  },
  {
    id: 'hard',
    label: 'Hard',
    activeClass: 'bg-rose-500 text-white shadow-xs',
  },
];

function formatUtcMidnightCountdown(nowMsValue: number): string {
  const msInDay = 86_400_000;
  const msIntoDay = ((nowMsValue % msInDay) + msInDay) % msInDay;
  const remainingSec = Math.max(0, Math.ceil((msInDay - msIntoDay) / 1000));
  const clamped = remainingSec >= 86_400 ? 0 : remainingSec;
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return [
    String(hours).padStart(2, '0'),
    String(minutes).padStart(2, '0'),
    String(seconds).padStart(2, '0'),
  ].join(':');
}

function getUtcMidnightCountdown(): string {
  return formatUtcMidnightCountdown(Date.now());
}

function UtcMidnightCountdown() {
  const [countdown, setCountdown] = useState<string>(getUtcMidnightCountdown);

  useEffect(() => {
    const id = window.setInterval(() => {
      setCountdown(getUtcMidnightCountdown());
    }, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, []);

  return (
    <span className="font-mono text-[11px] font-semibold text-slate-500 tabular-nums">
      Next box in {countdown}
    </span>
  );
}

function marksToConcreteBoard(marks: readonly number[]): Uint8Array {
  const arr = new Uint8Array(CELL_COUNT);
  for (let i = 0; i < CELL_COUNT; i++) {
    const val = marks[i] ?? UNKNOWN;
    arr[i] = val === UNKNOWN ? EMPTY : val;
  }
  return arr;
}

function marksToGuessString(marks: readonly number[]): string {
  return boardToString(marksToConcreteBoard(marks));
}

function nowMs(): number {
  return performance.now();
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(textarea);
      return copied;
    } catch {
      return false;
    }
  }
}

function formatRankLabel(
  percentile: number | undefined,
  totalSolvers: number | undefined
): string {
  if (totalSolvers === 1) return 'First!';
  if (percentile !== undefined) return `Top ${percentile}%`;
  return '—';
}

function BackgroundAtmosphere() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 overflow-hidden z-0"
    >
      <div className="sonde-bg-float-a absolute -top-12 -left-12 w-52 h-52 rounded-full border-[16px] border-[#93B4F5]/15 blur-[2px]" />
      <div className="sonde-bg-float-b absolute top-16 -right-10 w-36 h-36 rounded-3xl bg-[#93B4F5]/14 rotate-12 blur-[2px]" />
      <div className="sonde-bg-float-c absolute top-1/2 -left-14 w-32 h-32 rounded-3xl border-[12px] border-[#93B4F5]/12 -rotate-12 blur-[2px]" />
      <div className="sonde-bg-float-a absolute bottom-20 -right-12 w-48 h-48 rounded-full border-[14px] border-[#93B4F5]/14 blur-[3px]" />
      <div className="sonde-bg-float-b absolute -bottom-14 left-12 w-40 h-40 rounded-full bg-[#93B4F5]/11 blur-[3px]" />
    </div>
  );
}

function SignalIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className={className ?? 'w-3.5 h-3.5 text-sky-600'}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r="2.2" fill="currentColor" stroke="none" />
      <path d="M6.3 6.3a5.2 5.2 0 0 0 0 7.4" />
      <path d="M13.7 6.3a5.2 5.2 0 0 1 0 7.4" />
      <path d="M3.7 3.7a8.9 8.9 0 0 0 0 12.6" />
      <path d="M16.3 3.7a8.9 8.9 0 0 1 0 12.6" />
    </svg>
  );
}

function FlameIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className={className ?? 'w-3.5 h-3.5'}
      aria-hidden="true"
    >
      <path
        d="M10.4 2.2c.2 2.4-1.5 3.6-1.9 5.1-.3 1.1.4 2 1.2 2.1.6-1 1.6-1.8 2.2-3.1 1.9 1.6 3.3 4 3.1 6.7-.2 2.9-2.4 4.8-5.1 4.8-2.9 0-5.1-2.1-5.1-5.2 0-3.3 2.5-6.2 5.6-10.4z"
        fill="#F97316"
      />
      <path
        d="M10.1 9.5c1.1 1 1.8 2.3 1.7 3.7-.1 1.5-1.1 2.6-2.4 2.6-1.4 0-2.4-1-2.4-2.5 0-1.6 1.3-2.9 3.1-3.8z"
        fill="#FDE047"
      />
    </svg>
  );
}

function ShieldTryIcon({ active }: { active: boolean }) {
  return (
    <svg
      viewBox="0 0 20 20"
      className="w-4 h-4 transition-transform"
      aria-hidden="true"
    >
      <path
        d="M10 2.2L16.5 4.7v4.9c0 4-2.7 6.8-6.5 8.2-3.8-1.4-6.5-4.2-6.5-8.2V4.7L10 2.2z"
        fill={active ? '#10B981' : '#E2E8F0'}
        stroke={active ? '#047857' : '#CBD5E1'}
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      {active && (
        <path
          d="M7.3 9.9l1.8 1.8 3.6-3.7"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

function MusicNoteIcon({ active }: { active: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={['w-3.5 h-3.5', active ? 'text-violet-600' : 'text-slate-400'].join(' ')}
      fill="none"
      stroke="currentColor"
      strokeWidth="2.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9 18V5l12-2v13" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="16" r="3" />
    </svg>
  );
}

function SpeakerIcon({ muted }: { muted: boolean }) {
  if (muted) {
    return (
      <svg
        viewBox="0 0 24 24"
        className="w-3.5 h-3.5 text-slate-400"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M11 5L6 9H2v6h4l5 4V5z" />
        <line x1="22" y1="9" x2="16" y2="15" />
        <line x1="16" y1="9" x2="22" y2="15" />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 24 24"
      className="w-3.5 h-3.5 text-sky-600"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M11 5L6 9H2v6h4l5 4V5z" />
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
    </svg>
  );
}

function PortChevronIcon({
  side,
  highlighted,
}: {
  side: PortSide;
  highlighted: boolean;
}) {
  const path =
    side === 'top'
      ? 'M6 8.5l4 4 4-4'
      : side === 'right'
        ? 'M11.5 6l-4 4 4 4'
        : side === 'bottom'
          ? 'M6 11.5l4-4 4 4'
          : 'M8.5 6l4 4-4 4';

  return (
    <svg
      viewBox="0 0 20 20"
      className={[
        'w-4 h-4 transition-colors',
        highlighted ? 'text-sky-600' : 'text-slate-400 group-hover:text-sky-600',
      ].join(' ')}
      fill="none"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

function MirrorSvg({
  direction,
  uid,
  className,
}: {
  direction: 'slash' | 'back';
  uid: string;
  className?: string;
}) {
  const gradId = `sonde-m-${uid}`;
  const isSlash = direction === 'slash';
  return (
    <svg
      viewBox="0 0 36 36"
      className={className ?? 'w-6 h-6'}
      aria-hidden="true"
    >
      <defs>
        <linearGradient
          id={gradId}
          x1="7"
          y1={isSlash ? '29' : '7'}
          x2="29"
          y2={isSlash ? '7' : '29'}
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#0284C7" />
          <stop offset="55%" stopColor="#0EA5E9" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
      </defs>
      <line
        x1="8.5"
        y1={isSlash ? '29.5' : '9.5'}
        x2="28.5"
        y2={isSlash ? '9.5' : '29.5'}
        stroke="#0369A1"
        strokeOpacity="0.28"
        strokeWidth="6.5"
        strokeLinecap="round"
      />
      <line
        x1="8"
        y1={isSlash ? '28' : '8'}
        x2="28"
        y2={isSlash ? '8' : '28'}
        stroke={`url(#${gradId})`}
        strokeWidth="6.2"
        strokeLinecap="round"
      />
      <line
        x1={isSlash ? '10.2' : '11.2'}
        y1={isSlash ? '24.2' : '9.2'}
        x2={isSlash ? '24.2' : '26.2'}
        y2={isSlash ? '10.2' : '24.2'}
        stroke="#FFFFFF"
        strokeOpacity="0.88"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function AbsorberSvg({
  uid,
  className,
}: {
  uid: string;
  className?: string;
}) {
  const gradId = `sonde-a-${uid}`;
  return (
    <svg
      viewBox="0 0 36 36"
      className={className ?? 'w-6 h-6'}
      aria-hidden="true"
    >
      <defs>
        <radialGradient id={gradId} cx="42%" cy="38%" r="65%">
          <stop offset="0%" stopColor="#FB923C" />
          <stop offset="55%" stopColor="#F97316" />
          <stop offset="100%" stopColor="#DC2626" />
        </radialGradient>
      </defs>
      <circle
        cx="18"
        cy="18"
        r="11.2"
        fill="#FFF7ED"
        stroke="#334155"
        strokeWidth="2.6"
      />
      <circle
        cx="18"
        cy="18"
        r="8.2"
        fill="none"
        stroke="#475569"
        strokeOpacity="0.35"
        strokeWidth="1.2"
      />
      <circle cx="18" cy="18" r="6.4" fill={`url(#${gradId})`} />
      <circle cx="15.8" cy="15.6" r="1.8" fill="#FFFFFF" fillOpacity="0.85" />
    </svg>
  );
}

function EmptySocketToolIcon() {
  return (
    <svg viewBox="0 0 24 24" className="w-4 h-4" aria-hidden="true">
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="5"
        fill="#2B5288"
        stroke="#1E3B68"
        strokeWidth="1.8"
      />
      <circle cx="12" cy="12" r="3" fill="#BAE6FD" fillOpacity="0.8" />
    </svg>
  );
}

function CellGlyph({
  cell,
  revealed,
  cellIdx,
}: {
  cell: number;
  revealed: boolean;
  cellIdx: number;
}) {
  if (cell === SLASH) {
    return (
      <MirrorSvg
        direction="slash"
        uid={`cell-s-${cellIdx}`}
        className="w-6 h-6 sm:w-7 sm:h-7"
      />
    );
  }
  if (cell === BACK) {
    return (
      <MirrorSvg
        direction="back"
        uid={`cell-b-${cellIdx}`}
        className="w-6 h-6 sm:w-7 sm:h-7"
      />
    );
  }
  if (cell === ABSORBER) {
    return (
      <AbsorberSvg
        uid={`cell-a-${cellIdx}`}
        className="w-6 h-6 sm:w-7 sm:h-7"
      />
    );
  }
  if (cell === EMPTY && !revealed) {
    return (
      <span
        className="w-2.5 h-2.5 rounded-full bg-sky-200/40 block"
        aria-label="Confirmed empty"
      />
    );
  }
  return null;
}

function QuotaCornerBadge({
  remaining,
  tone,
}: {
  remaining: number;
  tone: 'mirror' | 'absorber';
}) {
  const colorClass =
    remaining === 0
      ? 'bg-emerald-500 text-white border-white'
      : remaining < 0
        ? 'bg-rose-500 text-white border-white'
        : tone === 'absorber'
          ? 'bg-orange-500 text-white border-white'
          : 'bg-[#1E3A66] text-white border-white';

  return (
    <span
      className={[
        'pointer-events-none absolute -top-2 -right-1.5 z-10 min-w-[20px] h-[20px] px-1 rounded-full border-2 flex items-center justify-center text-[10px] font-extrabold font-mono leading-none tabular-nums shadow-xs',
        colorClass,
      ].join(' ')}
    >
      {remaining}
    </span>
  );
}

// Interactive 15-Second 3x3 Mini Warm-Up Sandbox (purely client-side, 1 hidden '\' mirror at center)
function WarmUpSandbox({ onStartRealGame }: { onStartRealGame: () => void }) {
  const [firedTop, setFiredTop] = useState(false);
  const [firedLeftTop, setFiredLeftTop] = useState(false);
  const [centerMark, setCenterMark] = useState<number>(UNKNOWN);

  const solved = centerMark === BACK;

  const handleFireTop = () => {
    if (firedTop) {
      playMarkTap();
      return;
    }
    playProbeFire();
    setFiredTop(true);
    window.setTimeout(() => {
      playProbeExit(3);
    }, 140);
  };

  const handleFireLeftTop = () => {
    if (firedLeftTop) {
      playMarkTap();
      return;
    }
    playProbeFire();
    setFiredLeftTop(true);
    window.setTimeout(() => {
      playProbeExit(3);
    }, 140);
  };

  const handleTapCenter = () => {
    if (solved) return;
    const next = centerMark === UNKNOWN ? BACK : centerMark === BACK ? SLASH : BACK;
    setCenterMark(next);
    if (next === BACK) {
      playWin();
    } else {
      playCellMarkSound(next);
    }
  };

  const stepPrompt = !firedTop
    ? 'Step 1: Tap the pulsing white top port to fire a probe!'
    : !solved
      ? 'Step 2: Beam turned 90° right in 3 hops (A·3)! Tap the pulsing center cell to place a \\ mirror.'
      : 'Solved! You deduced the hidden mirror in 1 ping. Ready for the 5×5 daily vault?';

  return (
    <div className="flex flex-col items-center gap-3">
      <div
        className={[
          'w-full rounded-2xl border px-3 py-2 text-xs font-bold text-center leading-snug',
          solved
            ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
            : 'bg-sky-50 border-sky-200 text-[#1E3A66]',
        ].join(' ')}
      >
        {stepPrompt}
      </div>

      {/* Mini 5x5 grid = 12 edge ports around a 3x3 recessed vault */}
      <div className="grid grid-cols-5 gap-1.5 w-[236px]">
        <div aria-hidden="true" />
        {/* Top ports 0, 1, 2 */}
        <div className="aspect-square rounded-xl bg-slate-100 border-2 border-slate-200 flex items-center justify-center text-slate-300 text-xs">
          ↓
        </div>
        <button
          type="button"
          onClick={handleFireTop}
          aria-label="Warm-up top center port"
          className={[
            'aspect-square rounded-xl border-2 border-b-4 flex flex-col items-center justify-center transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer',
            firedTop
              ? 'bg-[#F59E0B] border-[#B45309] text-white sonde-port-pop'
              : 'bg-sky-50 hover:bg-sky-100 border-sky-400 border-b-sky-600 text-sky-600 sonde-port-hint',
          ].join(' ')}
        >
          {firedTop ? (
            <>
              <span className="text-xs font-black leading-none">A</span>
              <span className="mt-0.5 px-1 rounded-full bg-slate-950/35 text-[9px] font-mono font-bold leading-none">
                3
              </span>
            </>
          ) : (
            <PortChevronIcon side="top" highlighted={true} />
          )}
        </button>
        <div className="aspect-square rounded-xl bg-slate-100 border-2 border-slate-200 flex items-center justify-center text-slate-300 text-xs">
          ↓
        </div>
        <div aria-hidden="true" />

        {/* Left ports row 0, 1, 2 */}
        <button
          type="button"
          onClick={handleFireLeftTop}
          aria-label="Warm-up left top port"
          style={{ gridColumn: 1, gridRow: 2 }}
          className={[
            'aspect-square rounded-xl border-2 border-b-4 flex flex-col items-center justify-center transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer',
            firedLeftTop
              ? 'bg-[#0EA5E9] border-[#0369A1] text-white sonde-port-pop'
              : 'bg-white hover:bg-sky-50 border-slate-200 border-b-slate-300 text-slate-400',
          ].join(' ')}
        >
          {firedLeftTop ? (
            <>
              <span className="text-xs font-black leading-none">B</span>
              <span className="mt-0.5 px-1 rounded-full bg-slate-950/35 text-[9px] font-mono font-bold leading-none">
                3
              </span>
            </>
          ) : (
            <PortChevronIcon side="left" highlighted={false} />
          )}
        </button>
        <div
          style={{ gridColumn: 1, gridRow: 3 }}
          className="aspect-square rounded-xl bg-slate-100 border-2 border-slate-200 flex items-center justify-center text-slate-300 text-xs"
        >
          →
        </div>
        <div
          style={{ gridColumn: 1, gridRow: 4 }}
          className="aspect-square rounded-xl bg-slate-100 border-2 border-slate-200 flex items-center justify-center text-slate-300 text-xs"
        >
          →
        </div>

        {/* 3x3 Recessed Mini Vault */}
        <div
          style={{ gridColumn: '2 / span 3', gridRow: '2 / span 3' }}
          className="relative overflow-hidden bg-[#2B5288] p-1.5 rounded-2xl border-2 border-[#1E3B68] border-b-4 shadow-md"
        >
          <div className="relative grid grid-cols-3 grid-rows-3 gap-1 h-full w-full">
            {Array.from({ length: 9 }, (_, i) => {
              const isCenter = i === 4;
              return (
                <button
                  key={`wu-${i}`}
                  type="button"
                  disabled={!isCenter}
                  onClick={handleTapCenter}
                  aria-label={isCenter ? 'Center warm-up cell' : `Warm-up cell ${i + 1}`}
                  className={[
                    'aspect-square rounded-lg flex items-center justify-center transition-transform',
                    isCenter && solved
                      ? 'bg-white border border-slate-200 border-b-[3px] border-b-slate-300 ring-2 ring-emerald-400'
                      : isCenter && firedTop
                        ? 'bg-[#274B80] border-2 border-amber-300 sonde-port-hint cursor-pointer'
                        : 'bg-[#1F3E6B] border border-[#3B66A3]/40',
                  ].join(' ')}
                >
                  {isCenter && solved && (
                    <MirrorSvg direction="back" uid="wu-back" className="w-6 h-6" />
                  )}
                </button>
              );
            })}

            {/* Live ray overlay once solved (or dashed hint for straight B ray) */}
            {(solved || firedLeftTop) && (
              <svg
                viewBox="0 0 300 300"
                className="pointer-events-none absolute inset-0 w-full h-full z-10"
              >
                {firedLeftTop && (
                  <line
                    x1="0"
                    y1="50"
                    x2="300"
                    y2="50"
                    stroke="#38BDF8"
                    strokeWidth="6"
                    strokeLinecap="round"
                    strokeOpacity="0.85"
                    className="sonde-draft-ray"
                  />
                )}
                {solved && (
                  <g>
                    <polyline
                      points="150,0 150,150 300,150"
                      fill="none"
                      stroke="#0F172A"
                      strokeOpacity="0.45"
                      strokeWidth="12"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    <polyline
                      points="150,0 150,150 300,150"
                      fill="none"
                      stroke="#FBBF24"
                      strokeWidth="7"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </g>
                )}
              </svg>
            )}
          </div>
        </div>

        {/* Right ports row 0, 1, 2 */}
        <div
          style={{ gridColumn: 5, gridRow: 2 }}
          className={[
            'aspect-square rounded-xl border-2 flex flex-col items-center justify-center text-xs',
            firedLeftTop
              ? 'bg-[#0EA5E9] border-[#0369A1] border-b-4 text-white sonde-port-pop'
              : 'bg-slate-100 border-slate-200 text-slate-300',
          ].join(' ')}
        >
          {firedLeftTop ? (
            <>
              <span className="text-xs font-black leading-none">B</span>
              <span className="mt-0.5 px-1 rounded-full bg-slate-950/35 text-[9px] font-mono font-bold leading-none">
                3
              </span>
            </>
          ) : (
            '←'
          )}
        </div>
        <div
          style={{ gridColumn: 5, gridRow: 3 }}
          className={[
            'aspect-square rounded-xl border-2 flex flex-col items-center justify-center text-xs',
            firedTop
              ? 'bg-[#F59E0B] border-[#B45309] border-b-4 text-white sonde-port-pop'
              : 'bg-slate-100 border-slate-200 text-slate-300',
          ].join(' ')}
        >
          {firedTop ? (
            <>
              <span className="text-xs font-black leading-none">A</span>
              <span className="mt-0.5 px-1 rounded-full bg-slate-950/35 text-[9px] font-mono font-bold leading-none">
                3
              </span>
            </>
          ) : (
            '←'
          )}
        </div>
        <div
          style={{ gridColumn: 5, gridRow: 4 }}
          className="aspect-square rounded-xl bg-slate-100 border-2 border-slate-200 flex items-center justify-center text-slate-300 text-xs"
        >
          ←
        </div>

        {/* Bottom row */}
        <div aria-hidden="true" />
        <div className="aspect-square rounded-xl bg-slate-100 border-2 border-slate-200 flex items-center justify-center text-slate-300 text-xs">
          ↑
        </div>
        <div className="aspect-square rounded-xl bg-slate-100 border-2 border-slate-200 flex items-center justify-center text-slate-300 text-xs">
          ↑
        </div>
        <div className="aspect-square rounded-xl bg-slate-100 border-2 border-slate-200 flex items-center justify-center text-slate-300 text-xs">
          ↑
        </div>
        <div aria-hidden="true" />
      </div>

      <p className="text-[11px] text-slate-500 text-center leading-snug">
        Tip: You can also fire the white Left-1 port to see a straight-through
        ray (<span className="font-mono font-bold text-sky-700">B·3</span> = all
        3 cells empty!).
      </p>

      <button
        type="button"
        onClick={onStartRealGame}
        className={[
          'w-full min-h-[44px] rounded-2xl border-2 border-b-4 active:translate-y-[2px] active:border-b-2 text-white font-bold text-sm tracking-wide shadow-sm transition-transform cursor-pointer',
          solved
            ? 'bg-emerald-500 hover:bg-emerald-400 border-emerald-600 border-b-emerald-700'
            : 'bg-sky-500 hover:bg-sky-400 border-sky-600 border-b-sky-700',
        ].join(' ')}
      >
        {solved ? "Start Today's 5×5 Box →" : 'Back to Today’s Box'}
      </button>
    </div>
  );
}

function VisualGuideModal({
  initialTab,
  onClose,
}: {
  initialTab: GuideTab;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<GuideTab>(initialTab);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-xs overflow-y-auto flex items-center justify-center p-3"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="sonde-guide-title"
    >
      <div
        className="my-auto max-h-[calc(100dvh-24px)] overflow-y-auto w-full max-w-[376px] rounded-3xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xl flex flex-col gap-3 text-left text-[#0F172A]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <h2
            id="sonde-guide-title"
            className="text-base font-black tracking-tight text-[#1E3A66]"
          >
            How to Play SONDE
          </h2>
          <div className="inline-flex rounded-xl border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-bold">
            <button
              type="button"
              onClick={() => {
                playMarkTap();
                setTab('guide');
              }}
              className={[
                'px-2.5 py-1 rounded-lg cursor-pointer transition-colors',
                tab === 'guide'
                  ? 'bg-white text-[#1E3A66] shadow-xs'
                  : 'text-slate-500 hover:text-slate-800',
              ].join(' ')}
            >
              Rules
            </button>
            <button
              type="button"
              onClick={() => {
                playMarkTap();
                setTab('warmup');
              }}
              className={[
                'px-2.5 py-1 rounded-lg cursor-pointer transition-colors',
                tab === 'warmup'
                  ? 'bg-white text-[#1E3A66] shadow-xs'
                  : 'text-slate-500 hover:text-slate-800',
              ].join(' ')}
            >
              3×3 Warm-Up
            </button>
          </div>
        </div>

        {tab === 'warmup' ? (
          <WarmUpSandbox onStartRealGame={onClose} />
        ) : (
          <>
            <div className="flex flex-col gap-2 text-xs text-slate-600 leading-snug">
              {/* Example 1: Mirrors & hops */}
              <div className="flex items-center gap-3 rounded-2xl border border-slate-200/90 bg-slate-50 p-2.5">
                <svg
                  viewBox="0 0 60 60"
                  className="w-13 h-13 shrink-0"
                  aria-hidden="true"
                >
                  <rect x="8" y="10" width="40" height="40" rx="9" fill="#1E3B68" />
                  <rect x="8" y="8" width="40" height="39" rx="9" fill="#2B5288" />
                  <rect x="15" y="15" width="26" height="26" rx="5" fill="#FFFFFF" />
                  <polyline
                    points="28,2 28,28 56,28"
                    fill="none"
                    stroke="#F59E0B"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <line
                    x1="21"
                    y1="21"
                    x2="35"
                    y2="35"
                    stroke="#0EA5E9"
                    strokeWidth="4.2"
                    strokeLinecap="round"
                  />
                  <rect x="37" y="2" width="21" height="16" rx="5" fill="#B45309" />
                  <rect x="37" y="0.5" width="21" height="15" rx="5" fill="#F59E0B" />
                  <text
                    x="47.5"
                    y="11"
                    textAnchor="middle"
                    fill="#FFFFFF"
                    fontSize="8.5"
                    fontWeight="900"
                    fontFamily="ui-monospace, monospace"
                  >
                    A7
                  </text>
                </svg>
                <div>
                  <div className="font-extrabold text-[#0F172A]">
                    / &amp; \ Mirrors · 90° Bounce
                  </div>
                  <p className="text-[11px] text-slate-600 mt-0.5">
                    Tap white edge ports to fire beams. Matching colored badges
                    (<span className="font-mono font-bold text-amber-700">A·7</span>)
                    pair entry &amp; exit; the number is cells hopped.
                  </p>
                </div>
              </div>

              {/* Example 2: Absorber */}
              <div className="flex items-center gap-3 rounded-2xl border border-slate-200/90 bg-slate-50 p-2.5">
                <svg
                  viewBox="0 0 60 60"
                  className="w-13 h-13 shrink-0"
                  aria-hidden="true"
                >
                  <rect x="12" y="10" width="40" height="40" rx="9" fill="#1E3B68" />
                  <rect x="12" y="8" width="40" height="39" rx="9" fill="#2B5288" />
                  <rect x="19" y="15" width="26" height="26" rx="5" fill="#FFFFFF" />
                  <line
                    x1="3"
                    y1="28"
                    x2="29"
                    y2="28"
                    stroke="#F97316"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                  />
                  <circle
                    cx="32"
                    cy="28"
                    r="8.5"
                    fill="#FFF7ED"
                    stroke="#334155"
                    strokeWidth="2.2"
                  />
                  <circle cx="32" cy="28" r="5" fill="#F97316" />
                  <rect x="1" y="2" width="21" height="16" rx="5" fill="#0F172A" />
                  <rect x="1" y="0.5" width="21" height="15" rx="5" fill="#334155" />
                  <text
                    x="11.5"
                    y="11"
                    textAnchor="middle"
                    fill="#FB7185"
                    fontSize="9"
                    fontWeight="900"
                    fontFamily="ui-monospace, monospace"
                  >
                    ×3
                  </text>
                </svg>
                <div>
                  <div className="font-extrabold text-[#0F172A]">
                    Absorber Core · Stops Beam (×)
                  </div>
                  <p className="text-[11px] text-slate-600 mt-0.5">
                    Absorbers trap beams inside the vault. The entry port turns
                    dark slate with coral{' '}
                    <span className="font-mono font-bold text-rose-600">×</span> +
                    hops.
                  </p>
                </div>
              </div>

              {/* Example 3: Draft Ray Preview & Free Check Marks */}
              <div className="flex items-center gap-3 rounded-2xl border border-emerald-200/90 bg-emerald-50/75 p-2.5">
                <svg
                  viewBox="0 0 56 56"
                  className="w-12 h-12 shrink-0"
                  aria-hidden="true"
                >
                  <rect x="6" y="8" width="44" height="44" rx="12" fill="#047857" />
                  <rect x="6" y="5" width="44" height="43" rx="12" fill="#10B981" />
                  <polyline
                    points="17,27 24.5,34.5 39,19"
                    fill="none"
                    stroke="#FFFFFF"
                    strokeWidth="4.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <div>
                  <div className="font-extrabold text-emerald-900">
                    Tap Fired Port to Preview · Free Check
                  </div>
                  <p className="text-[11px] text-emerald-900/80 mt-0.5">
                    Tap any colored port to preview where a beam goes through{' '}
                    <span className="font-bold">your marks</span>, and tap{' '}
                    <span className="font-bold">Check</span> anytime (0 penalty)
                    before using your 3 Submit tries.
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  playMarkTap();
                  setTab('warmup');
                }}
                className="min-h-[44px] rounded-2xl bg-slate-100 hover:bg-slate-200 border-2 border-slate-200 border-b-4 border-b-slate-300 active:translate-y-[2px] active:border-b-2 text-[#1E3A66] font-bold text-xs tracking-wide transition-transform cursor-pointer"
              >
                Try 3×3 Warm-Up
              </button>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] rounded-2xl bg-sky-500 hover:bg-sky-400 border-2 border-sky-600 border-b-4 border-b-sky-700 active:translate-y-[2px] active:border-b-2 text-white font-bold text-xs sm:text-sm tracking-wide shadow-sm transition-transform cursor-pointer"
              >
                Let&apos;s Probe!
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function getHeatBucketClass(norm: number): string {
  if (norm >= 0.78) return 'bg-blue-800 text-white border-blue-900';
  if (norm >= 0.55) return 'bg-sky-600 text-white border-sky-700';
  if (norm >= 0.35) return 'bg-sky-200 text-sky-950 border-sky-300';
  if (norm >= 0.15) return 'bg-sky-100 text-sky-950 border-sky-200';
  return 'bg-slate-100 text-slate-700 border-slate-200';
}

function CommunityHeatmapPanel({
  heatmap,
  layer,
  onChangeLayer,
  playerProbedPorts,
}: {
  heatmap: HeatmapData;
  layer: HeatmapLayer;
  onChangeLayer: (next: HeatmapLayer) => void;
  playerProbedPorts: ReadonlySet<number>;
}) {
  const values = layer === 'usage' ? heatmap.usagePct : heatmap.openingPct;
  const maxVal = Math.max(1, ...values);

  const renderHeatCell = (port: number) => {
    const val = values[port] ?? 0;
    const norm = Math.max(0, Math.min(1, val / maxVal));
    const isBlindspot = heatmap.blindspot?.port === port;
    const isTrap = heatmap.trapOpener?.port === port;
    const wasProbed = playerProbedPorts.has(port);

    return (
      <div
        key={`hm-${port}`}
        title={`${formatPortLabel(port)}: ${val.toFixed(1)}% (${layer}) · info ${(heatmap.infoScores[port] ?? 0).toFixed(2)} bits`}
        className={[
          'relative aspect-square rounded-lg border-2 flex flex-col items-center justify-center font-mono text-[9px] leading-none tabular-nums',
          getHeatBucketClass(norm),
          isBlindspot
            ? 'ring-2 ring-emerald-500 ring-offset-1 ring-offset-white'
            : isTrap
              ? 'ring-2 ring-rose-500 ring-offset-1 ring-offset-white'
              : wasProbed
                ? 'border-[#1E3A66]'
                : '',
        ].join(' ')}
      >
        <span className="font-extrabold">{Math.round(val)}%</span>
        {isBlindspot && (
          <span
            className="text-[9px] font-black leading-none mt-0.5 px-1 rounded-full bg-emerald-600 text-white"
            aria-label="Blindspot port"
          >
            ★
          </span>
        )}
        {isTrap && !isBlindspot && (
          <span
            className="text-[9px] font-black leading-none mt-0.5 px-1 rounded-full bg-rose-600 text-white"
            aria-label="Trap opener port"
          >
            ⚠
          </span>
        )}
      </div>
    );
  };

  return (
    <section className="rounded-3xl border border-slate-200 bg-white p-4 shadow-xl flex flex-col gap-3 text-[#0F172A]">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex flex-col items-start gap-0.5">
          <span className="text-xs font-black uppercase tracking-wider text-[#1E3A66]">
            Community Probe Heatmap
          </span>
          <span className="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
            {heatmap.sourceLabel}
          </span>
        </div>

        <div className="inline-flex rounded-xl border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-bold">
          <button
            type="button"
            onClick={() => onChangeLayer('usage')}
            className={[
              'min-h-[36px] px-3 rounded-lg cursor-pointer transition-colors',
              layer === 'usage'
                ? 'bg-white text-[#1E3A66] shadow-xs'
                : 'text-slate-500 hover:text-slate-800',
            ].join(' ')}
          >
            Usage
          </button>
          <button
            type="button"
            onClick={() => onChangeLayer('opening')}
            className={[
              'min-h-[36px] px-3 rounded-lg cursor-pointer transition-colors',
              layer === 'opening'
                ? 'bg-white text-[#1E3A66] shadow-xs'
                : 'text-slate-500 hover:text-slate-800',
            ].join(' ')}
          >
            Openers
          </button>
        </div>
      </div>

      {/* Compact 7x7 community perimeter heatmap ring */}
      <div className="grid grid-cols-7 gap-1 w-full max-w-[272px] mx-auto">
        <div aria-hidden="true" />
        {[0, 1, 2, 3, 4].map((p) => renderHeatCell(p))}
        <div aria-hidden="true" />

        {[0, 1, 2, 3, 4].map((r) => (
          <div key={`hm-left-${r}`} style={{ gridColumn: 1, gridRow: r + 2 }}>
            {renderHeatCell(19 - r)}
          </div>
        ))}

        <div
          style={{ gridColumn: '2 / span 5', gridRow: '2 / span 5' }}
          className="rounded-2xl bg-[#2B5288] border-2 border-[#1E3B68] border-b-4 flex flex-col items-center justify-center p-2 text-center gap-1.5 shadow-inner"
        >
          <span className="text-[10px] font-bold text-sky-100 uppercase tracking-wide">
            {layer === 'usage' ? '% probed port' : '% first probe'}
          </span>
          <div className="flex flex-wrap items-center justify-center gap-1.5 text-[10px] font-bold">
            <span className="rounded-full bg-emerald-500/25 border border-emerald-300/60 px-2 py-0.5 text-emerald-100">
              ★ Blindspot
            </span>
            <span className="rounded-full bg-rose-500/25 border border-rose-300/60 px-2 py-0.5 text-rose-100">
              ⚠ Trap
            </span>
          </div>
        </div>

        {[0, 1, 2, 3, 4].map((r) => (
          <div key={`hm-right-${r}`} style={{ gridColumn: 7, gridRow: r + 2 }}>
            {renderHeatCell(5 + r)}
          </div>
        ))}

        <div aria-hidden="true" />
        {[14, 13, 12, 11, 10].map((p) => renderHeatCell(p))}
        <div aria-hidden="true" />
      </div>

      {/* Insight cards */}
      <div className="flex flex-col gap-2 text-xs leading-snug">
        {heatmap.blindspot && (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-950">
            <span className="inline-block rounded-full bg-emerald-600 text-white font-bold text-[10px] px-2 py-0.5 mr-1.5 align-middle">
              ★ Blindspot
            </span>
            <span className="align-middle">{heatmap.blindspot.note}</span>
          </div>
        )}
        {heatmap.trapOpener && (
          <div className="rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-rose-950">
            <span className="inline-block rounded-full bg-rose-600 text-white font-bold text-[10px] px-2 py-0.5 mr-1.5 align-middle">
              ⚠ Trap
            </span>
            <span className="align-middle">{heatmap.trapOpener.note}</span>
          </div>
        )}
      </div>
    </section>
  );
}

export const Game = () => {
  // Default to Easy so first-time players & judges smoothly progress Easy -> Med -> Hard
  const [activeTier, setActiveTier] = useState<DifficultyTier>('easy');
  const [tierLoading, setTierLoading] = useState(false);
  const [data, setData] = useState<InitResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [markState, setMarkState] = useState<MarkHistoryState>(() => ({
    marks: new Array<number>(CELL_COUNT).fill(UNKNOWN),
    history: [],
  }));
  const [conflictPorts, setConflictPorts] = useState<Set<number>>(
    () => new Set<number>()
  );
  const [conflictShakeTick, setConflictShakeTick] = useState(0);
  const [banner, setBanner] = useState<BannerMessage | null>(null);
  const [busy, setBusy] = useState(false);
  const [inFlightPort, setInFlightPort] = useState<number | null>(null);
  const [slowSignalText, setSlowSignalText] = useState(false);
  const [highlightSourcePort, setHighlightSourcePort] = useState<number | null>(
    null
  );
  const [hoveredSourcePort, setHoveredSourcePort] = useState<number | null>(
    null
  );
  const [previewPort, setPreviewPort] = useState<number | null>(null);
  const [justSettledSourcePort, setJustSettledSourcePort] = useState<
    number | null
  >(null);
  const [confirmReveal, setConfirmReveal] = useState(false);
  const [selectedRevealPort, setSelectedRevealPort] = useState<number | null>(
    null
  );
  const [revealTraceMode, setRevealTraceMode] =
    useState<RevealTraceMode>('selected');
  const [showFogSweep, setShowFogSweep] = useState(false);
  const [showWinConfetti, setShowWinConfetti] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideInitialTab, setGuideInitialTab] = useState<GuideTab>('guide');
  const [selectedTool, setSelectedTool] = useState<MarkTool>('cycle');
  const [muted, setMuted] = useState(false);
  const [musicOn, setMusicOn] = useState(false);
  const [heatmapLayer, setHeatmapLayer] = useState<HeatmapLayer>('usage');
  const [reloadTick, setReloadTick] = useState(0);

  const highlightTimerRef = useRef<number | null>(null);
  const fogTimerRef = useRef<number | null>(null);
  const settledTimerRef = useRef<number | null>(null);
  const confettiTimerRef = useRef<number | null>(null);
  const draftSaveTimerRef = useRef<number | null>(null);
  const lastSavedDraftRef = useRef<string | null>(null);
  const wasExactPlacementRef = useRef(false);
  const activeTimersRef = useRef<Set<number>>(new Set<number>());
  const mountedRef = useRef(true);
  const keyActionsRef = useRef<KeyboardActions | null>(null);

  const scheduleTimer = (fn: () => void, ms: number): number => {
    const id = window.setTimeout(() => {
      activeTimersRef.current.delete(id);
      if (mountedRef.current) {
        fn();
      }
    }, ms);
    activeTimersRef.current.add(id);
    return id;
  };

  const clearManagedTimer = (id: number): void => {
    window.clearTimeout(id);
    activeTimersRef.current.delete(id);
  };

  const triggerFogSweep = (): void => {
    if (isReducedMotion()) return;
    setShowFogSweep(true);
    if (fogTimerRef.current !== null) {
      clearManagedTimer(fogTimerRef.current);
    }
    fogTimerRef.current = scheduleTimer(() => {
      setShowFogSweep(false);
      fogTimerRef.current = null;
    }, 620);
  };

  const triggerWinConfetti = (): void => {
    if (isReducedMotion()) return;
    setShowWinConfetti(true);
    if (confettiTimerRef.current !== null) {
      clearManagedTimer(confettiTimerRef.current);
    }
    confettiTimerRef.current = scheduleTimer(() => {
      setShowWinConfetti(false);
      confettiTimerRef.current = null;
    }, 1650);
  };

  const triggerSettledPop = (sourcePort: number): void => {
    if (isReducedMotion()) return;
    setJustSettledSourcePort(sourcePort);
    if (settledTimerRef.current !== null) {
      clearManagedTimer(settledTimerRef.current);
    }
    settledTimerRef.current = scheduleTimer(() => {
      setJustSettledSourcePort(null);
      settledTimerRef.current = null;
    }, 460);
  };

  const waitManaged = (ms: number): Promise<void> => {
    return new Promise((resolve) => {
      const id = window.setTimeout(() => {
        activeTimersRef.current.delete(id);
        resolve();
      }, ms);
      activeTimersRef.current.add(id);
    });
  };

  useEffect(() => {
    mountedRef.current = true;
    const timers = activeTimersRef.current;
    return () => {
      mountedRef.current = false;
      stopAmbientMusic();
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (fogTimerRef.current !== null) {
        window.clearTimeout(fogTimerRef.current);
      }
      if (settledTimerRef.current !== null) {
        window.clearTimeout(settledTimerRef.current);
      }
      if (confettiTimerRef.current !== null) {
        window.clearTimeout(confettiTimerRef.current);
      }
      if (draftSaveTimerRef.current !== null) {
        window.clearTimeout(draftSaveTimerRef.current);
      }
      for (const id of timers) {
        window.clearTimeout(id);
      }
      timers.clear();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    const fetchInit = async () => {
      try {
        const res = await fetchJson(`/api/init?tier=${activeTier}`, {
          signal: controller.signal,
        });
        if (cancelled) return;
        if (!res.ok) {
          setLoadError(
            extractErrorMessage(res.json, "Failed to load today's box")
          );
          setTierLoading(false);
          return;
        }
        if (!isInitResponse(res.json)) {
          setLoadError('Unexpected response from server');
          setTierLoading(false);
          return;
        }
        setLoadError(null);
        setData(res.json);
        setTierLoading(false);
        setConflictPorts(new Set<number>());
        setPreviewPort(null);
        setBanner(null);
        setConfirmReveal(false);

        // Restore persisted draft pencil marks from Redis if available
        if (res.json.draftMarks) {
          const restored = draftStringToMarks(res.json.draftMarks);
          if (restored) {
            lastSavedDraftRef.current = res.json.draftMarks;
            setMarkState({ marks: restored, history: [] });
          }
        } else {
          const emptyMarks = new Array<number>(CELL_COUNT).fill(UNKNOWN);
          lastSavedDraftRef.current = marksToDraftString(emptyMarks);
          setMarkState({ marks: emptyMarks, history: [] });
        }

        if (res.json.status !== 'play') {
          setSelectedRevealPort(res.json.opening.port);
          if (!isReducedMotion()) {
            setShowFogSweep(true);
            if (fogTimerRef.current !== null) {
              window.clearTimeout(fogTimerRef.current);
              activeTimersRef.current.delete(fogTimerRef.current);
            }
            const id = window.setTimeout(() => {
              activeTimersRef.current.delete(id);
              fogTimerRef.current = null;
              if (mountedRef.current) {
                setShowFogSweep(false);
              }
            }, 620);
            activeTimersRef.current.add(id);
            fogTimerRef.current = id;
          }
        } else {
          setSelectedRevealPort(null);
        }
      } catch (err) {
        if (
          !cancelled &&
          !(err instanceof DOMException && err.name === 'AbortError')
        ) {
          setLoadError('Network error while loading puzzle');
          setTierLoading(false);
        }
      }
    };

    void fetchInit();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeTier, reloadTick]);

  const marks = markState.marks;
  const history = markState.history;

  // Debounced silent draft persistence in Redis so mobile collapse/reload never wipes pencil marks
  useEffect(() => {
    if (
      !data ||
      data.status !== 'play' ||
      !data.authenticated ||
      data.tier !== activeTier
    ) {
      return;
    }
    const serialized = marksToDraftString(marks);
    if (lastSavedDraftRef.current === null) {
      lastSavedDraftRef.current = serialized;
      return;
    }
    if (serialized === lastSavedDraftRef.current) return;

    if (draftSaveTimerRef.current !== null) {
      window.clearTimeout(draftSaveTimerRef.current);
    }
    const controller = new AbortController();
    const timerId = window.setTimeout(() => {
      draftSaveTimerRef.current = null;
      lastSavedDraftRef.current = serialized;
      void fetch('/api/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ marks: serialized, tier: activeTier }),
        signal: controller.signal,
      }).catch(() => {
        // Silent best-effort draft sync
      });
    }, 650);
    draftSaveTimerRef.current = timerId;

    return () => {
      window.clearTimeout(timerId);
      controller.abort();
    };
  }, [marks, data, activeTier]);

  const allProbes = useMemo<PublicProbe[]>(() => {
    if (!data) return [];
    return [data.opening, ...data.myProbes];
  }, [data]);

  const playerProbedPorts = useMemo<Set<number>>(() => {
    const set = new Set<number>();
    if (!data) return set;
    for (const pr of data.myProbes) {
      set.add(pr.port);
    }
    return set;
  }, [data]);

  // Separate color counter for non-absorbed exit pairs guarantees 100% unique colors (<= 10 pairs possible)
  const portBadges = useMemo<Map<number, ProbeBadge>>(() => {
    const map = new Map<number, ProbeBadge>();
    let exitColorIdx = 0;
    allProbes.forEach((probe, idx) => {
      const letter = PROBE_LETTERS.charAt(idx % PROBE_LETTERS.length);
      const style = probe.absorbed
        ? DEFAULT_PAIR_STYLE
        : (PAIR_PALETTE[exitColorIdx++ % PAIR_PALETTE.length] ??
          DEFAULT_PAIR_STYLE);
      const badge: ProbeBadge = {
        letter,
        bg: style.bg,
        border: style.border,
        ray: style.ray,
        hops: probe.hops,
        absorbed: probe.absorbed,
        isOpening: idx === 0,
        sourcePort: probe.port,
        exitPort: probe.exit,
      };
      map.set(probe.port, badge);
      if (!probe.absorbed && probe.exit !== null) {
        map.set(probe.exit, badge);
      }
    });
    return map;
  }, [allProbes]);

  const revealedBoard = useMemo<Uint8Array | null>(() => {
    if (!data || data.status === 'play' || !data.board) return null;
    try {
      return stringToBoard(data.board);
    } catch {
      return null;
    }
  }, [data]);

  const revealedTrace = useMemo(() => {
    if (!revealedBoard || selectedRevealPort === null) return null;
    return traceWithPath(revealedBoard, selectedRevealPort);
  }, [revealedBoard, selectedRevealPort]);

  const allRevealedTraces = useMemo(() => {
    if (!revealedBoard) return [];
    let exitColorIdx = 0;
    return allProbes.map((probe) => {
      const style = probe.absorbed
        ? DEFAULT_PAIR_STYLE
        : (PAIR_PALETTE[exitColorIdx++ % PAIR_PALETTE.length] ??
          DEFAULT_PAIR_STYLE);
      return {
        sourcePort: probe.port,
        color: probe.absorbed ? '#FB7185' : style.ray,
        trace: traceWithPath(revealedBoard, probe.port),
      };
    });
  }, [revealedBoard, allProbes]);

  // Client-only Draft Ray Preview: traces purely through the player's own pencil marks (0 server secrets)
  const draftPreview = useMemo(() => {
    if (!data || data.status !== 'play' || previewPort === null) return null;
    const badge = portBadges.get(previewPort);
    if (!badge) return null;
    const concreteMarks = marksToConcreteBoard(marks);
    const traceRes = traceWithPath(concreteMarks, previewPort);
    const expectedExit = badge.absorbed
      ? null
      : previewPort === badge.sourcePort
        ? badge.exitPort
        : badge.sourcePort;
    const matchesTarget =
      traceRes.absorbed === badge.absorbed &&
      traceRes.exit === expectedExit &&
      traceRes.hops === badge.hops;
    return {
      port: previewPort,
      badge,
      trace: traceRes,
      expectedExit,
      matchesTarget,
    };
  }, [data, previewPort, portBadges, marks]);

  const suggestedHintPort = useMemo<number | null>(() => {
    if (
      !data ||
      data.status !== 'play' ||
      data.pings > 0 ||
      !data.authenticated
    ) {
      return null;
    }
    for (const p of HINT_PORT_ORDER) {
      if (!portBadges.has(p)) {
        return p;
      }
    }
    return null;
  }, [data, portBadges]);

  const markBreakdown = useMemo(() => countMarkBreakdown(marks), [marks]);
  const mirrorCount = markBreakdown.mirrors;
  const absorberCount = markBreakdown.absorbers;
  const placedCount = markBreakdown.total;

  // Joyful subtle chime when user completes exact K placement for the first time
  const isExactNow =
    data !== null &&
    data.status === 'play' &&
    mirrorCount === data.k - data.a &&
    absorberCount === data.a;

  useEffect(() => {
    if (isExactNow && !wasExactPlacementRef.current) {
      playSubmitReady();
    }
    wasExactPlacementRef.current = isExactNow;
  }, [isExactNow]);

  const handleSwitchTier = (nextTier: DifficultyTier) => {
    if (nextTier === activeTier || busy) return;
    playMarkTap();
    setTierLoading(true);
    setActiveTier(nextTier);
  };

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    setAudioMuted(next);
  };

  const handleToggleMusic = () => {
    const next = !musicOn;
    if (next && muted) {
      setMuted(false);
      setAudioMuted(false);
    }
    setMusicOn(next);
    setMusicEnabled(next);
  };

  const openGuideModal = (tab: GuideTab) => {
    playMarkTap();
    setGuideInitialTab(tab);
    setGuideOpen(true);
  };

  const flashResolvedPair = (sourcePort: number) => {
    playMarkTap();
    setHighlightSourcePort(sourcePort);
    if (highlightTimerRef.current !== null) {
      clearManagedTimer(highlightTimerRef.current);
    }
    highlightTimerRef.current = scheduleTimer(() => {
      setHighlightSourcePort(null);
    }, 600);
  };

  const handlePortClick = async (port: number) => {
    if (!data) return;

    if (data.status !== 'play') {
      const badge = portBadges.get(port);
      if (badge) {
        playMarkTap();
        setSelectedRevealPort(badge.sourcePort);
        setRevealTraceMode('selected');
      }
      return;
    }

    if (!data.authenticated) return;

    // Local cache hit: already resolved port toggles live Draft Ray Preview through player's own marks
    const existingBadge = portBadges.get(port);
    if (existingBadge) {
      flashResolvedPair(existingBadge.sourcePort);
      setPreviewPort((prev) => {
        if (prev === null) return port;
        const prevBadge = portBadges.get(prev);
        if (prevBadge && prevBadge.sourcePort === existingBadge.sourcePort) {
          return null;
        }
        return port;
      });
      return;
    }

    if (busy || inFlightPort !== null) return;

    const startedAt = nowMs();
    playProbeFire();
    setBusy(true);
    setInFlightPort(port);
    setPreviewPort(null);
    setSlowSignalText(false);
    setBanner(null);
    setConflictPorts(new Set<number>());

    const slowTimerId = scheduleTimer(() => {
      setSlowSignalText(true);
    }, 1500);

    try {
      const res = await fetchJson('/api/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ port, tier: activeTier }),
      });
      if (!mountedRef.current) return;

      if (!res.ok) {
        playError();
        setBanner({
          tone: 'error',
          text: extractErrorMessage(res.json, 'Could not fire probe'),
        });
        return;
      }
      if (!isProbeResponse(res.json)) {
        playError();
        setBanner({ tone: 'error', text: 'Unexpected probe response' });
        return;
      }

      const targetToFMs = isReducedMotion()
        ? 0
        : Math.max(220, res.json.probe.hops * 60);
      const elapsedMs = nowMs() - startedAt;
      const remainingMs = Math.max(0, targetToFMs - elapsedMs);
      if (remainingMs > 0) {
        await waitManaged(remainingMs);
      }
      if (!mountedRef.current) return;

      if (res.json.probe.absorbed) {
        playAbsorbed();
      } else {
        playProbeExit(res.json.probe.hops);
      }

      if (!res.json.dup) {
        const probeResult = res.json.probe;
        const nextPings = res.json.pings;
        setData((prev) =>
          prev
            ? {
                ...prev,
                myProbes: [...prev.myProbes, probeResult],
                pings: nextPings,
              }
            : prev
        );
        triggerSettledPop(probeResult.port);
      }
    } catch {
      if (mountedRef.current) {
        playError();
        setBanner({ tone: 'error', text: 'Network error while probing port' });
      }
    } finally {
      clearManagedTimer(slowTimerId);
      if (mountedRef.current) {
        setSlowSignalText(false);
        setInFlightPort(null);
        setBusy(false);
      }
    }
  };

  const handleCellClick = (cellIdx: number) => {
    if (!data || data.status !== 'play' || busy || !data.authenticated) return;
    const hasAbsorbers = data.a > 0;
    const effectiveTool =
      selectedTool === ABSORBER && !hasAbsorbers ? 'cycle' : selectedTool;
    const currentCell = marks[cellIdx] ?? UNKNOWN;
    const nextValue =
      effectiveTool === 'cycle'
        ? nextCellMark(currentCell, hasAbsorbers)
        : currentCell === effectiveTool
          ? UNKNOWN
          : effectiveTool;

    playCellMarkSound(nextValue);
    setMarkState((prev) => {
      const nextMarks = [...prev.marks];
      nextMarks[cellIdx] = nextValue;
      return {
        marks: nextMarks,
        history: [...prev.history.slice(-39), [...prev.marks]],
      };
    });
    setConflictPorts(new Set<number>());
  };

  // Desktop right-click shortcut: quickly toggle Empty (·) without changing selected tool
  const handleCellRightClick = (
    event: ReactMouseEvent<HTMLButtonElement>,
    cellIdx: number
  ) => {
    event.preventDefault();
    if (!data || data.status !== 'play' || busy || !data.authenticated) return;
    const currentCell = marks[cellIdx] ?? UNKNOWN;
    const nextValue = currentCell === EMPTY ? UNKNOWN : EMPTY;
    playCellMarkSound(nextValue);
    setMarkState((prev) => {
      const nextMarks = [...prev.marks];
      nextMarks[cellIdx] = nextValue;
      return {
        marks: nextMarks,
        history: [...prev.history.slice(-39), [...prev.marks]],
      };
    });
    setConflictPorts(new Set<number>());
  };

  const handleUndo = () => {
    if (!data || data.status !== 'play' || busy || !data.authenticated) return;
    setMarkState((prev) => {
      const prevSnapshot = prev.history[prev.history.length - 1];
      if (!prevSnapshot) return prev;
      playUndo();
      return {
        marks: prevSnapshot,
        history: prev.history.slice(0, -1),
      };
    });
    setConflictPorts(new Set<number>());
  };

  const handleClear = () => {
    if (!data || data.status !== 'play' || busy || !data.authenticated) return;
    setMarkState((prev) => {
      if (!prev.marks.some((m) => m !== UNKNOWN)) return prev;
      playUndo();
      return {
        marks: new Array<number>(CELL_COUNT).fill(UNKNOWN),
        history: [...prev.history.slice(-39), [...prev.marks]],
      };
    });
    setConflictPorts(new Set<number>());
    setBanner(null);
  };

  const computeConflictSetForMarks = (
    currentMarks: readonly number[],
    currentPlacedCount: number,
    targetK: number
  ): { conflictSet: Set<number>; rawCount: number; totalChecked: number } => {
    const marksArr = new Uint8Array(CELL_COUNT);
    for (let i = 0; i < CELL_COUNT; i++) {
      marksArr[i] = currentMarks[i] ?? UNKNOWN;
    }
    const result = checkMarksAgainstProbes(
      marksArr,
      allProbes,
      currentPlacedCount,
      targetK
    );
    const conflictSet = new Set<number>();
    for (const p of result.conflictPorts) {
      conflictSet.add(p);
      const match = allProbes.find((pr) => pr.port === p);
      if (match && !match.absorbed && match.exit !== null) {
        conflictSet.add(match.exit);
      }
    }
    return {
      conflictSet,
      rawCount: result.conflictPorts.length,
      totalChecked: result.totalChecked,
    };
  };

  const handleCheckMarks = () => {
    if (!data || data.status !== 'play' || !data.authenticated) return;
    const { conflictSet, rawCount, totalChecked } = computeConflictSetForMarks(
      marks,
      placedCount,
      data.k
    );
    setConflictPorts(conflictSet);

    if (rawCount === 0) {
      playCheckOk();
      setBanner({
        tone: 'ok',
        text: `0 conflicts across ${totalChecked} probe${totalChecked === 1 ? '' : 's'} (no penalty).`,
      });
    } else {
      playError();
      setConflictShakeTick((t) => t + 1);
      setBanner({
        tone: 'warn',
        text: `${rawCount} probe${rawCount === 1 ? '' : 's'} conflict with your marks (flagged in coral). Tap a port to preview.`,
      });
    }
  };

  const handleSubmit = async () => {
    if (
      !data ||
      data.status !== 'play' ||
      !data.authenticated ||
      busy ||
      mirrorCount !== data.k - data.a ||
      absorberCount !== data.a
    ) {
      return;
    }
    setBusy(true);
    setConfirmReveal(false);
    setPreviewPort(null);
    setBanner(null);

    try {
      const guess = marksToGuessString(marks);
      const res = await fetchJson('/api/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guess, tier: activeTier }),
      });
      if (!mountedRef.current) return;

      if (!res.ok) {
        playError();
        setBanner({
          tone: 'error',
          text: extractErrorMessage(res.json, 'Submit failed'),
        });
        return;
      }
      if (!isSubmitResponse(res.json)) {
        playError();
        setBanner({ tone: 'error', text: 'Unexpected submit response' });
        return;
      }

      if (res.json.result === 'win') {
        const winPayload = res.json;
        playWin();
        setConflictPorts(new Set<number>());
        setData((prev) =>
          prev
            ? {
                ...prev,
                status: 'win',
                board: winPayload.board,
                score: winPayload.score,
                pings: winPayload.pings,
                wrongAttempts: winPayload.wrongAttempts,
                percentile: winPayload.percentile,
                ...(winPayload.totalSolvers !== undefined
                  ? { totalSolvers: winPayload.totalSolvers }
                  : {}),
                streak: winPayload.streak,
                ...(prev.tierStatuses
                  ? {
                      tierStatuses: {
                        ...prev.tierStatuses,
                        [prev.tier]: 'win',
                      },
                    }
                  : {}),
                heatmap: winPayload.heatmap,
                shareText: winPayload.shareText,
                ...(winPayload.leaderboard !== undefined
                  ? { leaderboard: winPayload.leaderboard }
                  : {}),
                ...(winPayload.discussionUrl !== undefined
                  ? { discussionUrl: winPayload.discussionUrl }
                  : {}),
              }
            : prev
        );
        setSelectedRevealPort(data.opening.port);
        setRevealTraceMode('selected');
        triggerFogSweep();
        triggerWinConfetti();
        const rankText =
          winPayload.totalSolvers === 1
            ? 'First to solve!'
            : `Top ${winPayload.percentile}%`;
        setBanner({
          tone: 'ok',
          text: `Box decoded! Score ${winPayload.score} (Par ${data.par}) · ${rankText}.`,
        });
        return;
      }

      if (res.json.result === 'rev') {
        const revPayload = res.json;
        playError();
        setConflictPorts(new Set<number>());
        setData((prev) =>
          prev
            ? {
                ...prev,
                status: 'rev',
                wrongAttempts: revPayload.wrongAttempts,
                attemptsLeft: 0,
                board: revPayload.board,
                streak: revPayload.streak,
                ...(prev.tierStatuses
                  ? {
                      tierStatuses: {
                        ...prev.tierStatuses,
                        [prev.tier]: 'rev',
                      },
                    }
                  : {}),
                heatmap: revPayload.heatmap,
                shareText: revPayload.shareText,
                ...(revPayload.leaderboard !== undefined
                  ? { leaderboard: revPayload.leaderboard }
                  : {}),
                ...(revPayload.discussionUrl !== undefined
                  ? { discussionUrl: revPayload.discussionUrl }
                  : {}),
              }
            : prev
        );
        setSelectedRevealPort(data.opening.port);
        setRevealTraceMode('selected');
        triggerFogSweep();
        setBanner({
          tone: 'error',
          text: 'Out of attempts — true box layout revealed.',
        });
        return;
      }

      const wrongPayload = res.json;
      playError();
      setData((prev) =>
        prev
          ? {
              ...prev,
              wrongAttempts: wrongPayload.wrongAttempts,
              attemptsLeft: wrongPayload.attemptsLeft,
            }
          : prev
      );

      // Automatically highlight & shake conflicting ports on wrong submit
      if (wrongPayload.conflicts > 0) {
        const { conflictSet } = computeConflictSetForMarks(
          marks,
          placedCount,
          data.k
        );
        setConflictPorts(conflictSet);
        setConflictShakeTick((t) => t + 1);
      } else {
        setConflictPorts(new Set<number>());
      }

      const conflictHint =
        wrongPayload.conflicts > 0
          ? `${wrongPayload.conflicts} conflicting probe${wrongPayload.conflicts === 1 ? '' : 's'} flagged in coral.`
          : 'Matches your fired probes, but another layout fits — fire another probe!';
      setBanner({
        tone: 'warn',
        text: `Not quite (+${wrongPayload.penaltyPerMiss} penalty, ${wrongPayload.attemptsLeft} left). ${conflictHint}`,
      });
    } catch {
      if (mountedRef.current) {
        playError();
        setBanner({
          tone: 'error',
          text: 'Network error while submitting guess',
        });
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleGiveUp = async () => {
    if (!data || data.status !== 'play' || !data.authenticated || busy) return;
    setBusy(true);
    setConfirmReveal(false);
    setPreviewPort(null);

    try {
      const res = await fetchJson('/api/giveup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier: activeTier }),
      });
      if (!mountedRef.current) return;

      if (!res.ok || !isGiveUpResponse(res.json)) {
        playError();
        setBanner({
          tone: 'error',
          text: extractErrorMessage(res.json, 'Could not reveal puzzle'),
        });
        return;
      }
      const giveUpPayload = res.json;
      playAbsorbed();
      setConflictPorts(new Set<number>());
      setData((prev) =>
        prev
          ? {
              ...prev,
              status: 'rev',
              board: giveUpPayload.board,
              streak: giveUpPayload.streak,
              ...(prev.tierStatuses
                ? {
                    tierStatuses: {
                      ...prev.tierStatuses,
                      [prev.tier]: 'rev',
                    },
                  }
                : {}),
              heatmap: giveUpPayload.heatmap,
              shareText: giveUpPayload.shareText,
              ...(giveUpPayload.leaderboard !== undefined
                ? { leaderboard: giveUpPayload.leaderboard }
                : {}),
              ...(giveUpPayload.discussionUrl !== undefined
                ? { discussionUrl: giveUpPayload.discussionUrl }
                : {}),
            }
          : prev
      );
      setSelectedRevealPort(data.opening.port);
      setRevealTraceMode('selected');
      triggerFogSweep();
      setBanner({
        tone: 'neutral',
        text: 'Box revealed. Tap any probed port to trace its path.',
      });
    } catch {
      if (mountedRef.current) {
        playError();
        setBanner({ tone: 'error', text: 'Network error while revealing box' });
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleCopyResult = async () => {
    if (!data?.shareText) return;
    const copied = await copyTextToClipboard(data.shareText);
    if (copied) {
      showToast('Result copied to clipboard!');
    } else {
      showToast('Copy failed — select text manually');
    }
  };

  const handlePostToThread = async () => {
    if (!data || busy || !data.shareText || !data.canPostToThread) return;
    setBusy(true);
    try {
      const res = await fetchJson('/api/share', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tier: activeTier }),
      });
      if (!mountedRef.current) return;

      if (!res.ok || !isShareResponse(res.json)) {
        await copyTextToClipboard(data.shareText);
        showToast('Could not post directly — copied to clipboard instead.');
        return;
      }
      if (res.json.ok) {
        const alreadyShared = res.json.alreadyShared;
        setData((prev) => (prev ? { ...prev, shared: true } : prev));
        showToast(
          alreadyShared
            ? 'Already posted to the Daily Results Thread!'
            : 'Posted to Daily Results Thread!'
        );
      } else {
        await copyTextToClipboard(data.shareText);
        showToast(res.json.message);
      }
    } catch {
      await copyTextToClipboard(data.shareText);
      showToast('Network error — copied result to clipboard instead.');
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  // Sync keyboard shortcut handlers safely inside useEffect (React 19 compiler-friendly)
  useEffect(() => {
    keyActionsRef.current = {
      selectTool: (tool: MarkTool) => {
        playMarkTap();
        setSelectedTool(tool);
      },
      undo: handleUndo,
      check: handleCheckMarks,
      submit: () => {
        void handleSubmit();
      },
      toggleMute: handleToggleMute,
      toggleGuide: () => {
        setGuideInitialTab('guide');
        setGuideOpen((open) => !open);
      },
      canInteractPlay: Boolean(data && data.status === 'play' && data.authenticated),
      hasAbsorbers: Boolean(data && data.a > 0),
      guideOpen,
    };
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const actions = keyActionsRef.current;
      if (!actions) return;
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (actions.guideOpen) return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        if (actions.canInteractPlay) {
          e.preventDefault();
          actions.undo();
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '?') {
        e.preventDefault();
        actions.toggleGuide();
        return;
      }
      const lower = e.key.toLowerCase();
      if (lower === 'm') {
        actions.toggleMute();
        return;
      }
      if (!actions.canInteractPlay) return;

      if (e.key === '1') actions.selectTool('cycle');
      else if (e.key === '2') actions.selectTool(EMPTY);
      else if (e.key === '3') actions.selectTool(SLASH);
      else if (e.key === '4') actions.selectTool(BACK);
      else if (e.key === '5' && actions.hasAbsorbers) {
        actions.selectTool(ABSORBER);
      } else if (lower === 'z') actions.undo();
      else if (lower === 'c') actions.check();
      else if (e.key === 'Enter') actions.submit();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (loadError) {
    return (
      <div className="relative min-h-full w-full sonde-sky-bg text-[#0F172A] flex flex-col items-center justify-center p-4">
        <BackgroundAtmosphere />
        <div className="relative z-10 w-full max-w-[340px] rounded-3xl bg-white border border-slate-200 shadow-xl p-5 flex flex-col items-center gap-3 text-center">
          <div className="w-10 h-10 rounded-2xl bg-rose-100 text-rose-600 font-black flex items-center justify-center text-lg">
            !
          </div>
          <p className="text-sm font-semibold text-rose-700">{loadError}</p>
          <button
            type="button"
            className="w-full min-h-[44px] px-4 py-2 rounded-2xl bg-sky-500 hover:bg-sky-400 border-2 border-sky-600 border-b-4 border-b-sky-700 active:translate-y-[2px] active:border-b-2 text-white font-bold text-sm transition-transform cursor-pointer"
            onClick={() => {
              setLoadError(null);
              setReloadTick((t) => t + 1);
            }}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="relative min-h-full w-full sonde-sky-bg text-[#1E3A66] flex items-center justify-center p-4">
        <BackgroundAtmosphere />
        <div className="relative z-10 rounded-3xl bg-white/95 border border-slate-200 shadow-md px-5 py-3.5 flex items-center gap-2.5 text-sm font-bold text-[#1E3A66]">
          <SignalIcon className="w-4 h-4 text-sky-500 animate-pulse" />
          <span>Initializing SONDE vault…</span>
        </div>
      </div>
    );
  }

  const isPlay = data.status === 'play';
  const canInteractPlay = isPlay && data.authenticated;
  const numStr = String(data.puzzleNumber).padStart(3, '0');
  const targetMirrors = data.k - data.a;
  const targetAbsorbers = data.a;
  const remainingMirrors = targetMirrors - mirrorCount;
  const remainingAbsorbers = targetAbsorbers - absorberCount;
  const isExactPlacement =
    mirrorCount === targetMirrors && absorberCount === targetAbsorbers;
  const showFirstPingHint = isPlay && data.pings === 0 && data.authenticated;
  const isFirstTimer = data.streak.wins === 0 && data.pings === 0;
  const effectiveTool =
    selectedTool === ABSORBER && data.a === 0 ? 'cycle' : selectedTool;
  const nextTierSuggestion: DifficultyTier | null =
    activeTier === 'easy'
      ? 'med'
      : activeTier === 'med'
        ? 'hard'
        : null;
  const selectedBadge =
    selectedRevealPort !== null ? portBadges.get(selectedRevealPort) : undefined;
  const discussionUrl = data.discussionUrl;
  const leaderboard = data.leaderboard;

  const submitLabel = isExactPlacement
    ? 'Submit Solution'
    : placedCount < data.k
      ? `Place ${data.k - placedCount} more`
      : placedCount > data.k
        ? `Remove ${placedCount - data.k}`
        : `Fix ${mirrorCount}/${targetMirrors}M · ${absorberCount}/${targetAbsorbers}A`;

  const renderPortButton = (port: number) => {
    const badge = portBadges.get(port);
    const side = getPortSide(port);
    const portLabel = formatPortLabel(port);
    const isConflict = conflictPorts.has(port);
    const isInFlight = inFlightPort === port;
    const isHintPort = suggestedHintPort === port && !badge && !isInFlight;
    const isJustSettled =
      badge !== undefined && justSettledSourcePort === badge.sourcePort;
    const isPreviewedPair =
      draftPreview !== null &&
      badge !== undefined &&
      badge.sourcePort === draftPreview.badge.sourcePort;
    const isPairHighlighted =
      badge !== undefined &&
      (isPreviewedPair ||
        (hoveredSourcePort !== null &&
          hoveredSourcePort === badge.sourcePort) ||
        (isPlay && highlightSourcePort === badge.sourcePort) ||
        (!isPlay &&
          revealTraceMode === 'selected' &&
          badge.sourcePort === selectedRevealPort));
    const isDisabled = isPlay
      ? !data.authenticated || (busy && !badge)
      : badge === undefined;

    const entryFlashPosition =
      side === 'top'
        ? '-bottom-1 left-1/2 -translate-x-1/2 w-5 h-2.5'
        : side === 'right'
          ? '-left-1 top-1/2 -translate-y-1/2 w-2.5 h-5'
          : side === 'bottom'
            ? '-top-1 left-1/2 -translate-x-1/2 w-5 h-2.5'
            : '-right-1 top-1/2 -translate-y-1/2 w-2.5 h-5';

    const buttonStyle =
      badge && !badge.absorbed
        ? {
            backgroundColor: badge.bg,
            borderColor: isConflict ? '#F43F5E' : badge.border,
          }
        : undefined;

    return (
      <button
        key={`port-${port}-${isConflict ? conflictShakeTick : 0}`}
        type="button"
        disabled={isDisabled}
        onClick={() => {
          void handlePortClick(port);
        }}
        onMouseEnter={() => {
          if (badge) setHoveredSourcePort(badge.sourcePort);
        }}
        onMouseLeave={() => {
          if (badge) {
            setHoveredSourcePort((prev) =>
              prev === badge.sourcePort ? null : prev
            );
          }
        }}
        onFocus={() => {
          if (badge) setHoveredSourcePort(badge.sourcePort);
        }}
        onBlur={() => {
          if (badge) {
            setHoveredSourcePort((prev) =>
              prev === badge.sourcePort ? null : prev
            );
          }
        }}
        onPointerDown={() => {
          if (badge) setHoveredSourcePort(badge.sourcePort);
        }}
        onPointerUp={() => {
          if (badge) {
            setHoveredSourcePort((prev) =>
              prev === badge.sourcePort ? null : prev
            );
          }
        }}
        onPointerCancel={() => {
          if (badge) {
            setHoveredSourcePort((prev) =>
              prev === badge.sourcePort ? null : prev
            );
          }
        }}
        title={
          badge
            ? `${portLabel}: Probe ${badge.letter} (${badge.absorbed ? `absorbed in ${badge.hops} hops` : `${badge.hops} hops`}) — tap to preview marks`
            : `Fire probe at ${portLabel}`
        }
        aria-label={
          isInFlight
            ? `Signal in flight from ${portLabel}`
            : badge
              ? `${portLabel}: Probe ${badge.letter} ${badge.absorbed ? `absorbed in ${badge.hops} hops` : `exited in ${badge.hops} hops`}`
              : `Fire probe at ${portLabel}`
        }
        {...(buttonStyle !== undefined ? { style: buttonStyle } : {})}
        className={[
          'group relative aspect-square min-h-[40px] w-full rounded-xl border-2 border-b-4 flex flex-col items-center justify-center select-none transition-transform active:translate-y-[2px] active:border-b-2',
          isInFlight
            ? 'bg-sky-500 border-sky-700 text-white shadow-sm sonde-port-inflight z-10'
            : badge
              ? badge.absorbed
                ? 'bg-slate-700 border-slate-900 text-white shadow-xs'
                : 'text-white shadow-xs'
              : isHintPort
                ? 'bg-sky-50 hover:bg-sky-100 border-sky-400 border-b-sky-500 shadow-xs sonde-port-hint'
                : 'bg-white hover:bg-sky-50 border-slate-200 border-b-slate-300 shadow-xs',
          isJustSettled ? 'sonde-port-pop' : '',
          isConflict
            ? 'border-[#F43F5E] ring-[3px] ring-[#F43F5E] sonde-conflict-ring z-20'
            : '',
          isPairHighlighted && !isConflict
            ? 'ring-3 ring-white shadow-md scale-105 z-10'
            : '',
          isInFlight
            ? 'cursor-wait'
            : isDisabled
              ? 'opacity-65 cursor-default'
              : 'cursor-pointer',
        ].join(' ')}
      >
        {/* 0ms Entry Light Pulse Flash shooting into vault edge */}
        {isInFlight && (
          <span
            aria-hidden="true"
            className={[
              'pointer-events-none absolute rounded-full bg-amber-300 shadow-[0_0_12px_rgba(251,191,36,0.95)] sonde-entry-flash z-20',
              entryFlashPosition,
            ].join(' ')}
          />
        )}

        {isInFlight ? (
          <span className="flex items-center gap-0.5" aria-hidden="true">
            <span className="w-1.5 h-1.5 rounded-full bg-white animate-bounce" />
            <span className="w-1.5 h-1.5 rounded-full bg-sky-100 animate-pulse" />
          </span>
        ) : badge ? (
          badge.absorbed ? (
            <>
              <span className="text-sm sm:text-base font-black leading-none text-[#FB7185] drop-shadow-[0_1px_1px_rgba(0,0,0,0.45)]">
                ×
              </span>
              <span className="mt-0.5 px-1.5 py-[1px] rounded-full bg-slate-950/55 text-slate-100 font-mono text-[9px] sm:text-[10px] font-bold leading-none tabular-nums">
                {badge.hops}
              </span>
            </>
          ) : (
            <>
              <span className="text-[13px] sm:text-sm font-black leading-none text-white drop-shadow-[0_1px_1px_rgba(15,23,42,0.38)]">
                {badge.letter}
              </span>
              <span className="mt-0.5 px-1.5 py-[1px] rounded-full bg-slate-950/35 text-white font-mono text-[9px] sm:text-[10px] font-extrabold leading-none tabular-nums">
                {badge.hops}
              </span>
            </>
          )
        ) : (
          <PortChevronIcon side={side} highlighted={isHintPort} />
        )}
      </button>
    );
  };

  const rippleOrigin =
    inFlightPort !== null ? getVaultRippleOrigin(inFlightPort) : null;

  return (
    <div className="relative min-h-full w-full overflow-x-hidden sonde-sky-bg text-[#0F172A] flex flex-col">
      <BackgroundAtmosphere />

      <div
        className={[
          'relative z-10 max-w-[440px] w-full mx-auto px-3 py-1.5 flex flex-col gap-1.5',
          isPlay ? 'flex-1 justify-between' : 'pb-5',
        ].join(' ')}
      >
        {/* Top Section: Floating White Bar + Visual Goal Pill */}
        <div className="flex flex-col gap-1.5">
          {/* Floating White Top Bar */}
          <header className="bg-white/95 backdrop-blur rounded-2xl border border-slate-200/90 shadow-sm px-2.5 sm:px-3 py-1.5 sm:py-2 flex items-center justify-between gap-1">
            {/* Left: SONDE brand + daily tag */}
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="font-black tracking-[0.11em] text-[14px] sm:text-base text-[#1E3A66] leading-none">
                SONDE
              </h1>
              <span className="rounded-full bg-sky-100/90 border border-sky-200/80 px-1.5 sm:px-2 py-0.5 text-[10px] sm:text-[11px] font-bold text-[#1E40AF] whitespace-nowrap tabular-nums">
                #{numStr} · {data.weekday}
              </span>
            </div>

            {/* Center: Pings/Par pill + Streak pill */}
            <div className="flex items-center gap-1 shrink-0">
              <div
                title={`Pings fired: ${data.pings} (Par ${data.par})`}
                aria-label={`Pings ${data.pings} of Par ${data.par}`}
                className="rounded-full bg-slate-100 border border-slate-200/90 px-2 py-0.5 sm:py-1 flex items-center gap-1 text-[11px] font-extrabold text-[#0F172A] tabular-nums"
              >
                <SignalIcon className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-sky-600 shrink-0" />
                <span>
                  {data.pings}
                  <span className="text-slate-400 font-bold">/{data.par}</span>
                </span>
              </div>

              <div
                title={`Current daily streak: ${data.streak.cur}`}
                aria-label={`Streak ${data.streak.cur}`}
                className="rounded-full bg-amber-50 border border-amber-200/90 px-1.5 sm:px-2 py-0.5 sm:py-1 flex items-center gap-0.5 text-[11px] font-extrabold text-amber-800 tabular-nums"
              >
                <FlameIcon className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                <span>{data.streak.cur}</span>
              </div>
            </div>

            {/* Right: Tactile round Music (♪), SFX Audio, & Help (?) buttons */}
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={handleToggleMusic}
                aria-label={
                  musicOn && !muted
                    ? 'Turn off ambient music'
                    : 'Turn on calm ambient music'
                }
                aria-pressed={musicOn && !muted}
                title={
                  musicOn && !muted
                    ? 'Ambient music ON (tap to stop)'
                    : 'Play calm ambient lab music'
                }
                className={[
                  'w-7 h-7 sm:w-8 sm:h-8 rounded-full border-2 border-b-[3px] flex items-center justify-center transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer',
                  musicOn && !muted
                    ? 'bg-violet-50 border-violet-300 border-b-violet-400'
                    : 'bg-slate-50 hover:bg-sky-50 border-slate-200 border-b-slate-300',
                ].join(' ')}
              >
                <MusicNoteIcon active={musicOn && !muted} />
              </button>
              <button
                type="button"
                onClick={handleToggleMute}
                aria-label={muted ? 'Unmute audio' : 'Mute audio'}
                title={muted ? 'Unmute audio (M)' : 'Mute audio (M)'}
                className="w-7 h-7 sm:w-8 sm:h-8 rounded-full bg-slate-50 hover:bg-sky-50 border-2 border-slate-200 border-b-[3px] border-b-slate-300 flex items-center justify-center transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer"
              >
                <SpeakerIcon muted={muted} />
              </button>
              <button
                type="button"
                onClick={() => openGuideModal('guide')}
                aria-label="How to play and 3x3 warm-up"
                aria-expanded={guideOpen}
                title="How to play & 3×3 Warm-Up (?)"
                className="w-7 h-7 sm:w-8 sm:h-8 rounded-full bg-slate-50 hover:bg-sky-50 border-2 border-slate-200 border-b-[3px] border-b-slate-300 text-[#1E3A66] hover:text-sky-600 font-black text-xs sm:text-sm flex items-center justify-center transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer"
              >
                ?
              </button>
            </div>
          </header>

          {/* Interactive Daily Difficulty Switcher (Easy | Med | Hard) + Visual Goal Pill */}
          <div className="bg-white/90 backdrop-blur rounded-2xl border border-white shadow-sm px-2.5 sm:px-3 py-1.5 flex items-center justify-between gap-1.5">
            {/* Mirrors */}
            <div className="flex items-center gap-1.5">
              <div className="w-6 h-6 sm:w-7 sm:h-7 rounded-lg bg-sky-50 border border-sky-200/80 flex items-center justify-center shrink-0">
                <MirrorSvg
                  direction="slash"
                  uid="goal-mirror"
                  className="w-4 h-4 sm:w-5 sm:h-5"
                />
              </div>
              <div className="flex flex-col leading-none">
                <span
                  className={[
                    'text-xs sm:text-sm font-black tabular-nums',
                    isPlay && mirrorCount === targetMirrors
                      ? 'text-emerald-600'
                      : isPlay && mirrorCount > targetMirrors
                        ? 'text-rose-600'
                        : 'text-[#0F172A]',
                  ].join(' ')}
                >
                  {isPlay ? `${mirrorCount}/${targetMirrors}` : targetMirrors}
                </span>
                <span className="text-[8px] sm:text-[9px] font-extrabold tracking-wider uppercase text-slate-500 mt-0.5">
                  MIRRORS
                </span>
              </div>
            </div>

            <div className="w-px h-6 bg-slate-200/80" aria-hidden="true" />

            {/* Absorbers */}
            <div className="flex items-center gap-1.5">
              <div className="w-6 h-6 sm:w-7 sm:h-7 rounded-lg bg-orange-50 border border-orange-200/80 flex items-center justify-center shrink-0">
                <AbsorberSvg uid="goal-abs" className="w-4 h-4 sm:w-5 sm:h-5" />
              </div>
              <div className="flex flex-col leading-none">
                <span
                  className={[
                    'text-xs sm:text-sm font-black tabular-nums',
                    targetAbsorbers === 0
                      ? 'text-slate-400'
                      : isPlay && absorberCount === targetAbsorbers
                        ? 'text-emerald-600'
                        : isPlay && absorberCount > targetAbsorbers
                          ? 'text-rose-600'
                          : 'text-[#0F172A]',
                  ].join(' ')}
                >
                  {isPlay
                    ? `${absorberCount}/${targetAbsorbers}`
                    : targetAbsorbers}
                </span>
                <span className="text-[8px] sm:text-[9px] font-extrabold tracking-wider uppercase text-slate-500 mt-0.5">
                  ABSORBS
                </span>
              </div>
            </div>

            <div className="w-px h-6 bg-slate-200/80" aria-hidden="true" />

            {/* Tries */}
            <div className="flex flex-col items-center leading-none">
              <div
                className="flex items-center gap-0.5"
                aria-label={`${data.attemptsLeft} of 3 tries remaining`}
              >
                {[0, 1, 2].map((i) => (
                  <ShieldTryIcon
                    key={`try-shield-${i}`}
                    active={i < data.attemptsLeft}
                  />
                ))}
              </div>
              <span className="text-[8px] sm:text-[9px] font-extrabold tracking-wider uppercase text-slate-500 mt-0.5">
                TRIES
              </span>
            </div>

            {/* Interactive Easy | Med | Hard Selector */}
            <div
              role="group"
              aria-label="Select daily difficulty tier"
              className="inline-flex items-center rounded-xl bg-slate-100 border border-slate-200 p-0.5 gap-0.5 shrink-0"
            >
              {DIFFICULTY_TIERS.map((t) => {
                const isActive = activeTier === t.id;
                const tierDone = data.tierStatuses?.[t.id] === 'win';
                return (
                  <button
                    key={`tier-${t.id}`}
                    type="button"
                    disabled={busy || tierLoading}
                    aria-pressed={isActive}
                    onClick={() => handleSwitchTier(t.id)}
                    className={[
                      'px-1.5 sm:px-2 py-1 rounded-lg text-[10px] font-extrabold tracking-wide transition-colors cursor-pointer disabled:cursor-default whitespace-nowrap',
                      isActive
                        ? t.activeClass
                        : 'text-slate-600 hover:text-slate-900 hover:bg-white/70',
                    ].join(' ')}
                  >
                    {t.label}
                    {tierDone ? '✓' : ''}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Sign-in prompt banner for logged-out Reddit visitors */}
          {!data.authenticated && (
            <div className="rounded-2xl border border-amber-300 bg-amber-50/95 px-3 py-2 text-xs font-semibold text-amber-900 leading-snug shadow-xs flex items-center justify-between gap-2 flex-wrap">
              <span>Sign in to Reddit to play today&apos;s box.</span>
              <button
                type="button"
                onClick={() => openGuideModal('warmup')}
                className="rounded-full bg-sky-500 text-white font-bold text-[11px] px-2.5 py-1 cursor-pointer"
              >
                Try 3×3 Warm-Up →
              </button>
            </div>
          )}
        </div>

        {/* Center Section: 7x7 Bright Tactile Board */}
        <div className="flex flex-col items-center gap-1.5 w-full">
          <div className="grid grid-cols-7 gap-1 sm:gap-1.5 w-full max-w-[348px] sm:max-w-[356px] mx-auto">
            {/* Row 0: Empty Corner + Top Ports 0..4 + Empty Corner */}
            <div aria-hidden="true" />
            {[0, 1, 2, 3, 4].map((p) => renderPortButton(p))}
            <div aria-hidden="true" />

            {/* Left Ports 19..15 */}
            {[0, 1, 2, 3, 4].map((r) => (
              <div key={`left-${r}`} style={{ gridColumn: 1, gridRow: r + 2 }}>
                {renderPortButton(19 - r)}
              </div>
            ))}

            {/* 5x5 Recessed Deep-Indigo Mystery Vault (cols 2..6, rows 2..6) */}
            <div
              style={{ gridColumn: '2 / span 5', gridRow: '2 / span 5' }}
              className="relative overflow-hidden bg-[#2B5288] p-1.5 sm:p-2 rounded-2xl border-2 border-[#1E3B68] border-b-[5px] shadow-lg"
            >
              {/* Sonar ripple overlay inside vault while probe is in flight */}
              {rippleOrigin && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
                >
                  <div
                    style={{ left: rippleOrigin.left, top: rippleOrigin.top }}
                    className="sonde-sonar-ripple absolute w-24 h-24 rounded-full border-[3px] border-sky-300/80 bg-sky-300/15"
                  />
                  <div
                    style={{ left: rippleOrigin.left, top: rippleOrigin.top }}
                    className="sonde-sonar-ripple-delay absolute w-24 h-24 rounded-full border-2 border-amber-300/75"
                  />
                </div>
              )}

              {/* Fog sweep animation upon entering Win/Reveal (600ms) */}
              {showFogSweep && !isPlay && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 z-30 sonde-fog-sweep"
                />
              )}

              {/* Lightweight Pure CSS Win Micro-Confetti */}
              {showWinConfetti && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
                >
                  {CONFETTI_SPECS.map((piece, i) => (
                    <span
                      key={`cf-${i}`}
                      style={{ backgroundColor: piece.color }}
                      className={[
                        'sonde-confetti-piece absolute left-1/2 top-1/2 w-2.5 h-2.5 shadow-xs',
                        piece.round ? 'rounded-full' : 'rounded-xs',
                        piece.cls,
                      ].join(' ')}
                    />
                  ))}
                </div>
              )}

              {/* Inner 5x5 cell socket grid + perfectly aligned SVG overlays */}
              <div className="relative grid grid-cols-5 grid-rows-5 gap-1 sm:gap-1.5 h-full w-full">
                {Array.from({ length: CELL_COUNT }, (_, idx) => {
                  const displayCell =
                    !isPlay && revealedBoard
                      ? (revealedBoard[idx] ?? EMPTY)
                      : (marks[idx] ?? UNKNOWN);
                  const playerMark = marks[idx] ?? UNKNOWN;
                  const isPlacedObject =
                    displayCell === SLASH ||
                    displayCell === BACK ||
                    displayCell === ABSORBER;
                  const isMatchedMark =
                    !isPlay &&
                    revealedBoard !== null &&
                    isPlacedObject &&
                    playerMark === displayCell;

                  return (
                    <button
                      key={`cell-${idx}`}
                      type="button"
                      disabled={!isPlay || busy || !data.authenticated}
                      onClick={() => handleCellClick(idx)}
                      onContextMenu={(e) => handleCellRightClick(e, idx)}
                      aria-label={`Cell ${Math.floor(idx / GRID_SIZE) + 1},${(idx % GRID_SIZE) + 1}`}
                      className={[
                        'aspect-square w-full h-full rounded-lg flex items-center justify-center select-none transition-transform',
                        isPlacedObject
                          ? 'bg-white border border-slate-200 border-b-[3px] border-b-slate-300 shadow-sm'
                          : 'bg-[#1F3E6B] shadow-inner border border-[#3B66A3]/40',
                        canInteractPlay && !busy
                          ? isPlacedObject
                            ? 'hover:bg-sky-50 active:translate-y-[1px] active:border-b-2 cursor-pointer'
                            : 'hover:bg-[#274B80] active:scale-95 cursor-pointer'
                          : 'cursor-default',
                        isMatchedMark ? 'ring-2 ring-emerald-400' : '',
                      ].join(' ')}
                    >
                      <CellGlyph
                        cell={displayCell}
                        revealed={!isPlay}
                        cellIdx={idx}
                      />
                    </button>
                  );
                })}

                {/* Active Play Draft Ray Preview SVG (traces purely through player's own pencil marks) */}
                {isPlay && draftPreview && (
                  <svg
                    viewBox="0 0 500 500"
                    className="pointer-events-none absolute inset-0 w-full h-full z-10"
                  >
                    {draftPreview.trace.path.map((step, sIdx) => {
                      const cx = step.c * 100 + 50;
                      const cy = step.r * 100 + 50;
                      const sx = cx - step.inDc * 50;
                      const sy = cy - step.inDr * 50;
                      const rayColor = draftPreview.matchesTarget
                        ? '#34D399'
                        : '#FDE047';

                      if (step.cell === ABSORBER) {
                        return (
                          <g key={`draft-seg-${sIdx}`}>
                            <line
                              x1={sx}
                              y1={sy}
                              x2={cx}
                              y2={cy}
                              stroke="#0F172A"
                              strokeOpacity="0.45"
                              strokeWidth="10"
                              strokeLinecap="round"
                            />
                            <line
                              x1={sx}
                              y1={sy}
                              x2={cx}
                              y2={cy}
                              stroke={rayColor}
                              strokeWidth="6"
                              strokeLinecap="round"
                              className="sonde-draft-ray"
                            />
                            <circle
                              cx={cx}
                              cy={cy}
                              r="11"
                              fill={rayColor}
                              stroke="#FFFFFF"
                              strokeWidth="2.5"
                            />
                          </g>
                        );
                      }

                      const ex = cx + step.outDc * 50;
                      const ey = cy + step.outDr * 50;
                      return (
                        <g key={`draft-seg-${sIdx}`}>
                          <polyline
                            points={`${sx},${sy} ${cx},${cy} ${ex},${ey}`}
                            fill="none"
                            stroke="#0F172A"
                            strokeOpacity="0.45"
                            strokeWidth="10"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          <polyline
                            points={`${sx},${sy} ${cx},${cy} ${ex},${ey}`}
                            fill="none"
                            stroke={rayColor}
                            strokeWidth="6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="sonde-draft-ray"
                          />
                        </g>
                      );
                    })}
                  </svg>
                )}

                {/* Reveal-mode bright ray path overlay: All fired probes */}
                {!isPlay &&
                  revealTraceMode === 'all' &&
                  allRevealedTraces.length > 0 && (
                    <svg
                      viewBox="0 0 500 500"
                      className="pointer-events-none absolute inset-0 w-full h-full z-10"
                    >
                      {allRevealedTraces.map((item, tIdx) => (
                        <g key={`all-trace-${item.sourcePort}-${tIdx}`}>
                          {item.trace.path.map((step, sIdx) => {
                            const cx = step.c * 100 + 50;
                            const cy = step.r * 100 + 50;
                            const sx = cx - step.inDc * 50;
                            const sy = cy - step.inDr * 50;

                            if (step.cell === ABSORBER) {
                              return (
                                <g key={`all-seg-${tIdx}-${sIdx}`}>
                                  <line
                                    x1={sx}
                                    y1={sy}
                                    x2={cx}
                                    y2={cy}
                                    stroke="#0F172A"
                                    strokeOpacity="0.45"
                                    strokeWidth="10"
                                    strokeLinecap="round"
                                  />
                                  <line
                                    x1={sx}
                                    y1={sy}
                                    x2={cx}
                                    y2={cy}
                                    stroke={item.color}
                                    strokeWidth="6"
                                    strokeLinecap="round"
                                    strokeOpacity="0.92"
                                  />
                                  <circle
                                    cx={cx}
                                    cy={cy}
                                    r="11"
                                    fill={item.color}
                                    stroke="#FFFFFF"
                                    strokeWidth="2.5"
                                  />
                                </g>
                              );
                            }

                            const ex = cx + step.outDc * 50;
                            const ey = cy + step.outDr * 50;
                            return (
                              <g key={`all-seg-${tIdx}-${sIdx}`}>
                                <polyline
                                  points={`${sx},${sy} ${cx},${cy} ${ex},${ey}`}
                                  fill="none"
                                  stroke="#0F172A"
                                  strokeOpacity="0.45"
                                  strokeWidth="10"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                                <polyline
                                  points={`${sx},${sy} ${cx},${cy} ${ex},${ey}`}
                                  fill="none"
                                  stroke={item.color}
                                  strokeWidth="6"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  strokeOpacity="0.92"
                                />
                              </g>
                            );
                          })}
                        </g>
                      ))}
                    </svg>
                  )}

                {/* Reveal-mode bright ray path overlay: Selected probe */}
                {!isPlay && revealTraceMode === 'selected' && revealedTrace && (
                  <svg
                    viewBox="0 0 500 500"
                    className="pointer-events-none absolute inset-0 w-full h-full z-10"
                  >
                    {revealedTrace.path.map((step, sIdx) => {
                      const cx = step.c * 100 + 50;
                      const cy = step.r * 100 + 50;
                      const sx = cx - step.inDc * 50;
                      const sy = cy - step.inDr * 50;
                      const strokeColor = selectedBadge?.absorbed
                        ? '#FB7185'
                        : (selectedBadge?.ray ?? '#FBBF24');

                      if (step.cell === ABSORBER) {
                        return (
                          <g key={`seg-${sIdx}`}>
                            <line
                              x1={sx}
                              y1={sy}
                              x2={cx}
                              y2={cy}
                              stroke="#0F172A"
                              strokeOpacity="0.5"
                              strokeWidth="12"
                              strokeLinecap="round"
                            />
                            <line
                              x1={sx}
                              y1={sy}
                              x2={cx}
                              y2={cy}
                              stroke={strokeColor}
                              strokeWidth="7.5"
                              strokeLinecap="round"
                            />
                            <line
                              x1={sx}
                              y1={sy}
                              x2={cx}
                              y2={cy}
                              stroke="#FFFFFF"
                              strokeOpacity="0.55"
                              strokeWidth="2.2"
                              strokeLinecap="round"
                            />
                            <circle
                              cx={cx}
                              cy={cy}
                              r="13"
                              fill={strokeColor}
                              stroke="#FFFFFF"
                              strokeWidth="3"
                            />
                          </g>
                        );
                      }

                      const ex = cx + step.outDc * 50;
                      const ey = cy + step.outDr * 50;
                      return (
                        <g key={`seg-${sIdx}`}>
                          <polyline
                            points={`${sx},${sy} ${cx},${cy} ${ex},${ey}`}
                            fill="none"
                            stroke="#0F172A"
                            strokeOpacity="0.5"
                            strokeWidth="12"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          <polyline
                            points={`${sx},${sy} ${cx},${cy} ${ex},${ey}`}
                            fill="none"
                            stroke={strokeColor}
                            strokeWidth="7.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          <polyline
                            points={`${sx},${sy} ${cx},${cy} ${ex},${ey}`}
                            fill="none"
                            stroke="#FFFFFF"
                            strokeOpacity="0.55"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </g>
                      );
                    })}
                  </svg>
                )}
              </div>
            </div>

            {/* Right Ports 5..9 */}
            {[0, 1, 2, 3, 4].map((r) => (
              <div key={`right-${r}`} style={{ gridColumn: 7, gridRow: r + 2 }}>
                {renderPortButton(5 + r)}
              </div>
            ))}

            {/* Row 6: Empty Corner + Bottom Ports 14..10 + Empty Corner */}
            <div aria-hidden="true" />
            {[14, 13, 12, 11, 10].map((p) => renderPortButton(p))}
            <div aria-hidden="true" />
          </div>

          {/* Unified Single Status Slot below board (prevents double-banner vertical overflow!) */}
          {slowSignalText ? (
            <div className="rounded-full bg-white/90 border border-sky-200 px-3 py-0.5 font-mono text-[11px] font-semibold text-sky-700 shadow-xs">
              Sonar pulse echoing inside vault…
            </div>
          ) : isPlay && draftPreview ? (
            <div
              className={[
                'w-full rounded-xl px-2.5 py-1 text-[11px] font-semibold leading-tight border shadow-xs flex items-center justify-between gap-2',
                draftPreview.matchesTarget
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                  : 'bg-sky-50 border-sky-300 text-[#1E3A66]',
              ].join(' ')}
            >
              <span className="truncate">
                {draftPreview.matchesTarget
                  ? `✓ Marks match ${draftPreview.badge.absorbed ? `${formatPortLabel(draftPreview.port)} (×)` : `Probe ${draftPreview.badge.letter}`} (${draftPreview.trace.hops}h${draftPreview.trace.absorbed ? ' ×' : ` → ${formatPortLabel(draftPreview.trace.exit ?? 0)}`})`
                  : `Draft ${draftPreview.badge.absorbed ? `${formatPortLabel(draftPreview.port)} (×)` : draftPreview.badge.letter}: ${draftPreview.trace.hops}h ${draftPreview.trace.absorbed ? '×' : `→ ${formatPortLabel(draftPreview.trace.exit ?? 0)}`} (need ${draftPreview.badge.hops}h ${draftPreview.badge.absorbed ? '×' : `→ ${formatPortLabel(draftPreview.expectedExit ?? 0)}`})`}
              </span>
              <button
                type="button"
                onClick={() => setPreviewPort(null)}
                className="shrink-0 rounded-full bg-white/90 border border-slate-200 px-2 py-0.5 text-[10px] font-bold text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                Hide
              </button>
            </div>
          ) : banner ? (
            <div
              className={[
                'w-full rounded-xl px-2.5 py-1 text-[11px] font-semibold leading-tight border shadow-xs text-center',
                banner.tone === 'ok'
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                  : banner.tone === 'warn'
                    ? 'bg-amber-50 border-amber-300 text-amber-950'
                    : banner.tone === 'error'
                      ? 'bg-rose-50 border-rose-300 text-rose-900'
                      : 'bg-white/95 border-slate-200 text-slate-700',
              ].join(' ')}
            >
              {banner.text}
            </div>
          ) : showFirstPingHint ? (
            <div className="w-full rounded-xl border border-sky-200 bg-white/90 px-2.5 py-1 text-[11px] font-semibold text-[#1E3A66] leading-tight text-center shadow-xs flex items-center justify-center gap-2 flex-wrap">
              <span>
                Free probe <span className="font-black text-amber-600">A</span>{' '}
                is live — tap any white edge port for Ping #1.
              </span>
              {isFirstTimer && (
                <button
                  type="button"
                  onClick={() => openGuideModal('warmup')}
                  className="rounded-full bg-sky-100 hover:bg-sky-200 border border-sky-300 text-[#1E40AF] font-extrabold text-[10px] px-2 py-0.5 cursor-pointer transition-colors"
                >
                  15s 3×3 Warm-Up →
                </button>
              )}
            </div>
          ) : null}
        </div>

        {/* Bottom Section: Chunky Floating White Dock (Play) OR Harmonized Reveal Cards */}
        {isPlay ? (
          <div className="flex flex-col gap-1">
            <div className="bg-white/95 backdrop-blur rounded-2xl border border-slate-200/90 shadow-md p-2 flex flex-col gap-1.5">
              {/* Row 1: 5 Squircle 3D Mark Tools (Shared Mirror Capsule with ONE quota badge prevents 4+4=8 confusion!) */}
              <div
                className={[
                  'grid gap-1.5 items-stretch',
                  data.a > 0 ? 'grid-cols-5' : 'grid-cols-4',
                ].join(' ')}
                role="group"
                aria-label="Cell mark tool selector"
              >
                {/* Cycle */}
                <button
                  type="button"
                  disabled={!canInteractPlay || busy}
                  aria-pressed={effectiveTool === 'cycle'}
                  aria-label="Cycle mark tool (key 1)"
                  title="Cycle marks (Key 1)"
                  onClick={() => {
                    playMarkTap();
                    setSelectedTool('cycle');
                  }}
                  className={[
                    'relative min-h-[48px] rounded-xl border-2 border-b-4 flex flex-col items-center justify-center gap-0.5 transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer disabled:opacity-40 disabled:cursor-default',
                    effectiveTool === 'cycle'
                      ? 'bg-sky-50 border-sky-500 text-sky-700 shadow-xs'
                      : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-700',
                  ].join(' ')}
                >
                  <svg
                    viewBox="0 0 20 20"
                    className="w-4 h-4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M16.5 10a6.5 6.5 0 1 1-1.7-4.4" />
                    <path d="M16.5 3.8v3.1h-3.1" />
                  </svg>
                  <span className="text-[10px] font-bold leading-none">
                    Cycle
                  </span>
                </button>

                {/* Empty */}
                <button
                  type="button"
                  disabled={!canInteractPlay || busy}
                  aria-pressed={effectiveTool === EMPTY}
                  aria-label="Stamp empty dot (key 2 or right-click)"
                  title="Mark Empty (Key 2 or Right-Click cell)"
                  onClick={() => {
                    playMarkTap();
                    setSelectedTool(EMPTY);
                  }}
                  className={[
                    'relative min-h-[48px] rounded-xl border-2 border-b-4 flex flex-col items-center justify-center gap-0.5 transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer disabled:opacity-40 disabled:cursor-default',
                    effectiveTool === EMPTY
                      ? 'bg-sky-50 border-sky-500 text-sky-700 shadow-xs'
                      : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-700',
                  ].join(' ')}
                >
                  <EmptySocketToolIcon />
                  <span className="text-[10px] font-bold leading-none">
                    Empty
                  </span>
                </button>

                {/* Shared Mirror Capsule (Mirror / + Mirror \ share ONE remaining-quota badge) */}
                <div className="relative col-span-2 grid grid-cols-2 gap-1 p-0.5 -m-0.5 rounded-2xl bg-sky-100/60 border border-sky-200/70">
                  <QuotaCornerBadge
                    remaining={remainingMirrors}
                    tone="mirror"
                  />

                  {/* Mirror / */}
                  <button
                    type="button"
                    disabled={!canInteractPlay || busy}
                    aria-pressed={effectiveTool === SLASH}
                    aria-label="Stamp slash mirror (key 3)"
                    title="Mirror / (Key 3)"
                    onClick={() => {
                      playMarkTap();
                      setSelectedTool(SLASH);
                    }}
                    className={[
                      'min-h-[48px] rounded-xl border-2 border-b-4 flex flex-col items-center justify-center gap-0.5 transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer disabled:opacity-40 disabled:cursor-default',
                      effectiveTool === SLASH
                        ? 'bg-sky-50 border-sky-500 text-sky-700 shadow-xs'
                        : 'bg-white hover:bg-sky-50/70 border-slate-200 text-slate-700',
                    ].join(' ')}
                  >
                    <MirrorSvg
                      direction="slash"
                      uid="tool-slash"
                      className="w-5 h-5"
                    />
                    <span className="text-[10px] font-bold leading-none">
                      Mirror /
                    </span>
                  </button>

                  {/* Mirror \ */}
                  <button
                    type="button"
                    disabled={!canInteractPlay || busy}
                    aria-pressed={effectiveTool === BACK}
                    aria-label="Stamp backslash mirror (key 4)"
                    title="Mirror \ (Key 4)"
                    onClick={() => {
                      playMarkTap();
                      setSelectedTool(BACK);
                    }}
                    className={[
                      'min-h-[48px] rounded-xl border-2 border-b-4 flex flex-col items-center justify-center gap-0.5 transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer disabled:opacity-40 disabled:cursor-default',
                      effectiveTool === BACK
                        ? 'bg-sky-50 border-sky-500 text-sky-700 shadow-xs'
                        : 'bg-white hover:bg-sky-50/70 border-slate-200 text-slate-700',
                    ].join(' ')}
                  >
                    <MirrorSvg
                      direction="back"
                      uid="tool-back"
                      className="w-5 h-5"
                    />
                    <span className="text-[10px] font-bold leading-none">
                      Mirror \
                    </span>
                  </button>
                </div>

                {/* Absorb */}
                {data.a > 0 && (
                  <button
                    type="button"
                    disabled={!canInteractPlay || busy}
                    aria-pressed={effectiveTool === ABSORBER}
                    aria-label="Stamp absorber (key 5)"
                    title="Absorber Core (Key 5)"
                    onClick={() => {
                      playMarkTap();
                      setSelectedTool(ABSORBER);
                    }}
                    className={[
                      'relative min-h-[48px] rounded-xl border-2 border-b-4 flex flex-col items-center justify-center gap-0.5 transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer disabled:opacity-40 disabled:cursor-default',
                      effectiveTool === ABSORBER
                        ? 'bg-sky-50 border-sky-500 text-sky-700 shadow-xs'
                        : 'bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-700',
                    ].join(' ')}
                  >
                    <QuotaCornerBadge
                      remaining={remainingAbsorbers}
                      tone="absorber"
                    />
                    <AbsorberSvg uid="tool-abs" className="w-5 h-5" />
                    <span className="text-[10px] font-bold leading-none">
                      Absorb
                    </span>
                  </button>
                )}
              </div>

              {/* Row 2: Secondary Actions (Undo, Clear, Check) + Primary Submit */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!canInteractPlay || history.length === 0 || busy}
                  onClick={handleUndo}
                  title="Undo mark (Z or Ctrl+Z)"
                  className="min-h-[44px] px-2.5 sm:px-3 rounded-xl bg-slate-100 hover:bg-slate-200/80 border-2 border-slate-200 border-b-4 border-b-slate-300 text-slate-700 text-xs font-bold transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer disabled:opacity-40 disabled:cursor-default"
                >
                  Undo
                </button>
                <button
                  type="button"
                  disabled={
                    !canInteractPlay ||
                    marks.every((m) => m === UNKNOWN) ||
                    busy
                  }
                  onClick={handleClear}
                  className="min-h-[44px] px-2.5 sm:px-3 rounded-xl bg-slate-100 hover:bg-slate-200/80 border-2 border-slate-200 border-b-4 border-b-slate-300 text-slate-700 text-xs font-bold transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer disabled:opacity-40 disabled:cursor-default"
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={!canInteractPlay || busy}
                  onClick={handleCheckMarks}
                  title="Check Marks against fired probes (Key C · 0 penalty)"
                  className="min-h-[44px] px-2.5 sm:px-3 rounded-xl bg-sky-50 hover:bg-sky-100 border-2 border-sky-200 border-b-4 border-b-sky-300 text-sky-800 text-xs font-bold transition-transform active:translate-y-[2px] active:border-b-2 cursor-pointer disabled:opacity-40 disabled:cursor-default"
                >
                  Check
                </button>

                <button
                  type="button"
                  disabled={!canInteractPlay || !isExactPlacement || busy}
                  onClick={() => {
                    void handleSubmit();
                  }}
                  className={[
                    'flex-1 min-h-[44px] px-3 rounded-xl border-2 border-b-4 text-xs sm:text-sm tracking-wide transition-all active:translate-y-[2px] active:border-b-2 whitespace-nowrap',
                    isExactPlacement && canInteractPlay
                      ? 'bg-emerald-500 hover:bg-emerald-400 border-emerald-600 border-b-emerald-700 text-white font-bold shadow-sm cursor-pointer'
                      : 'bg-slate-200 border-slate-200 border-b-slate-300 text-slate-500 font-semibold cursor-default',
                  ].join(' ')}
                >
                  {submitLabel}
                </button>
              </div>
            </div>

            {/* Subtle Desktop Shortcuts + 2-Step Reveal Footer */}
            <div className="flex flex-col items-center gap-0.5">
              <div className="flex items-center justify-center min-h-[22px]">
                {!confirmReveal ? (
                  <button
                    type="button"
                    disabled={!canInteractPlay || busy}
                    onClick={() => setConfirmReveal(true)}
                    className="text-[11px] font-semibold text-slate-500 hover:text-rose-600 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default px-2 py-0.5"
                  >
                    Stuck? Reveal solution
                  </button>
                ) : (
                  <div className="flex items-center gap-2 bg-white/95 border border-rose-200 rounded-full px-3 py-1 shadow-xs">
                    <span className="text-[11px] font-semibold text-slate-700">
                      Reveal today&apos;s box?
                    </span>
                    <button
                      type="button"
                      disabled={!canInteractPlay || busy}
                      onClick={() => {
                        void handleGiveUp();
                      }}
                      className="rounded-full bg-rose-500 hover:bg-rose-600 text-white text-[11px] font-bold px-2.5 py-0.5 cursor-pointer"
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmReveal(false)}
                      className="rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold px-2.5 py-0.5 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
              <p className="hidden sm:block text-[10px] font-medium text-slate-500/90 text-center">
                Tap fired port to trace your marks · Right-click cell for Empty ·
                Keys 1–5, Z, C
              </p>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {/* Win / Reveal Summary Card */}
            <section className="rounded-3xl border border-slate-200 bg-white p-4 shadow-xl flex flex-col gap-3.5 text-[#0F172A]">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex flex-col">
                  <span
                    className={[
                      'text-sm font-black uppercase tracking-wider',
                      data.status === 'win'
                        ? 'text-emerald-600'
                        : 'text-[#1E3A66]',
                    ].join(' ')}
                  >
                    {data.status === 'win' ? 'Box Decoded!' : 'Box Revealed'}
                  </span>
                  <UtcMidnightCountdown />
                </div>

                {/* Selected vs All Paths Trace Overlay Toggle */}
                <div
                  className="inline-flex rounded-xl border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-bold"
                  role="group"
                  aria-label="Trace overlay mode"
                >
                  <button
                    type="button"
                    aria-pressed={revealTraceMode === 'selected'}
                    onClick={() => {
                      playMarkTap();
                      setRevealTraceMode('selected');
                    }}
                    className={[
                      'min-h-[36px] px-3 rounded-lg cursor-pointer transition-colors',
                      revealTraceMode === 'selected'
                        ? 'bg-white text-[#1E3A66] shadow-xs'
                        : 'text-slate-500 hover:text-slate-800',
                    ].join(' ')}
                  >
                    Selected
                  </button>
                  <button
                    type="button"
                    aria-pressed={revealTraceMode === 'all'}
                    onClick={() => {
                      playMarkTap();
                      setRevealTraceMode('all');
                    }}
                    className={[
                      'min-h-[36px] px-3 rounded-lg cursor-pointer transition-colors',
                      revealTraceMode === 'all'
                        ? 'bg-white text-[#1E3A66] shadow-xs'
                        : 'text-slate-500 hover:text-slate-800',
                    ].join(' ')}
                  >
                    All Paths
                  </button>
                </div>
              </div>

              {/* 4-column Stat Summary */}
              <div className="grid grid-cols-4 gap-2 text-center tabular-nums">
                <div className="rounded-2xl bg-slate-50 border border-slate-200/90 py-2 px-1">
                  <div className="text-[10px] font-extrabold text-slate-500">
                    SCORE
                  </div>
                  <div
                    className={[
                      'text-base font-black leading-tight mt-0.5',
                      data.status === 'win'
                        ? 'text-emerald-600'
                        : 'text-slate-400',
                    ].join(' ')}
                  >
                    {data.status === 'win' ? (data.score ?? data.pings) : '—'}
                  </div>
                </div>
                <div className="rounded-2xl bg-slate-50 border border-slate-200/90 py-2 px-1">
                  <div className="text-[10px] font-extrabold text-slate-500">
                    PAR
                  </div>
                  <div className="text-base font-black text-sky-600 leading-tight mt-0.5">
                    {data.par}
                  </div>
                </div>
                <div className="rounded-2xl bg-slate-50 border border-slate-200/90 py-2 px-1">
                  <div className="text-[10px] font-extrabold text-slate-500">
                    RANK
                  </div>
                  <div className="text-xs font-black text-[#1E3A66] leading-5 mt-0.5">
                    {data.status === 'win'
                      ? formatRankLabel(data.percentile, data.totalSolvers)
                      : '—'}
                  </div>
                </div>
                <div className="rounded-2xl bg-amber-50/70 border border-amber-200/80 py-2 px-1">
                  <div className="text-[10px] font-extrabold text-amber-700">
                    STREAK
                  </div>
                  <div className="text-base font-black text-amber-800 leading-tight mt-0.5">
                    {data.streak.cur}
                  </div>
                </div>
              </div>

              {/* Next Difficulty Level-Up CTA */}
              {nextTierSuggestion && (
                <button
                  type="button"
                  onClick={() => handleSwitchTier(nextTierSuggestion)}
                  className="w-full min-h-[44px] rounded-2xl bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 border-b-4 border-b-amber-700 active:translate-y-[2px] active:border-b-2 text-white font-extrabold text-xs sm:text-sm tracking-wide shadow-sm transition-transform cursor-pointer"
                >
                  {nextTierSuggestion === 'med'
                    ? 'Level Up: Play Daily Medium (4 Objects) →'
                    : 'Final Challenge: Play Daily Hard (5 Objects) →'}
                </button>
              )}

              {/* 3D Primary Share Actions */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={!data.shareText}
                  onClick={() => {
                    void handleCopyResult();
                  }}
                  className="min-h-[44px] rounded-2xl bg-sky-500 hover:bg-sky-400 border-2 border-sky-600 border-b-4 border-b-sky-700 active:translate-y-[2px] active:border-b-2 disabled:opacity-50 text-white font-bold text-xs sm:text-sm tracking-wide shadow-sm transition-transform cursor-pointer disabled:cursor-default"
                >
                  Copy Result
                </button>
                <button
                  type="button"
                  disabled={
                    busy ||
                    !data.shareText ||
                    !data.canPostToThread ||
                    data.shared
                  }
                  onClick={() => {
                    void handlePostToThread();
                  }}
                  className="min-h-[44px] rounded-2xl bg-emerald-500 hover:bg-emerald-400 border-2 border-emerald-600 border-b-4 border-b-emerald-700 active:translate-y-[2px] active:border-b-2 disabled:bg-slate-200 disabled:border-slate-300 disabled:text-slate-500 text-white font-bold text-xs sm:text-sm tracking-wide shadow-sm transition-transform cursor-pointer disabled:cursor-default"
                >
                  {data.shared ? 'Posted ✓' : 'Post to Thread'}
                </button>
              </div>

              {discussionUrl && (
                <button
                  type="button"
                  onClick={() => {
                    navigateTo(discussionUrl);
                  }}
                  className="w-full min-h-[42px] rounded-2xl bg-slate-50 hover:bg-sky-50 border-2 border-slate-200 border-b-4 border-b-slate-300 active:translate-y-[2px] active:border-b-2 text-[#1E3A66] font-bold text-xs tracking-wide transition-transform cursor-pointer"
                >
                  Open Daily Results Thread →
                </button>
              )}
            </section>

            {/* Today's Top Solvers Leaderboard */}
            {leaderboard && leaderboard.length > 0 && (
              <section className="rounded-3xl border border-slate-200 bg-white p-4 shadow-xl flex flex-col gap-2.5 text-[#0F172A]">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black uppercase tracking-wider text-[#1E3A66]">
                    Today&apos;s Top Solvers
                  </span>
                  <span className="text-[11px] font-semibold text-slate-500">
                    Top 5 · fewest pings
                  </span>
                </div>
                <div className="flex flex-col gap-1.5 text-xs tabular-nums">
                  {leaderboard.map((entry) => (
                    <div
                      key={`lb-${entry.rank}-${entry.username}`}
                      className={[
                        'flex items-center justify-between gap-2 rounded-2xl border px-3 py-2',
                        entry.isMe
                          ? 'border-sky-300 bg-sky-50 text-[#1E3A66]'
                          : 'border-slate-200/80 bg-slate-50 text-[#0F172A]',
                      ].join(' ')}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={[
                            'min-w-[28px] text-center rounded-full px-1.5 py-0.5 text-[11px] font-black shrink-0',
                            entry.rank === 1
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-slate-200/80 text-slate-600',
                          ].join(' ')}
                        >
                          #{entry.rank}
                        </span>
                        <span className="font-bold truncate">
                          u/{entry.username}
                        </span>
                        {entry.isMe && (
                          <span className="text-[10px] font-extrabold text-sky-700 bg-sky-100 px-1.5 py-0.5 rounded-full shrink-0">
                            you
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 font-mono font-extrabold text-[#1E3A66]">
                        {entry.score} {entry.score === 1 ? 'ping' : 'pings'}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {data.heatmap && (
              <CommunityHeatmapPanel
                heatmap={data.heatmap}
                layer={heatmapLayer}
                onChangeLayer={setHeatmapLayer}
                playerProbedPorts={playerProbedPorts}
              />
            )}
          </div>
        )}
      </div>

      {guideOpen && (
        <VisualGuideModal
          initialTab={guideInitialTab}
          onClose={() => setGuideOpen(false)}
        />
      )}
    </div>
  );
};

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <Game />
    </StrictMode>
  );
}
