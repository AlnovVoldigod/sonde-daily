import { createHash } from 'node:crypto';
import {
  ABSORBER,
  BACK,
  CELL_COUNT,
  PORT_COUNT,
  SLASH,
  formatPortLabel,
  trace,
  type ObservableProbe,
} from '../shared/trace.ts';
import type { HeatmapData, HeatmapHighlight } from '../shared/api.ts';
import type { ResolvedPuzzle } from './puzzle.ts';

const SIM_AGENTS = 500;
const INFO_SAMPLES = 500;
const MAX_MODEL_CACHE_SIZE = 16;

type CachedHeatmapModel = {
  infoScores: number[];
  simOpeningNorm?: number[];
  simUsageNorm?: number[];
};

class SeededRng {
  private readonly seed: string;
  private counter = 0;
  private buf: Buffer = Buffer.alloc(0);
  private offset = 0;

  constructor(seed: string) {
    this.seed = seed;
  }

  private refill(): void {
    this.buf = createHash('sha256')
      .update(`${this.seed}:${this.counter}`)
      .digest();
    this.counter += 1;
    this.offset = 0;
  }

  nextUint32(): number {
    if (this.offset + 4 > this.buf.length) {
      this.refill();
    }
    const val = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return val;
  }

  nextFloat(): number {
    return this.nextUint32() / 4_294_967_296;
  }

  nextInt(maxExclusive: number): number {
    return this.nextUint32() % maxExclusive;
  }
}

function sampleRandomBoard(rng: SeededRng, k: number, a: number): Uint8Array {
  const board = new Uint8Array(CELL_COUNT);
  const indices: number[] = [];
  for (let i = 0; i < CELL_COUNT; i++) indices.push(i);
  for (let i = 0; i < k; i++) {
    const j = i + rng.nextInt(CELL_COUNT - i);
    const tmp = indices[i] ?? i;
    indices[i] = indices[j] ?? j;
    indices[j] = tmp;
  }
  for (let i = 0; i < k; i++) {
    const pos = indices[i] ?? 0;
    board[pos] = i < a ? ABSORBER : rng.nextInt(2) === 0 ? SLASH : BACK;
  }
  return board;
}

function outcomeKey(probe: ObservableProbe): number {
  if (probe.absorbed) return -probe.hops;
  return (probe.exit ?? 0) * 64 + probe.hops;
}

function softmax(logits: readonly number[]): number[] {
  let maxLogit = -Infinity;
  for (const v of logits) {
    if (Number.isFinite(v) && v > maxLogit) maxLogit = v;
  }
  if (!Number.isFinite(maxLogit)) {
    return new Array<number>(logits.length).fill(0);
  }
  const exps: number[] = [];
  let sum = 0;
  for (const v of logits) {
    const e = Number.isFinite(v) ? Math.exp(v - maxLogit) : 0;
    exps.push(e);
    sum += e;
  }
  if (sum <= 0) {
    return new Array<number>(logits.length).fill(0);
  }
  return exps.map((e) => e / sum);
}

function sampleCategorical(probs: readonly number[], u: number): number {
  let acc = 0;
  let lastPositive = 0;
  for (let i = 0; i < probs.length; i++) {
    const p = probs[i] ?? 0;
    if (p > 0) lastPositive = i;
    acc += p;
    if (u <= acc && p > 0) {
      return i;
    }
  }
  return lastPositive;
}

const modelCache = new Map<string, CachedHeatmapModel>();

function computeInfoScores(puzzle: ResolvedPuzzle): number[] {
  const rng = new SeededRng(`SONDE_HEATMAP_INFO_V1:${puzzle.stateScope}`);
  const sampleBoards: Uint8Array[] = [puzzle.board];
  for (let i = 0; i < INFO_SAMPLES; i++) {
    sampleBoards.push(sampleRandomBoard(rng, puzzle.k, puzzle.a));
  }

  const totalBoards = sampleBoards.length;
  const infoScores: number[] = [];
  for (let p = 0; p < PORT_COUNT; p++) {
    const freq = new Map<number, number>();
    for (let i = 0; i < totalBoards; i++) {
      const b = sampleBoards[i];
      if (!b) continue;
      const key = outcomeKey(trace(b, p));
      freq.set(key, (freq.get(key) ?? 0) + 1);
    }
    let entropy = 0;
    for (const cnt of freq.values()) {
      const prob = cnt / totalBoards;
      entropy -= prob * Math.log2(prob);
    }
    infoScores.push(Math.round(entropy * 100) / 100);
  }
  return infoScores;
}

function runColdStartSimulation(
  puzzle: ResolvedPuzzle,
  infoScores: readonly number[]
): { simOpeningNorm: number[]; simUsageNorm: number[] } {
  const rng = new SeededRng(`SONDE_HEATMAP_SIM_V1:${puzzle.stateScope}`);
  const freePorts = new Set<number>([puzzle.opening.port]);
  if (!puzzle.opening.absorbed && puzzle.opening.exit !== null) {
    freePorts.add(puzzle.opening.exit);
  }

  const openerLogits: number[] = [];
  const followLogits: number[] = [];
  for (let p = 0; p < PORT_COUNT; p++) {
    if (freePorts.has(p)) {
      openerLogits.push(-Infinity);
      followLogits.push(-Infinity);
      continue;
    }
    const edgePos = p % 5;
    const centerBias = 1.0 - Math.abs(edgePos - 2) * 0.38;
    const topLeftBias = p < 5 || p >= 15 ? 0.35 : 0;
    const noiseOpen = (rng.nextFloat() - 0.5) * 0.9;
    const noiseFollow = (rng.nextFloat() - 0.5) * 0.7;
    const info = infoScores[p] ?? 0;

    openerLogits.push(centerBias * 1.15 + topLeftBias + info * 0.15 + noiseOpen);
    followLogits.push(centerBias * 0.55 + info * 0.45 + noiseFollow);
  }

  const openerProbs = softmax(openerLogits);
  const simOpening = new Array<number>(PORT_COUNT).fill(0);
  const simUsage = new Array<number>(PORT_COUNT).fill(0);

  for (let agent = 0; agent < SIM_AGENTS; agent++) {
    const resolved = new Set<number>(freePorts);

    const firstPort = sampleCategorical(openerProbs, rng.nextFloat());
    simOpening[firstPort] = (simOpening[firstPort] ?? 0) + 1;
    simUsage[firstPort] = (simUsage[firstPort] ?? 0) + 1;
    resolved.add(firstPort);
    const firstRes = puzzle.signature[firstPort];
    if (firstRes && !firstRes.absorbed && firstRes.exit !== null) {
      resolved.add(firstRes.exit);
    }

    const extraPings = Math.max(1, Math.min(10, puzzle.ep + rng.nextInt(3)));
    for (let step = 0; step < extraPings; step++) {
      const maskedLogits = followLogits.map((v, p) =>
        resolved.has(p) ? -Infinity : v
      );
      if (maskedLogits.every((v) => !Number.isFinite(v))) break;
      const stepProbs = softmax(maskedLogits);
      const nextPort = sampleCategorical(stepProbs, rng.nextFloat());
      if (resolved.has(nextPort)) break;
      simUsage[nextPort] = (simUsage[nextPort] ?? 0) + 1;
      resolved.add(nextPort);
      const stepRes = puzzle.signature[nextPort];
      if (stepRes && !stepRes.absorbed && stepRes.exit !== null) {
        resolved.add(stepRes.exit);
      }
    }
  }

  return {
    simOpeningNorm: simOpening.map((c) => c / SIM_AGENTS),
    simUsageNorm: simUsage.map((c) => c / SIM_AGENTS),
  };
}

function getHeatmapModel(
  puzzle: ResolvedPuzzle,
  needSimulation: boolean
): CachedHeatmapModel {
  let entry = modelCache.get(puzzle.stateScope);
  if (!entry) {
    entry = { infoScores: computeInfoScores(puzzle) };
    if (modelCache.size >= MAX_MODEL_CACHE_SIZE) {
      const oldestKey = modelCache.keys().next().value;
      if (oldestKey !== undefined) {
        modelCache.delete(oldestKey);
      }
    }
    modelCache.set(puzzle.stateScope, entry);
  }

  if (needSimulation && (!entry.simOpeningNorm || !entry.simUsageNorm)) {
    const sim = runColdStartSimulation(puzzle, entry.infoScores);
    entry.simOpeningNorm = sim.simOpeningNorm;
    entry.simUsageNorm = sim.simUsageNorm;
  }

  return entry;
}

export function clearHeatmapCacheForTests(): void {
  modelCache.clear();
}

export function hasSimulatedHeatmapCached(date: string): boolean {
  const entry = modelCache.get(date);
  return Boolean(entry?.simOpeningNorm && entry?.simUsageNorm);
}

export function buildCommunityHeatmap(
  puzzle: ResolvedPuzzle,
  openingCounts: readonly number[],
  uniqueCounts: readonly number[]
): HeatmapData {
  let totalPlayers = 0;
  for (let p = 0; p < PORT_COUNT; p++) {
    totalPlayers += openingCounts[p] ?? 0;
  }

  const needSimulation = totalPlayers < 50;
  const model = getHeatmapModel(puzzle, needSimulation);

  let weight: number;
  let sourceLabel: string;
  if (totalPlayers < 20) {
    weight = 0;
    sourceLabel = `Lab simulation · n=${SIM_AGENTS}`;
  } else if (totalPlayers < 50) {
    weight = (totalPlayers - 20) / 30;
    sourceLabel = `Blended lab + community · ${totalPlayers} players`;
  } else {
    weight = 1;
    sourceLabel = `Community · ${totalPlayers} players`;
  }

  const openingPct: number[] = [];
  const usagePct: number[] = [];

  for (let p = 0; p < PORT_COUNT; p++) {
    const simO = needSimulation ? (model.simOpeningNorm?.[p] ?? 0) : 0;
    const simU = needSimulation ? (model.simUsageNorm?.[p] ?? 0) : 0;
    const realO =
      totalPlayers > 0 ? (openingCounts[p] ?? 0) / totalPlayers : 0;
    const realU =
      totalPlayers > 0
        ? Math.min(1, (uniqueCounts[p] ?? 0) / totalPlayers)
        : 0;

    const blendedO = (1 - weight) * simO + weight * realO;
    const blendedU = (1 - weight) * simU + weight * realU;

    openingPct.push(Math.round(blendedO * 1000) / 10);
    usagePct.push(Math.round(blendedU * 1000) / 10);
  }

  const freePorts = new Set<number>([puzzle.opening.port]);
  if (!puzzle.opening.absorbed && puzzle.opening.exit !== null) {
    freePorts.add(puzzle.opening.exit);
  }

  const eligiblePorts: number[] = [];
  for (let p = 0; p < PORT_COUNT; p++) {
    if (!freePorts.has(p)) eligiblePorts.push(p);
  }

  const sortedInfos = eligiblePorts
    .map((p) => model.infoScores[p] ?? 0)
    .sort((a, b) => a - b);
  const medianInfo = sortedInfos[Math.floor(sortedInfos.length / 2)] ?? 0;

  // Effective ray usage accounts for reversible partner ports so exit partners of heavily probed rays are not false blindspots
  const effectiveRayUsage = (port: number): number => {
    const own = usagePct[port] ?? 0;
    const sig = puzzle.signature[port];
    if (sig && !sig.absorbed && sig.exit !== null) {
      const partnerUsage = usagePct[sig.exit] ?? 0;
      return Math.min(100, Math.max(own, partnerUsage));
    }
    return own;
  };

  // Blindspot (★): among high-info ports (>= medianInfo), pick the one with lowest effective ray usage
  let blindspot: HeatmapHighlight | null = null;
  let bestBlindPort = -1;
  let bestBlindUsage = Infinity;
  let bestBlindInfo = -1;

  for (const p of eligiblePorts) {
    const info = model.infoScores[p] ?? 0;
    const rayUsage = effectiveRayUsage(p);
    if (info < medianInfo) continue;
    if (
      rayUsage < bestBlindUsage - 1e-6 ||
      (Math.abs(rayUsage - bestBlindUsage) <= 1e-6 && info > bestBlindInfo)
    ) {
      bestBlindUsage = rayUsage;
      bestBlindInfo = info;
      bestBlindPort = p;
    }
  }
  if (bestBlindPort >= 0) {
    const pct = Math.round(bestBlindUsage);
    const label = formatPortLabel(bestBlindPort);
    const note =
      pct <= 25
        ? `Only ${pct}% probed ${label} — high split value.`
        : `${label} was under-used relative to its split power (${pct}%).`;
    blindspot = {
      port: bestBlindPort,
      pct,
      note,
    };
  }

  // Trap opener (⚠): strictly require info <= medianInfo && openingPct > 0 (return null if none > 0)
  let trapOpener: HeatmapHighlight | null = null;
  let bestTrapPort = -1;
  let bestTrapOpen = 0;
  let bestTrapInfo = Infinity;

  for (const p of eligiblePorts) {
    if (p === bestBlindPort) continue;
    const info = model.infoScores[p] ?? 0;
    const open = openingPct[p] ?? 0;
    if (info > medianInfo || open <= 0) continue;
    if (
      open > bestTrapOpen + 1e-6 ||
      (Math.abs(open - bestTrapOpen) <= 1e-6 && info < bestTrapInfo)
    ) {
      bestTrapOpen = open;
      bestTrapInfo = info;
      bestTrapPort = p;
    }
  }

  if (bestTrapPort >= 0 && bestTrapOpen > 0) {
    const pct = Math.round(bestTrapOpen);
    const label = formatPortLabel(bestTrapPort);
    trapOpener = {
      port: bestTrapPort,
      pct,
      note: `${pct}% opened at ${label}, but it yields low information gain.`,
    };
  }

  return {
    openingCounts: [...openingCounts],
    uniqueCounts: [...uniqueCounts],
    totalPlayers,
    openingPct,
    usagePct,
    infoScores: [...model.infoScores],
    sourceLabel,
    blindspot,
    trapOpener,
  };
}
