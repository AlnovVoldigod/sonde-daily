import './index.css';

import { requestExpandedMode } from '@devvit/web/client';
import type { GameStatus, SplashResponse } from '../shared/api.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isGameStatus(value: unknown): value is GameStatus {
  return value === 'play' || value === 'win' || value === 'rev';
}

function isSplashResponse(value: unknown): value is SplashResponse {
  if (!isRecord(value)) return false;
  const userScore = value['userScore'];
  return (
    typeof value['date'] === 'string' &&
    typeof value['puzzleNumber'] === 'number' &&
    typeof value['weekday'] === 'string' &&
    typeof value['k'] === 'number' &&
    typeof value['a'] === 'number' &&
    typeof value['par'] === 'number' &&
    typeof value['totalSolvers'] === 'number' &&
    typeof value['authenticated'] === 'boolean' &&
    isGameStatus(value['userStatus']) &&
    (userScore === undefined || typeof userScore === 'number') &&
    typeof value['streakCur'] === 'number'
  );
}

function getCtaLabel(splash: SplashResponse): string {
  if (splash.userStatus === 'win') {
    return splash.userScore !== undefined
      ? `View Result (✓ ${splash.userScore} pings)`
      : 'View Result (✓)';
  }
  if (splash.userStatus === 'rev') {
    return 'View Solution & Heatmap';
  }
  return "Probe Today's Box";
}

function hydrateSplash(splash: SplashResponse): void {
  const numStr = String(splash.puzzleNumber).padStart(3, '0');

  const tagEl = document.getElementById('splash-tag');
  if (tagEl) {
    tagEl.textContent = `#${numStr} · ${splash.weekday}`;
  }

  const dateEl = document.getElementById('splash-date');
  if (dateEl) {
    dateEl.textContent = splash.date;
    dateEl.classList.remove('hidden');
  }

  const statsRowEl = document.getElementById('splash-stats-row');
  const metaPillEl = document.getElementById('splash-meta-pill');
  if (statsRowEl && metaPillEl) {
    metaPillEl.textContent = `Easy · Med · Hard · Par ${splash.par} · ${splash.totalSolvers} solved`;
    statsRowEl.classList.remove('hidden');
    statsRowEl.classList.add('flex');
  }

  const streakPillEl = document.getElementById('splash-streak-pill');
  if (streakPillEl && splash.streakCur > 0) {
    streakPillEl.textContent = `🔥 ${splash.streakCur}d`;
    streakPillEl.classList.remove('hidden');
  }

  const ctaEl = document.getElementById('splash-cta');
  if (ctaEl) {
    ctaEl.textContent = getCtaLabel(splash);
  }
}

function initSplash(): void {
  const ctaBtn = document.getElementById('splash-cta');
  if (ctaBtn) {
    ctaBtn.addEventListener('click', (event: MouseEvent) => {
      void requestExpandedMode(event, 'game');
    });
  }

  const fetchSplash = async (): Promise<void> => {
    try {
      const res = await fetch('/api/splash');
      if (!res.ok) return;
      const rawText = await res.text();
      if (!rawText) return;
      const parsed: unknown = JSON.parse(rawText);
      if (isSplashResponse(parsed)) {
        hydrateSplash(parsed);
      }
    } catch {
      // Graceful fallback to static bright layout when /api/splash is unavailable
    }
  };

  void fetchSplash();
}

initSplash();
