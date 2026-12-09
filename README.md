# SONDE (`sonde-daily`)

**SONDE** is a daily 5×5 optical/acoustic probe deduction game built natively for Reddit on **Devvit Web** (`splash.html` + `game.html` + Hono serverless backend + Redis), styled as a bright, tactile 3D laboratory instrument.

Each day at `00:00 UTC`, every subreddit receives the same mathematically verified, uniquely solvable 5×5 "Mystery Vault" containing **K** hidden elements across a Monday–Sunday difficulty curve (**Easy** K=3, **Medium** K=4, **Hard** K=5):
- **`/` Mirror**: deflects beams by 90° (`(dr, dc) → (-dc, -dr)`).
- **`\` Mirror**: deflects beams by 90° (`(dr, dc) → (dc, dr)`).
- **`●` Absorber Core**: captures the beam inside the vault (`×` + hops).

## How to Play
1. **Ultra-Light Inline Feed Preview (`splash.html`):** Built in vanilla TypeScript (zero React, ~1.7 KB JS) so Reddit feed scrolling stays silky smooth (`touch-action: pan-y`). Displays today's puzzle number (`#NNN`), difficulty, mirror/absorber split, `Par`, live solver count, streak, and a looping 2.5s CSS/SVG optical probe showcase.
2. **Instant Onboarding + 15-Second 3×3 Warm-Up:** Every daily box starts with one free pre-fired **Opening Probe (`A`)** so players immediately see entry/exit pairing and **Time-of-Flight (hops)**. New players can tap **`15s 3×3 Warm-Up`** (or **`?`** anytime) to solve an interactive 1-mirror mini-vault in seconds.
3. **Fire Probes from 20 Tactile Edge Ports:** Tap any white 3D edge port (`Top-1..5`, `Right-1..5`, `Bottom-1..5`, `Left-1..5`) to shoot a pulse into the deep-indigo 5×5 vault. The server returns `{ exit, hops, absorbed }` without revealing the internal path. Reversibility pairs entry and exit ports automatically in unique Okabe-Ito color-blind-friendly 3D badges (`A`–`J` + hops) with zero extra ping cost.
4. **Mark Hypotheses & Preview Your Own Rays:** Place `Empty (·)`, `Mirror /`, `Mirror \`, or `Absorb (●)` tiles using the floating bottom dock (or desktop right-click = `Empty`, keyboard shortcuts `1–5`, `Z`/`Ctrl+Z`, `C`, `Enter`, `M`, `?`). Draft marks persist silently in Redis (`POST /api/draft`) so collapsing or reloading on mobile never loses your work. Tap any fired port to render a live **Draft Ray Preview** tracing through your own marks (zero server spoilers).
5. **Free Check Marks (0 Penalty):** Tap **Check** anytime to validate your marks against all fired probes and highlight conflicting ports in bright coral before spending one of your 3 Submit tries.
6. **Submit Solution:** Once your placed count matches the exact mirror/absorber quota, **Submit Solution** lights up in emerald. Wrong guesses add `+3` penalty pings (max 3 tries) and automatically highlight conflicting ports.
7. **Reveal, Community Probe Heatmap & Reddit-Native Sharing:** Winning (or revealing) triggers a 600ms fog-sweep reveal (with pure CSS micro-confetti on win), **Selected / All Paths** beam overlay, **Community Probe Heatmap** (`★ Blindspot` & `⚠ Trap` using human-readable port labels + transparent cold-start lab blending), **Today's Top Solvers** leaderboard (protected against 0-ping spoilers), UTC midnight countdown, Reddit-Markdown-safe **Copy Result** / **Post to Thread** into the stickied **Daily Results Thread**, and non-destructive **Auto User Flair** (`🔬 Par+ ×N · 🔥S`).

## Architecture
- `src/shared/`: Pure deterministic ray-tracing, human-readable port labels, & partial-board conflict checking (`trace.ts`), spoiler-free Reddit-Markdown code-block share formatter (`share.ts`), and typed client/server API contracts (`api.ts`).
- `tools/gen-bank.ts`: Offline deterministic 1,095-day (`2026-12-01` to `2029-11-29`) generator and exact ray-driven DFS uniqueness verifier (`countSolutions === 1`) with 90-day $D_4$ symmetry deduplication and CEGIS entropy-par calibration.
- `src/server/`: Hono API endpoints (`/api/splash`, `/api/init`, `/api/probe`, `/api/draft`, `/api/submit`, `/api/giveup`, `/api/share`), server-only puzzle bank (`bank.ts`), 3-layer community heatmap & honest cold-start blending (`heatmap.ts`), Redis persistence & tokenized locks, idempotent daily post + stickied Daily Results Thread creation (`core/post.ts`), and daily UTC `00:00` cron scheduler.
- `src/client/`: Zero-React vanilla TypeScript feed preview (`splash.html` + `splash.ts`), Bright Tactile Instrument React game UI (`game.html` + `game.tsx`), pure CSS micro-animations (`index.css`), and pure Web Audio API "Tactile Glass & Marimba" SFX + optional calm generative ambient music (`audio.ts` — zero external audio assets).

## Privacy & Data Minimization
- **Zero External Domains & Zero External Assets:** All client and server logic runs strictly inside Reddit's Devvit sandbox with zero external HTTP calls (`permissions.http` disabled), zero external fonts/CDNs, and zero `localStorage`/`window.alert`/`window.location` usage.
- **Subreddit-Scoped Storage:** Game states, draft marks, daily histograms, heatmaps, leaderboards, and streaks are stored solely in Devvit's isolated per-subreddit Redis with automatic TTL expiration (`21d` player puzzle state & drafts, `90d` daily aggregates/leaderboard, `365d` streak & post metadata).
- **Read-Only Logged-Out Previews:** Unauthenticated visitors receive read-only previews with zero Redis writes (plus client-side access to the 3×3 Warm-Up sandbox).

## Local Commands
Run inside the project root:
- `npm run gen:bank` — Regenerate the verified 1,095-day server puzzle bank (`src/server/bank.ts`).
- `npm run test:unit` — Run 16 unit & E2E integration tests (`node --test`).
- `npm run test:types` — Run TypeScript strict project build check (`tsc --build`).
- `npm run lint` — Run ESLint across `src/`.
- `npm run build` — Build client and server bundles (`vite build`).
- `npm run dev` — Start Devvit playtest in your test subreddit (`devvit playtest`).
- `npm run deploy` — Run unit tests, type-check, lint, and upload private app (`devvit upload`).

> **Hackathon Compliance Note:** Do **not** run `npm run launch` (`devvit publish`) during Reddit's Game of the Day Hackathon 2026. Keep the app uploaded privately via `npm run deploy` and installed on your public demo subreddit for judging.
