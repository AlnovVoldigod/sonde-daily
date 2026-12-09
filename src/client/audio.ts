// Pure Web Audio API "Tactile Glass & Marimba" SFX + optional generative Lab Ambient Loop.
// Zero external audio assets — 100% Devvit Web compliant.

let audioCtx: AudioContext | null = null;
let muted = false;
let musicEnabled = false;
let musicTimerId: number | null = null;
let musicStep = 0;

// C major pentatonic notes across 2 warm octaves (Hz)
const PENTATONIC_HZ = [
  1046.5, // C6 (1 hop - brightest)
  880.0, // A5
  783.99, // G5
  659.25, // E5
  587.33, // D5
  523.25, // C5
  440.0, // A4
  392.0, // G4
  329.63, // E4
  293.66, // D4
  261.63, // C4 (long hops - deepest)
] as const;

// Calm 4-chord ambient progression (Cmaj7 -> Am7 -> Fmaj7 -> G6)
const AMBIENT_CHORDS: readonly (readonly number[])[] = [
  [261.63, 329.63, 392.0, 493.88],
  [220.0, 261.63, 329.63, 392.0],
  [174.61, 220.0, 261.63, 329.63],
  [196.0, 246.94, 293.66, 329.63],
];

const AMBIENT_DROPLETS = [523.25, 659.25, 587.33, 783.99, 659.25, 440.0] as const;

export function isReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function isAudioMuted(): boolean {
  return muted;
}

export function isMusicEnabled(): boolean {
  return musicEnabled;
}

function getContext(): AudioContext | null {
  if (muted || typeof window === 'undefined') return null;
  if (audioCtx) {
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume().catch(() => {
        // Ignore browser autoplay restrictions
      });
    }
    return audioCtx.state === 'closed' ? null : audioCtx;
  }

  const Ctor = window.AudioContext;
  if (typeof Ctor !== 'function') return null;

  try {
    audioCtx = new Ctor();
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume().catch(() => {
        // Ignore browser autoplay restrictions
      });
    }
    return audioCtx;
  } catch {
    return null;
  }
}

function playFilteredTone(opts: {
  startFreq: number;
  endFreq?: number;
  durationSec: number;
  type: OscillatorType;
  gainPeak: number;
  attackSec?: number;
  delaySec?: number;
  cutoffHz?: number;
}): void {
  const ctx = getContext();
  if (!ctx) return;

  try {
    const now = ctx.currentTime + (opts.delaySec ?? 0);
    const attack = opts.attackSec ?? 0.008;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = opts.type;
    osc.frequency.setValueAtTime(opts.startFreq, now);
    if (opts.endFreq !== undefined && opts.endFreq !== opts.startFreq) {
      osc.frequency.exponentialRampToValueAtTime(
        Math.max(24, opts.endFreq),
        now + opts.durationSec
      );
    }

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(opts.cutoffHz ?? 2600, now);
    filter.Q.setValueAtTime(0.8, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(opts.gainPeak, now + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + opts.durationSec);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + opts.durationSec + 0.03);
  } catch {
    // Audio playback is strictly optional
  }
}

function playAmbientBeat(): void {
  if (!musicEnabled || muted) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  const ctx = getContext();
  if (!ctx || ctx.state !== 'running') return;

  const barIndex = Math.floor(musicStep / 2) % AMBIENT_CHORDS.length;
  const isDownbeat = musicStep % 2 === 0;
  const chord = AMBIENT_CHORDS[barIndex];

  if (isDownbeat && chord) {
    // Warm soft pad chord every 2 beats (~3.6s)
    for (let i = 0; i < chord.length; i++) {
      const freq = chord[i];
      if (freq === undefined) continue;
      playFilteredTone({
        startFreq: freq,
        durationSec: 3.1,
        type: i === 0 ? 'sine' : 'triangle',
        gainPeak: i === 0 ? 0.016 : 0.009,
        attackSec: 0.45,
        cutoffHz: 780,
      });
    }
  } else {
    // Sparse gentle pentatonic droplet on off-beats
    const note = AMBIENT_DROPLETS[musicStep % AMBIENT_DROPLETS.length];
    if (note !== undefined) {
      playFilteredTone({
        startFreq: note,
        durationSec: 0.9,
        type: 'sine',
        gainPeak: 0.014,
        attackSec: 0.03,
        cutoffHz: 1400,
      });
    }
  }

  musicStep = (musicStep + 1) % 64;
}

export function stopAmbientMusic(): void {
  if (musicTimerId !== null && typeof window !== 'undefined') {
    window.clearInterval(musicTimerId);
    musicTimerId = null;
  }
}

export function setMusicEnabled(enabled: boolean): void {
  musicEnabled = enabled;
  stopAmbientMusic();
  if (enabled && !muted && typeof window !== 'undefined') {
    // Ensure context initializes on user gesture and play gentle opening pad
    const ctx = getContext();
    if (ctx) {
      playAmbientBeat();
      musicTimerId = window.setInterval(playAmbientBeat, 1800);
    }
  }
}

export function setAudioMuted(nextMuted: boolean): void {
  muted = nextMuted;
  if (nextMuted) {
    stopAmbientMusic();
  } else if (musicEnabled && typeof window !== 'undefined') {
    setMusicEnabled(true);
  }
}

export function triggerHaptic(durationMs = 10): void {
  if (muted || isReducedMotion()) return;
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(durationMs);
    } catch {
      // Ignore unsupported haptic environments
    }
  }
}

export function playProbeFire(): void {
  triggerHaptic(10);
  // Crisp rising sonar pluck + subtle octave shimmer
  playFilteredTone({
    startFreq: 392,
    endFreq: 587.33,
    durationSec: 0.075,
    type: 'sine',
    gainPeak: 0.08,
    cutoffHz: 2800,
  });
  playFilteredTone({
    startFreq: 783.99,
    endFreq: 1174.66,
    durationSec: 0.055,
    type: 'triangle',
    gainPeak: 0.025,
    cutoffHz: 2400,
  });
}

export function playProbeExit(hops: number): void {
  const clampedIdx = Math.max(
    0,
    Math.min(PENTATONIC_HZ.length - 1, Math.floor((hops - 1) / 2))
  );
  const baseFreq = PENTATONIC_HZ[clampedIdx] ?? 523.25;
  // Warm glass-marimba chime on C major pentatonic scale
  playFilteredTone({
    startFreq: baseFreq,
    durationSec: 0.22,
    type: 'triangle',
    gainPeak: 0.095,
    attackSec: 0.006,
    cutoffHz: 3000,
  });
  playFilteredTone({
    startFreq: baseFreq * 2,
    durationSec: 0.12,
    type: 'sine',
    gainPeak: 0.032,
    attackSec: 0.004,
    cutoffHz: 3600,
  });
}

export function playAbsorbed(): void {
  // Deep warm damped thud (no harsh sawtooth)
  playFilteredTone({
    startFreq: 148,
    endFreq: 56,
    durationSec: 0.19,
    type: 'triangle',
    gainPeak: 0.1,
    attackSec: 0.006,
    cutoffHz: 520,
  });
  playFilteredTone({
    startFreq: 98,
    endFreq: 48,
    durationSec: 0.16,
    type: 'sine',
    gainPeak: 0.07,
    attackSec: 0.008,
    cutoffHz: 320,
  });
}

export function playMarkTap(): void {
  triggerHaptic(7);
  // Subtle ceramic instrument click
  playFilteredTone({
    startFreq: 540,
    endFreq: 480,
    durationSec: 0.035,
    type: 'sine',
    gainPeak: 0.045,
    attackSec: 0.004,
    cutoffHz: 2200,
  });
}

export function playCellMarkSound(cellValue: number): void {
  triggerHaptic(8);
  if (cellValue === 1) {
    // SLASH '/': bright upward glass chime
    playFilteredTone({
      startFreq: 587.33,
      endFreq: 698.46,
      durationSec: 0.055,
      type: 'triangle',
      gainPeak: 0.055,
      cutoffHz: 2800,
    });
  } else if (cellValue === 2) {
    // BACK '\': crisp downward glass chime
    playFilteredTone({
      startFreq: 659.25,
      endFreq: 523.25,
      durationSec: 0.055,
      type: 'triangle',
      gainPeak: 0.055,
      cutoffHz: 2800,
    });
  } else if (cellValue === 3) {
    // ABSORBER: tactile hollow low pop
    playFilteredTone({
      startFreq: 240,
      endFreq: 150,
      durationSec: 0.065,
      type: 'triangle',
      gainPeak: 0.07,
      cutoffHz: 900,
    });
  } else if (cellValue === 0) {
    // EMPTY dot: soft muted wooden tick
    playFilteredTone({
      startFreq: 420,
      endFreq: 390,
      durationSec: 0.025,
      type: 'sine',
      gainPeak: 0.035,
      cutoffHz: 1500,
    });
  } else {
    // UNKNOWN (erase): soft brush down
    playFilteredTone({
      startFreq: 360,
      endFreq: 250,
      durationSec: 0.035,
      type: 'sine',
      gainPeak: 0.032,
      cutoffHz: 1200,
    });
  }
}

export function playUndo(): void {
  triggerHaptic(6);
  playFilteredTone({
    startFreq: 440,
    endFreq: 329.63,
    durationSec: 0.055,
    type: 'sine',
    gainPeak: 0.042,
    cutoffHz: 1800,
  });
}

export function playSubmitReady(): void {
  // Subtle joyful harmonic bloom when placement hits exact K/K
  playFilteredTone({
    startFreq: 523.25,
    durationSec: 0.14,
    type: 'sine',
    gainPeak: 0.048,
    delaySec: 0,
    cutoffHz: 2600,
  });
  playFilteredTone({
    startFreq: 659.25,
    durationSec: 0.18,
    type: 'triangle',
    gainPeak: 0.042,
    delaySec: 0.045,
    cutoffHz: 2800,
  });
}

export function playCheckOk(): void {
  triggerHaptic(8);
  playFilteredTone({
    startFreq: 587.33,
    durationSec: 0.09,
    type: 'triangle',
    gainPeak: 0.06,
    delaySec: 0,
    cutoffHz: 2600,
  });
  playFilteredTone({
    startFreq: 880,
    durationSec: 0.14,
    type: 'triangle',
    gainPeak: 0.065,
    delaySec: 0.065,
    cutoffHz: 3000,
  });
}

export function playWin(): void {
  triggerHaptic(16);
  // Warm celebratory Cmaj9 marimba arpeggio
  const notes = [523.25, 659.25, 783.99, 987.77, 1174.66];
  notes.forEach((freq, idx) => {
    playFilteredTone({
      startFreq: freq,
      durationSec: idx === notes.length - 1 ? 0.45 : 0.2,
      type: 'triangle',
      gainPeak: idx === notes.length - 1 ? 0.1 : 0.08,
      delaySec: idx * 0.075,
      cutoffHz: 3400,
    });
  });
}

export function playError(): void {
  triggerHaptic(14);
  // Warm muted woodblock double-knock (clear yet pleasant)
  playFilteredTone({
    startFreq: 220,
    endFreq: 175,
    durationSec: 0.1,
    type: 'triangle',
    gainPeak: 0.075,
    delaySec: 0,
    cutoffHz: 750,
  });
  playFilteredTone({
    startFreq: 175,
    endFreq: 138,
    durationSec: 0.13,
    type: 'triangle',
    gainPeak: 0.07,
    delaySec: 0.09,
    cutoffHz: 650,
  });
}
