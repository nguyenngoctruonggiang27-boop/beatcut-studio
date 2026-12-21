import type {
  AiMusicDirection,
  BeatChoreography,
  BeatDensity,
  BpmBeatGridResult,
  CutSegment,
  DualDropCandidate,
  FullTrackDualAnalysis,
  TimeInterval,
} from "./types";

/** 2nd-order Butterworth biquad pass (low-pass or high-pass) to isolate 40-150Hz bass kicks. */
function biquadFilter(
  input: Float32Array,
  sampleRate: number,
  type: "lowpass" | "highpass",
  cutoffHz: number
): Float32Array {
  const out = new Float32Array(input.length);
  const fc = Math.max(15, Math.min(cutoffHz, sampleRate * 0.42));
  const w0 = (2 * Math.PI * fc) / sampleRate;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * 0.7071);

  const b0 = type === "lowpass" ? (1 - cosW) * 0.5 : (1 + cosW) * 0.5;
  const b1 = type === "lowpass" ? 1 - cosW : -(1 + cosW);
  const b2 = type === "lowpass" ? (1 - cosW) * 0.5 : (1 + cosW) * 0.5;
  const a0 = 1 + alpha;
  const a1 = -2 * cosW;
  const a2 = 1 - alpha;

  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = Number.isFinite(input[i]) ? input[i] : 0;
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

/** Isolate true 40-150Hz sub-bass & kick transient band. */
export function extractBassBandPCM(input: Float32Array, sampleRate: number): Float32Array {
  const hp = biquadFilter(input, sampleRate, "highpass", 40);
  return biquadFilter(hp, sampleRate, "lowpass", 150);
}

/** Isolate 200-2500Hz snare / clap / hi-hat / vocal transient band for multi-band peak picking. */
export function extractMidTransientPCM(input: Float32Array, sampleRate: number): Float32Array {
  const hp = biquadFilter(input, sampleRate, "highpass", 200);
  return biquadFilter(hp, sampleRate, "lowpass", Math.min(2500, sampleRate * 0.40));
}

function percentileSorted(sorted: Float32Array, q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
  return sorted[idx];
}

export interface KickEnvelopeData {
  effSr: number;
  dur: number;
  hopDt: number;
  nFrames: number;
  kickRms: Float32Array;
  kickRms40: Float32Array;
  midRms40: Float32Array;
  kickFlux: Float32Array;
  p95KickEnergy: number;
  p95Flux: number;
}

export function extractKickAndMidEnvelopes(mono: Float32Array, sampleRate: number): KickEnvelopeData | null {
  if (mono.length < 512) return null;
  const sr = Math.max(8000, sampleRate);
  const decim = Math.max(1, Math.floor(sr / 16000));
  let workMono: Float32Array;
  let effSr: number;
  if (decim > 1) {
    const outLen = Math.floor(mono.length / decim);
    workMono = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      let acc = 0;
      const base = i * decim;
      for (let k = 0; k < decim; k++) {
        const v = mono[base + k];
        acc += Number.isFinite(v) ? v : 0;
      }
      workMono[i] = acc / decim;
    }
    effSr = sr / decim;
  } else {
    workMono = mono;
    effSr = sr;
  }

  const dur = workMono.length / effSr;
  if (dur < 0.2) return null;

  // Narrowband 4th-order Butterworth cascade for sub-kick punch (38-110Hz)
  const hpKick = biquadFilter(workMono, effSr, "highpass", 38);
  const lpKick1 = biquadFilter(hpKick, effSr, "lowpass", 110);
  const kickBand = biquadFilter(lpKick1, effSr, "lowpass", 110);

  // Vocal / clap / snare band (300-3500Hz)
  const hpMid = biquadFilter(workMono, effSr, "highpass", 300);
  const midBand = biquadFilter(hpMid, effSr, "lowpass", Math.min(3500, effSr * 0.42));

  const hopLen = Math.max(64, Math.round(0.010 * effSr)); // 10ms resolution
  const win30 = Math.max(hopLen, Math.round(0.030 * effSr));
  const win40 = Math.max(hopLen, Math.round(0.040 * effSr));
  const hopDt = hopLen / effSr;
  const nFrames = Math.max(4, Math.floor((workMono.length - win40) / hopLen) + 1);

  const kickRms = new Float32Array(nFrames);
  const kickRms40 = new Float32Array(nFrames);
  const midRms40 = new Float32Array(nFrames);
  const kickFlux = new Float32Array(nFrames);

  for (let f = 0; f < nFrames; f++) {
    const s0 = f * hopLen;
    let sqK = 0;
    const e30 = Math.min(workMono.length, s0 + win30);
    for (let i = s0; i < e30; i++) {
      const v = kickBand[i];
      sqK += v * v;
    }
    kickRms[f] = Math.sqrt(sqK / Math.max(1, e30 - s0));

    let sqK40 = 0;
    let sqM40 = 0;
    const e40 = Math.min(workMono.length, s0 + win40);
    for (let i = s0; i < e40; i++) {
      const kb = kickBand[i];
      const mb = midBand[i];
      sqK40 += kb * kb;
      sqM40 += mb * mb;
    }
    kickRms40[f] = Math.sqrt(sqK40 / Math.max(1, e40 - s0));
    midRms40[f] = Math.sqrt(sqM40 / Math.max(1, e40 - s0));
  }

  for (let f = 2; f < nFrames; f++) {
    const prev = Math.min(kickRms[f - 1], kickRms[f - 2]);
    kickFlux[f] = Math.max(0, kickRms[f] - prev);
  }

  const p95KickEnergy = percentileSorted(Float32Array.from(kickRms).sort(), 0.95);
  const p95Flux = percentileSorted(Float32Array.from(kickFlux).sort(), 0.95);

  return { effSr, dur, hopDt, nFrames, kickRms, kickRms40, midRms40, kickFlux, p95KickEnergy, p95Flux };
}

/**
 * Detect PURE kick-drum transients ONLY (zero synthetic grid fill, zero vocal/clap/hi-hat false positives):
 * - 4th-order narrowband kick filter (38Hz-110Hz) vs mid vocal/snare band (300Hz-3500Hz)
 * - 3 anti-false-positive gates: Global Kick Floor (>=0.28*p95 & >=-32dBFS), Sub-to-Mid Ratio, Local Mean+1.35*Std
 */
export function detectPureKickTimes(
  mono: Float32Array,
  sampleRate: number,
  minSpacingSec = 0.26
): number[] {
  const env = extractKickAndMidEnvelopes(mono, sampleRate);
  if (!env) return [];
  const { dur, hopDt, nFrames, kickRms, kickRms40, midRms40, kickFlux, p95KickEnergy, p95Flux } = env;

  // Gate 1 silence check (-32 dBFS ~ 0.0251)
  if (p95KickEnergy < 0.025 || p95Flux <= 1e-6) return [];
  const globalFloor = Math.max(0.025, 0.28 * p95KickEnergy);

  const winHalf = Math.max(12, Math.round(0.60 / hopDt));
  const minGuard = 0.05;
  const maxGuard = dur - 0.05;

  const kicks: number[] = [];
  const scores: number[] = [];

  for (let f = 3; f < nFrames - 1; f++) {
    const t = f * hopDt;
    if (t < minGuard || t > maxGuard) continue;

    // Local flux peak check
    if (kickFlux[f] < kickFlux[f - 1] || kickFlux[f] <= kickFlux[f + 1]) continue;

    // Gate 1: Global Kick Floor (-32 dBFS & >= 28% p95KickEnergy)
    if (kickRms[f] < globalFloor) continue;

    // Gate 2: Sub-to-Mid Dominance Ratio (38-110Hz vs 300-3500Hz) + sharp transient punch
    if (kickRms40[f] < 0.25 * midRms40[f]) continue;
    const baselinePre = Math.min(kickRms[f - 1], kickRms[f - 2], kickRms[f - 3]);
    if (kickRms[f] - baselinePre < 0.14 * kickRms[f]) continue;

    // Gate 3: Local adaptive threshold (localMean + 1.35 * localStd)
    const a = Math.max(0, f - winHalf);
    const b = Math.min(nFrames - 1, f + winHalf);
    const cnt = Math.max(1, b - a + 1);
    let sum = 0;
    for (let k = a; k <= b; k++) sum += kickFlux[k];
    const mean = sum / cnt;
    let varSum = 0;
    for (let k = a; k <= b; k++) {
      const d = kickFlux[k] - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / cnt);
    const adaptiveThresh = Math.max(0.06 * p95Flux, mean + 1.35 * std);
    if (kickFlux[f] <= adaptiveThresh) continue;

    const tRounded = Number(t.toFixed(3));
    if (kicks.length === 0 || tRounded - kicks[kicks.length - 1] >= minSpacingSec) {
      kicks.push(tRounded);
      scores.push(kickFlux[f]);
    } else if (kickFlux[f] > scores[scores.length - 1]) {
      kicks[kicks.length - 1] = tRounded;
      scores[scores.length - 1] = kickFlux[f];
    }
  }

  return kicks;
}

export interface QuantizedKickGridOptions {
  dropTime: number;
  clipDurationSec: number;
  beatDensity?: BeatDensity;
  drumActiveRanges?: [number, number][];
  overrideBpm?: number;
  photo1Pace?: "slow" | "medium";
}

/**
 * Quantized 4/4 Kick Grid locked to dropTime (`grid[k] = dropTime + k * step`):
 * - Autocorrelation on 38-110Hz post-drop Kick energy (anti-half-tempo fold 0.38..0.56s)
 * - Musical Bar Gating (+-75ms real kick check) + 3-beat hysteresis bridge (fixes uneven missed beats)
 * - Suppresses isolated blips in drumless intros/breakdowns (0 kicks there!)
 * - Max +-18ms micro-snap to nearest true kick flux peak
 * - Emits slow 2-beat motionGridTimes[] (~0.85-1.05s) for calm Photo 1 drift
 */
function computeMonoRms(mono: Float32Array): number {
  if (mono.length === 0) return 0;
  let sumSq = 0;
  let count = 0;
  const stride = Math.max(1, Math.floor(mono.length / 20000));
  for (let i = 0; i < mono.length; i += stride) {
    const v = Number.isFinite(mono[i]) ? mono[i] : 0;
    sumSq += v * v;
    count++;
  }
  return Math.sqrt(sumSq / Math.max(1, count));
}

function detectFallbackEnergyBeats(
  mono: Float32Array,
  sampleRate: number,
  cutT: number,
  dur: number,
  step: number
): number[] {
  const sr = Math.max(8000, sampleRate);
  const frameLen = Math.max(64, Math.round(0.02 * sr));
  const frameDt = frameLen / sr;
  const maxSamples = Math.min(mono.length, Math.ceil(dur * sr));
  const nFrames = Math.floor(maxSamples / frameLen);
  if (nFrames < 6) return [];

  const rmsEnv = new Float32Array(nFrames);
  const fluxEnv = new Float32Array(nFrames);
  let maxRms = 1e-6;
  let maxFlux = 1e-6;
  for (let f = 0; f < nFrames; f++) {
    const s0 = f * frameLen;
    let sq = 0;
    for (let i = 0; i < frameLen; i++) {
      const v = Number.isFinite(mono[s0 + i]) ? mono[s0 + i] : 0;
      sq += v * v;
    }
    rmsEnv[f] = Math.sqrt(sq / frameLen);
    if (rmsEnv[f] > maxRms) maxRms = rmsEnv[f];
    if (f > 0) {
      fluxEnv[f] = Math.max(0, rmsEnv[f] - rmsEnv[f - 1]);
      if (fluxEnv[f] > maxFlux) maxFlux = fluxEnv[f];
    }
  }

  const beats: number[] = [];
  const minGap = 0.25;
  const winHalf = Math.max(6, Math.round(0.45 / frameDt));
  for (let f = 1; f < nFrames - 1; f++) {
    const t = f * frameDt;
    if (t < 0.05 || t > dur - 0.05) continue;
    if (fluxEnv[f] < fluxEnv[f - 1] || fluxEnv[f] <= fluxEnv[f + 1]) continue;
    if (rmsEnv[f] < 0.16 * maxRms) continue;
    let sum = 0;
    let cnt = 0;
    for (let k = Math.max(0, f - winHalf); k <= Math.min(nFrames - 1, f + winHalf); k++) {
      sum += fluxEnv[k];
      cnt++;
    }
    const localMean = sum / Math.max(1, cnt);
    if (fluxEnv[f] > Math.max(0.06 * maxFlux, localMean * 1.25)) {
      const tRound = Number(t.toFixed(3));
      if (beats.length === 0 || tRound - beats[beats.length - 1] >= minGap) {
        beats.push(tRound);
      }
    }
  }

  if (beats.length > 0) return beats;

  // Steady audible track with weak transients: anchor quantized grid points above RMS floor to cutT
  const floor = Math.max(0.008, 0.25 * maxRms);
  const safeStep = Math.max(0.32, Math.min(0.62, step));
  const kStart = Math.ceil((0.05 - cutT) / safeStep);
  const kEnd = Math.floor((dur - 0.05 - cutT) / safeStep);
  for (let k = kStart; k <= kEnd; k++) {
    const gt = cutT + k * safeStep;
    if (gt < 0.05 || gt > dur - 0.05) continue;
    const f = Math.min(nFrames - 1, Math.max(0, Math.round(gt / frameDt)));
    if (rmsEnv[f] >= floor) {
      const tRound = Number(gt.toFixed(3));
      if (beats.length === 0 || tRound - beats[beats.length - 1] >= minGap) {
        beats.push(tRound);
      }
    }
  }
  return beats;
}

export function buildQuantizedKickGrid(
  mono: Float32Array,
  sampleRate: number,
  opts: QuantizedKickGridOptions
): { bpm: number; beatPeriodSec: number; kickTimes: number[]; motionGridTimes: number[] } {
  const dur = Math.max(1.0, opts.clipDurationSec);
  const cutT = Number(Math.max(0.4, Math.min(dur - 0.3, opts.dropTime)).toFixed(3));
  const beatDensity = opts.beatDensity ?? "1x";
  const env = extractKickAndMidEnvelopes(mono, sampleRate);

  let basePeriod = 0.468;
  if (opts.overrideBpm && opts.overrideBpm >= 65 && opts.overrideBpm <= 175) {
    basePeriod = 60 / opts.overrideBpm;
  } else if (env && env.p95Flux > 1e-6) {
    const startIdx = Math.min(env.nFrames - 4, Math.max(0, Math.floor(cutT / env.hopDt)));
    const useStart = env.nFrames - startIdx >= Math.round(2.5 / env.hopDt) ? startIdx : 0;
    const minLag = Math.max(4, Math.round((60 / 175) / env.hopDt));
    const maxLag = Math.min(env.nFrames - useStart - 4, Math.round((60 / 65) / env.hopDt));
    let bestScore = -Infinity;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let ac = 0;
      let cnt = 0;
      for (let f = useStart; f + lag < env.nFrames; f++) {
        ac += env.kickFlux[f] * env.kickFlux[f + lag];
        cnt++;
      }
      const candP = lag * env.hopDt;
      const candBpm = 60 / candP;
      const prior = 0.80 + 0.20 * Math.exp(-0.5 * Math.pow((candBpm - 128) / 36, 2));
      const sc = (cnt > 0 ? ac / cnt : 0) * prior;
      if (sc > bestScore) {
        bestScore = sc;
        basePeriod = candP;
      }
    }
  }

  while (basePeriod > 0.62) basePeriod *= 0.5;
  while (basePeriod < 0.38) basePeriod *= 2.0;
  basePeriod = Math.max(0.38, Math.min(0.56, basePeriod));
  const bpm = Math.round(60 / basePeriod);

  const step =
    beatDensity === "2x"
      ? Math.max(0.20, basePeriod * 0.5)
      : beatDensity === "0.5x"
        ? Math.min(1.10, basePeriod * 2.0)
        : basePeriod;

  // Photo 1 gentle 2-beat motion grid (~0.85s..1.05s per move, 1.5-beat when medium)
  const rawMotionStep = opts.photo1Pace === "medium" ? basePeriod * 1.5 : basePeriod * 2.0;
  const motionStep = Math.max(0.75, Math.min(1.08, rawMotionStep));
  const mRev: number[] = [];
  let cursor = cutT - motionStep;
  while (cursor >= 0.42) {
    mRev.push(Number(cursor.toFixed(3)));
    cursor -= motionStep;
  }
  const motionGridTimes = [0, ...mRev.reverse(), cutT];

  if (!env || env.p95KickEnergy < 0.025 || env.p95Flux <= 1e-6) {
    const fallbackKicks =
      computeMonoRms(mono) > 0.01 ? detectFallbackEnergyBeats(mono, sampleRate, cutT, dur, step) : [];
    return { bpm, beatPeriodSec: Number(step.toFixed(4)), kickTimes: fallbackKicks, motionGridTimes };
  }

  const { hopDt, nFrames, kickRms, kickRms40, midRms40, kickFlux, p95KickEnergy, p95Flux } = env;
  const globalFloor = Math.max(0.025, 0.28 * p95KickEnergy);

  const kStart = Math.ceil((0.05 - cutT) / step);
  const kEnd = Math.floor((dur - 0.05 - cutT) / step);
  const rawGrid: number[] = [];
  for (let k = kStart; k <= kEnd; k++) {
    const gt = cutT + k * step;
    if (gt >= 0.05 && gt <= dur - 0.05) rawGrid.push(gt);
  }
  if (rawGrid.length === 0) {
    return { bpm, beatPeriodSec: Number(step.toFixed(4)), kickTimes: [], motionGridTimes };
  }

  const ranges = opts.drumActiveRanges && opts.drumActiveRanges.length > 0 ? opts.drumActiveRanges : null;
  const isInAiRange = (t: number): boolean => {
    if (!ranges) return true;
    return ranges.some(([a, b]) => t >= a - 0.08 && t <= b + 0.08);
  };

  // Evaluate raw kick presence within +-75ms around each quantized grid beat
  const rawHasKick = rawGrid.map((gt) => {
    if (!isInAiRange(gt)) return false;
    const f0 = Math.max(2, Math.floor((gt - 0.075) / hopDt));
    const f1 = Math.min(nFrames - 1, Math.ceil((gt + 0.075) / hopDt));
    for (let f = f0; f <= f1; f++) {
      const basePre = f >= 3 ? Math.min(kickRms[f - 1], kickRms[f - 2], kickRms[f - 3]) : 0;
      if (
        kickRms[f] >= globalFloor &&
        kickRms40[f] >= 0.25 * midRms40[f] &&
        kickFlux[f] >= 0.06 * p95Flux &&
        kickRms[f] - basePre >= 0.12 * kickRms[f]
      ) {
        return true;
      }
    }
    return false;
  });

  // Pass 1: Bridge isolated 1-beat missing/weak hit inside active 4/4 kick runs
  const bridged = rawHasKick.map((has, i) => {
    if (has) return true;
    if (!isInAiRange(rawGrid[i])) return false;
    return i > 0 && i < rawHasKick.length - 1 && rawHasKick[i - 1] && rawHasKick[i + 1];
  });

  // Pass 2: Suppress isolated single false blips in drumless intros/breakdowns
  const gated = bridged.map((has, i) => {
    if (!has) return false;
    const nearDrop = Math.abs(rawGrid[i] - cutT) < 0.03;
    const hasLeft = i > 0 && bridged[i - 1];
    const hasRight = i < bridged.length - 1 && bridged[i + 1];
    return hasLeft || hasRight || nearDrop;
  });

  // Micro-snap +-18ms max to strongest kickFlux peak (keeps strict 4/4 timing)
  const maxSnapSec = 0.018;
  const kickTimes: number[] = [];
  for (let i = 0; i < rawGrid.length; i++) {
    if (!gated[i]) continue;
    const gt = rawGrid[i];
    const f0 = Math.max(2, Math.floor((gt - maxSnapSec) / hopDt));
    const f1 = Math.min(nFrames - 1, Math.ceil((gt + maxSnapSec) / hopDt));
    let bestT = gt;
    let bestFlux = 0.06 * p95Flux;
    for (let f = f0; f <= f1; f++) {
      if (kickRms[f] >= globalFloor * 0.7 && kickFlux[f] > bestFlux) {
        bestFlux = kickFlux[f];
        bestT = f * hopDt;
      }
    }
    const finalT = Number(Math.max(gt - maxSnapSec, Math.min(gt + maxSnapSec, bestT)).toFixed(3));
    if (kickTimes.length === 0 || finalT - kickTimes[kickTimes.length - 1] >= 0.16) {
      kickTimes.push(finalT);
    }
  }

  if (kickTimes.length === 0 && computeMonoRms(mono) > 0.01) {
    const fallbackKicks = detectFallbackEnergyBeats(mono, sampleRate, cutT, dur, step);
    return {
      bpm,
      beatPeriodSec: Number(step.toFixed(4)),
      kickTimes: fallbackKicks,
      motionGridTimes,
    };
  }

  return {
    bpm,
    beatPeriodSec: Number(step.toFixed(4)),
    kickTimes,
    motionGridTimes,
  };
}

/**
 * Analyzes mono PCM up to `maxDurationSec` (capped at 30s) using 40-150Hz Bass-Kick onset detection:
 * - `beatTimes`: true kick/bass transients (skips drumless ambient gaps, never fires robotic metronomes)
 * - `dropTime`: strongest pre->post bass-energy explosion inside 25%..70% of track
 */
export function analyzeBeatsAndDrop(
  mono: Float32Array,
  sampleRate: number,
  maxDurationSec = 15
): BeatChoreography {
  const sr = Math.max(8000, sampleRate);
  const rawDur = mono.length / sr;
  const durationSec = Number(
    Math.min(30, Math.max(1.0, maxDurationSec > 0 ? Math.min(rawDur, maxDurationSec) : rawDur)).toFixed(3)
  );

  const usedLen = Math.min(mono.length, Math.floor(durationSec * sr));
  if (usedLen < 512) {
    return {
      durationSec,
      beatTimes: [],
      dropTime: Number((durationSec * 0.42).toFixed(3)),
    };
  }

  const slice = mono.subarray(0, usedLen);
  const bass = extractBassBandPCM(slice, sr);

  const frameLen = Math.max(128, Math.round(0.020 * sr)); // 20ms precision grid
  const nFrames = Math.max(4, Math.floor(usedLen / frameLen));
  const frameDt = frameLen / sr;

  const fullEnv = new Float32Array(nFrames);
  const bassEnv = new Float32Array(nFrames);
  const bassFlux = new Float32Array(nFrames);

  let maxBass = 1e-6;
  let maxFull = 1e-6;
  let maxFlux = 1e-6;

  for (let f = 0; f < nFrames; f++) {
    const start = f * frameLen;
    let sqFull = 0;
    let sqBass = 0;
    for (let i = 0; i < frameLen; i++) {
      const v = Number.isFinite(slice[start + i]) ? slice[start + i] : 0;
      const b = bass[start + i];
      sqFull += v * v;
      sqBass += b * b;
    }
    fullEnv[f] = Math.sqrt(sqFull / frameLen);
    bassEnv[f] = Math.sqrt(sqBass / frameLen);
    if (fullEnv[f] > maxFull) maxFull = fullEnv[f];
    if (bassEnv[f] > maxBass) maxBass = bassEnv[f];
  }

  for (let f = 1; f < nFrames; f++) {
    const delta = Math.max(0, bassEnv[f] - bassEnv[f - 1]);
    // Weight transient jump by bass presence so vocal-only sections do not false-trigger
    const normalizedBass = bassEnv[f] / maxBass;
    bassFlux[f] = (delta / maxBass) * (0.4 + 0.6 * normalizedBass);
    if (bassFlux[f] > maxFlux) maxFlux = bassFlux[f];
  }

  // Adaptive local-window peak picking on 40-150Hz bass flux
  const winHalf = Math.max(8, Math.round(0.50 / frameDt)); // +-0.5s adaptive neighborhood
  const minSpacingSec = 0.30; // allows up to ~195 BPM / double kicks cleanly without jitter
  const startGuardSec = 0.55; // let 1st real kick after initial fade trigger
  const endGuardSec = Math.max(startGuardSec + 0.2, durationSec - 0.55);

  const beatTimes: number[] = [];
  const beatScores: number[] = [];

  if (maxFlux > 1e-5 && maxBass >= Math.max(1e-3, 0.04 * maxFull)) {
    for (let f = 1; f < nFrames - 1; f++) {
      const t = f * frameDt;
      if (t < startGuardSec || t > endGuardSec) continue;
      if (bassFlux[f] < bassFlux[f - 1] || bassFlux[f] <= bassFlux[f + 1]) continue;

      // Require real sub-bass kick energy (>= 14% of clip peak bass) and true transient step
      if (bassEnv[f] < 0.14 * maxBass) continue;
      if (bassEnv[f] - bassEnv[f - 1] < 0.12 * bassEnv[f]) continue;

      let localSum = 0;
      let cnt = 0;
      const w0 = Math.max(0, f - winHalf);
      const w1 = Math.min(nFrames - 1, f + winHalf);
      for (let k = w0; k <= w1; k++) {
        localSum += bassFlux[k];
        cnt++;
      }
      const localMean = localSum / Math.max(1, cnt);
      const threshold = Math.max(0.08 * maxFlux, localMean * 1.42);
      if (bassFlux[f] <= threshold) continue;

      const tRounded = Number(t.toFixed(3));
      if (beatTimes.length === 0 || tRounded - beatTimes[beatTimes.length - 1] >= minSpacingSec) {
        beatTimes.push(tRounded);
        beatScores.push(bassFlux[f]);
      } else if (bassFlux[f] > beatScores[beatScores.length - 1]) {
        beatTimes[beatTimes.length - 1] = tRounded;
        beatScores[beatScores.length - 1] = bassFlux[f];
      }
    }
  }

  // Locate strongest Drop moment inside 25%..70% of clipped duration (biggest pre->post bass surge)
  const dropMinSec = Math.max(0.85, durationSec * 0.25);
  const dropMaxSec = Math.max(dropMinSec + 0.3, durationSec * 0.70);
  const minDropIdx = Math.max(2, Math.floor(dropMinSec / frameDt));
  const maxDropIdx = Math.min(nFrames - 3, Math.ceil(dropMaxSec / frameDt));
  const jumpLook = Math.max(6, Math.round(0.60 / frameDt));

  let bestDropIdx = Math.round(((dropMinSec + dropMaxSec) * 0.5) / frameDt);
  let bestDropMetric = -Infinity;

  for (let f = minDropIdx; f <= maxDropIdx; f++) {
    let preSum = 0;
    let preCnt = 0;
    for (let k = Math.max(0, f - jumpLook); k < f; k++) {
      preSum += bassEnv[k] / maxBass;
      preCnt++;
    }
    let postSum = 0;
    let postCnt = 0;
    for (let k = f; k < Math.min(nFrames, f + jumpLook); k++) {
      postSum += 0.65 * (bassEnv[k] / maxBass) + 0.35 * (fullEnv[k] / maxFull);
      postCnt++;
    }
    const preMean = preSum / Math.max(1, preCnt);
    const postMean = postSum / Math.max(1, postCnt);
    const metric = (postMean - preMean * 0.70) + 0.75 * (bassFlux[f] / maxFlux);
    if (metric > bestDropMetric) {
      bestDropMetric = metric;
      bestDropIdx = f;
    }
  }

  let dropTime = Number(Math.max(dropMinSec, Math.min(dropMaxSec, bestDropIdx * frameDt)).toFixed(3));
  let bestDist = 0.20;
  for (const b of beatTimes) {
    if (b >= dropMinSec - 0.12 && b <= dropMaxSec + 0.12) {
      const d = Math.abs(b - dropTime);
      if (d <= bestDist) {
        bestDist = d;
        dropTime = b;
      }
    }
  }

  return { durationSec, beatTimes, dropTime };
}

export function formatMinSec(sec: number): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${mins}:${rem.toFixed(1).padStart(4, "0")}`;
}

/**
 * Pick tight real-music keyframes around `dropTime` using weighted Bass (0.65) + Mid Transient (0.35) onset flux
 * and strict anti-half-tempo folding (`0.36s - 0.56s` base 1x step, NEVER 1.5x-2x grouped on Photo 1).
 */
export function pickMusicKeyframes(
  rawBeats: number[],
  dropTime: number,
  clipDurationSec: number,
  onsetEnv?: Float32Array,
  frameDt = 0.02,
  windowOffsetSec = 0,
  beatDensity: BeatDensity = "1x"
): BpmBeatGridResult {
  const dur = Math.max(1.0, clipDurationSec);
  const cutT = Number(Math.max(0.4, Math.min(dur - 0.3, dropTime)).toFixed(3));
  const sortedRaw = [...rawBeats].sort((a, b) => a - b);

  // 1. Tempo estimation across 65..175 BPM, then mandatory anti-half-tempo fold into [0.36s, 0.56s]
  let basePeriod = 0.46; // ~130 BPM default fallback
  if (onsetEnv && onsetEnv.length > 40 && frameDt > 0.005) {
    const startIdx = Math.max(0, Math.floor(windowOffsetSec / frameDt));
    const endIdx = Math.min(onsetEnv.length, Math.ceil((windowOffsetSec + dur) / frameDt));
    const useStart = endIdx - startIdx >= Math.round(2.5 / frameDt) ? startIdx : 0;
    const useEnd = endIdx - startIdx >= Math.round(2.5 / frameDt) ? endIdx : onsetEnv.length;

    const minLag = Math.max(4, Math.round((60 / 175) / frameDt));
    const maxLag = Math.min(useEnd - useStart - 4, Math.round((60 / 65) / frameDt));
    let bestScore = -Infinity;

    for (let lag = minLag; lag <= maxLag; lag++) {
      let ac = 0;
      let count = 0;
      for (let f = useStart; f + lag < useEnd; f++) {
        ac += onsetEnv[f] * onsetEnv[f + lag];
        count++;
      }
      const baseCorr = count > 0 ? ac / count : 0;
      const candPeriod = lag * frameDt;
      const candBpm = 60 / candPeriod;
      const prior = 0.80 + 0.20 * Math.exp(-0.5 * Math.pow((candBpm - 128) / 36, 2));
      const score = baseCorr * prior;
      if (score > bestScore) {
        bestScore = score;
        basePeriod = candPeriod;
      }
    }
  } else if (sortedRaw.length >= 2) {
    const intervals: number[] = [];
    for (let i = 1; i < sortedRaw.length; i++) {
      const d = sortedRaw[i] - sortedRaw[i - 1];
      if (d >= 0.22 && d <= 1.25) intervals.push(d);
    }
    if (intervals.length > 0) {
      let bestP = intervals[0];
      let bestVotes = -1;
      for (const p of intervals) {
        let votes = 0;
        for (const q of intervals) {
          if (Math.abs(p - q) <= 0.04) votes += 1;
        }
        if (votes > bestVotes) {
          bestVotes = votes;
          bestP = p;
        }
      }
      basePeriod = bestP;
    }
  }

  // Mandatory Anti-Half-Tempo Check: period > 0.62s (< 96 BPM) MUST be halved; clamp to [0.38, 0.56]
  while (basePeriod > 0.62) basePeriod *= 0.5;
  while (basePeriod < 0.38) basePeriod *= 2.0;
  basePeriod = Math.max(0.38, Math.min(0.56, basePeriod));
  const bpm = Math.round(60 / basePeriod);

  const step =
    beatDensity === "2x"
      ? Math.max(0.20, basePeriod * 0.5)
      : beatDensity === "0.5x"
        ? Math.min(1.10, basePeriod * 2.0)
        : basePeriod;
  const minGap = beatDensity === "2x" ? 0.17 : beatDensity === "0.5x" ? 0.60 : 0.30;
  const maxGap = beatDensity === "2x" ? 0.34 : beatDensity === "0.5x" ? 1.15 : 0.60;
  const snapWin = Math.min(0.11, step * 0.26);

  // 2. Extract real adaptive onset peaks across [0, dur] (softer local threshold in Photo 1 intro)
  const onsetPeaks: { time: number; strength: number }[] = [];
  if (onsetEnv && onsetEnv.length > 10 && frameDt > 0.005) {
    const w0Idx = Math.max(1, Math.floor(windowOffsetSec / frameDt));
    const w1Idx = Math.min(onsetEnv.length - 2, Math.ceil((windowOffsetSec + dur) / frameDt));
    const winHalf = Math.max(6, Math.round(0.38 / frameDt));

    let p1Max = 1e-5;
    let p2Max = 1e-5;
    const cutGlobalIdx = Math.round((windowOffsetSec + cutT) / frameDt);
    for (let f = w0Idx; f <= w1Idx; f++) {
      if (f < cutGlobalIdx) {
        if (onsetEnv[f] > p1Max) p1Max = onsetEnv[f];
      } else if (onsetEnv[f] > p2Max) {
        p2Max = onsetEnv[f];
      }
    }

    const minPeakSep = beatDensity === "2x" ? 0.16 : 0.24;
    for (let f = w0Idx; f <= w1Idx; f++) {
      if (onsetEnv[f] < onsetEnv[f - 1] || onsetEnv[f] <= onsetEnv[f + 1]) continue;
      const tRel = Number((f * frameDt - windowOffsetSec).toFixed(3));
      if (tRel < 0.12 || tRel > dur - 0.10) continue;

      let lSum = 0;
      let lCnt = 0;
      const a = Math.max(w0Idx, f - winHalf);
      const b = Math.min(w1Idx, f + winHalf);
      for (let k = a; k <= b; k++) {
        lSum += onsetEnv[k];
        lCnt++;
      }
      const lMean = lSum / Math.max(1, lCnt);
      const isP1 = tRel < cutT;
      const thresh = isP1
        ? Math.max(0.03 * p1Max, lMean * 1.10)
        : Math.max(0.06 * p2Max, lMean * 1.22);
      if (onsetEnv[f] <= thresh) continue;

      if (onsetPeaks.length === 0 || tRel - onsetPeaks[onsetPeaks.length - 1].time >= minPeakSep) {
        onsetPeaks.push({ time: tRel, strength: onsetEnv[f] });
      } else if (onsetEnv[f] > onsetPeaks[onsetPeaks.length - 1].strength) {
        onsetPeaks[onsetPeaks.length - 1] = { time: tRel, strength: onsetEnv[f] };
      }
    }
  }

  for (const rb of sortedRaw) {
    if (rb >= 0.12 && rb <= dur - 0.10 && !onsetPeaks.some((p) => Math.abs(p.time - rb) <= 0.065)) {
      onsetPeaks.push({ time: rb, strength: 0.5 });
    }
  }
  onsetPeaks.sort((a, b) => a.time - b.time);

  const pickBestSnap = (targetSec: number, loBound: number, hiBound: number): number => {
    let bestT = targetSec;
    let bestScore = -1;
    for (const pk of onsetPeaks) {
      if (pk.time < loBound || pk.time > hiBound) continue;
      const d = Math.abs(pk.time - targetSec);
      if (d <= snapWin) {
        const sc = pk.strength * (1.0 - 0.5 * (d / Math.max(0.01, snapWin)));
        if (sc > bestScore) {
          bestScore = sc;
          bestT = pk.time;
        }
      }
    }
    return Number(Math.max(loBound, Math.min(hiBound, bestT)).toFixed(3));
  };

  // 3. Walk FORWARD from dropTime -> dur-0.10 (every beat tightly in [minGap, maxGap])
  const photo2BeatTimes: number[] = [cutT];
  let prev = cutT;
  while (prev + step <= dur - 0.10) {
    const target = prev + step;
    const lo = prev + minGap;
    const hi = Math.min(dur - 0.10, prev + maxGap);
    if (lo > hi) break;
    const chosen = pickBestSnap(target, lo, hi);
    photo2BeatTimes.push(chosen);
    prev = chosen;
  }

  // 4. Walk BACKWARD from dropTime -> 0.0 at the EXACT SAME tight tempo step (NO 1.5x-2x grouping)
  const p1Rev: number[] = [];
  let nextRef = cutT;
  while (nextRef - step >= Math.max(0.18, minGap * 0.8)) {
    const target = nextRef - step;
    const lo = Math.max(0.16, nextRef - maxGap);
    const hi = nextRef - minGap;
    if (hi < lo) break;
    const chosen = pickBestSnap(target, lo, hi);
    p1Rev.push(chosen);
    nextRef = chosen;
  }
  const photo1KeyTimes = [0, ...p1Rev.reverse(), cutT];

  const beatTimes = [
    ...photo1KeyTimes.filter((t) => t > 0.33 && t < cutT - 0.05),
    ...photo2BeatTimes,
  ];

  return {
    bpm,
    beatPeriodSec: Number(step.toFixed(4)),
    photo1KeyTimes,
    photo2BeatTimes,
    beatTimes,
  };
}

/** Compatibility alias preserving existing imports while routing through pickMusicKeyframes. */
export function buildBpmBeatGrid(
  rawBeats: number[],
  dropTime: number,
  clipDurationSec: number,
  bassFluxEnv?: Float32Array,
  frameDt = 0.02,
  windowOffsetSec = 0,
  beatDensity: BeatDensity = "1x"
): BpmBeatGridResult {
  return pickMusicKeyframes(
    rawBeats,
    dropTime,
    clipDurationSec,
    bassFluxEnv,
    frameDt,
    windowOffsetSec,
    beatDensity
  );
}

/**
 * Re-slice BPM-locked beats & relative dropTime inside [musicStartOffset, musicStartOffset + clipDurationSec]
 * without re-decoding audio.
 */
export function sliceDualWindow(
  analysis: Pick<
    FullTrackDualAnalysis,
    | "trackDurationSec"
    | "clipDurationSec"
    | "allBeatTimes"
    | "dropCandidates"
    | "bassFluxEnv"
    | "onsetEnv"
    | "envFrameDt"
    | "workMono"
    | "workSampleRate"
  > & { allKickTimes?: number[] },
  musicStartOffset: number,
  preferredGlobalDrop?: number,
  beatDensity: BeatDensity = "1x",
  aiDir?: AiMusicDirection | null
): {
  musicStartOffset: number;
  dropTime: number;
  bpm: number;
  photo1KeyTimes: number[];
  photo2BeatTimes: number[];
  motionGridTimes: number[];
  kickTimes: number[];
  beatTimes: number[];
} {
  const clipDur = Math.max(1.0, analysis.clipDurationSec);
  const maxOff = Math.max(0, analysis.trackDurationSec - 1.0);
  const offset = Number(Math.max(0, Math.min(maxOff, musicStartOffset)).toFixed(2));
  const winEnd = offset + clipDur;

  const rawWindowBeats = analysis.allBeatTimes
    .filter((b) => b >= offset + 0.10 && b <= winEnd - 0.10)
    .map((b) => Number((b - offset).toFixed(3)));

  let dropTime: number | null = null;
  if (
    preferredGlobalDrop !== undefined &&
    preferredGlobalDrop >= offset + 0.8 &&
    preferredGlobalDrop <= winEnd - 0.5
  ) {
    dropTime = Number((preferredGlobalDrop - offset).toFixed(3));
  } else {
    for (const c of analysis.dropCandidates) {
      if (c.globalDropTime >= offset + 0.8 && c.globalDropTime <= winEnd - 0.5) {
        dropTime = Number((c.globalDropTime - offset).toFixed(3));
        break;
      }
    }
  }

  if (dropTime === null) {
    const targetRel = Math.min(clipDur - 0.6, Math.max(1.0, clipDur * 0.36));
    let bestBeat: number | null = null;
    let bestDist = 1.6;
    for (const b of rawWindowBeats) {
      if (b >= 1.0 && b <= clipDur - 0.8) {
        const d = Math.abs(b - targetRel);
        if (d < bestDist) {
          bestDist = d;
          bestBeat = b;
        }
      }
    }
    dropTime = Number((bestBeat ?? targetRel).toFixed(3));
  }

  const grid = pickMusicKeyframes(
    rawWindowBeats,
    dropTime,
    clipDur,
    analysis.onsetEnv ?? analysis.bassFluxEnv,
    analysis.envFrameDt ?? 0.02,
    offset,
    beatDensity
  );

  let bpm = grid.bpm;
  let motionGridTimes = grid.photo1KeyTimes;
  let kickTimes: number[];

  if (analysis.workMono && analysis.workSampleRate) {
    const sr = analysis.workSampleRate;
    const i0 = Math.max(0, Math.floor(offset * sr));
    const i1 = Math.min(analysis.workMono.length, Math.ceil(winEnd * sr));
    const slicePcm = analysis.workMono.subarray(i0, Math.max(i0 + 512, i1));
    const shiftedRanges = aiDir?.drumActiveRanges
      ?.map(([a, b]) => [a - offset, b - offset] as [number, number])
      .filter(([a, b]) => b > 0 && a < clipDur);
    const q = buildQuantizedKickGrid(slicePcm, sr, {
      dropTime,
      clipDurationSec: clipDur,
      beatDensity,
      drumActiveRanges: shiftedRanges,
      overrideBpm: aiDir?.bpm,
      photo1Pace: aiDir?.photo1Pace ?? "slow",
    });
    bpm = q.bpm;
    kickTimes = q.kickTimes;
    motionGridTimes = q.motionGridTimes;
  } else {
    // Pure kicks sliced directly from audio inside [offset, offset + clipDur] — NEVER fill synthetic grid beats
    const sourceKicks = analysis.allKickTimes ?? [];
    kickTimes = sourceKicks
      .filter((k) => k >= offset + 0.05 && k <= winEnd - 0.05)
      .map((k) => Number((k - offset).toFixed(3)));
  }

  return {
    musicStartOffset: offset,
    dropTime,
    bpm,
    photo1KeyTimes: motionGridTimes,
    photo2BeatTimes: grid.photo2BeatTimes,
    motionGridTimes,
    kickTimes,
    beatTimes: grid.beatTimes,
  };
}

export interface SmartDurationDecision {
  mode: "full" | "20";
  clipDurationSec: number;
  forceStartZero: boolean;
}

/**
 * Smart default duration rule for Tab Edit Ảnh:
 * - Audio < 30s: use 100% of track length (0.1s precision), start at 0:00.
 * - Audio >= 30s: default 20.0s window with 5.0-6.5s build-up before Drop.
 */
export function resolveSmartDualDuration(audioDurationSec: number): SmartDurationDecision {
  const dur = Number.isFinite(audioDurationSec) && audioDurationSec > 0 ? audioDurationSec : 20.0;
  if (dur < 30.0) {
    return {
      mode: "full",
      clipDurationSec: Number(Math.max(1.0, dur).toFixed(1)),
      forceStartZero: true,
    };
  }
  return {
    mode: "20",
    clipDurationSec: 20.0,
    forceStartZero: false,
  };
}

/**
 * Scan the ENTIRE AudioBuffer to find up to 3 top structural "Build-Up -> Drop" candidates:
 * 1) Strongest bass/RMS contrast vs preceding 1.5s-4.5s build-up (and optional 0.1-0.6s pre-drop breath)
 * 2) Sustained post-drop energy >= 4s-6s (rejects lone intro hits)
 * 3) Auto-computes lead-in musicStartOffset (5.0s-6.5s before Drop for >=18s clips, beat-snapped) or 0s for <30s full tracks
 */
export function analyzeFullTrackForDualPhoto(
  mono: Float32Array,
  sampleRate: number,
  clipDurationSec?: number
): FullTrackDualAnalysis {
  const sr = Math.max(8000, sampleRate);
  const trackDurationSec = Number(Math.max(0.5, mono.length / sr).toFixed(3));
  const smart = resolveSmartDualDuration(trackDurationSec);
  const requestedDur =
    typeof clipDurationSec === "number" && clipDurationSec > 0 ? clipDurationSec : smart.clipDurationSec;
  const clipDur = Number(
    Math.min(60.0, Math.max(1.0, Math.min(trackDurationSec, requestedDur))).toFixed(1)
  );

  if (mono.length < 512) {
    const fallbackDrop = Number((clipDur * 0.42).toFixed(3));
    const fallbackGrid = buildBpmBeatGrid([], fallbackDrop, clipDur);
    return {
      trackDurationSec,
      clipDurationSec: clipDur,
      musicStartOffset: 0,
      dropTime: fallbackDrop,
      bpm: fallbackGrid.bpm,
      beatTimes: fallbackGrid.beatTimes,
      photo1KeyTimes: fallbackGrid.photo1KeyTimes,
      photo2BeatTimes: fallbackGrid.photo2BeatTimes,
      motionGridTimes: fallbackGrid.photo1KeyTimes,
      kickTimes: [],
      allKickTimes: [],
      allBeatTimes: [],
      dropCandidates: [
        {
          globalDropTime: fallbackDrop,
          musicStartOffset: 0,
          dropTime: fallbackDrop,
          leadInSec: fallbackDrop,
          score: 0,
          label: `Drop #1 (${formatMinSec(fallbackDrop)})`,
        },
      ],
      activeCandidateIndex: 0,
    };
  }

  // Downsample gently via box-averaging toward ~16kHz so full 3-5 min scans finish in <25ms
  const decim = Math.max(1, Math.floor(sr / 16000));
  let workMono: Float32Array;
  let effSr: number;
  if (decim > 1) {
    const outLen = Math.floor(mono.length / decim);
    workMono = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      let acc = 0;
      const base = i * decim;
      for (let k = 0; k < decim; k++) {
        const v = mono[base + k];
        acc += Number.isFinite(v) ? v : 0;
      }
      workMono[i] = acc / decim;
    }
    effSr = sr / decim;
  } else {
    workMono = mono;
    effSr = sr;
  }

  const bass = extractBassBandPCM(workMono, effSr);
  const mid = extractMidTransientPCM(workMono, effSr);
  const frameLen = Math.max(96, Math.round(0.020 * effSr));
  const nFrames = Math.max(4, Math.floor(workMono.length / frameLen));
  const frameDt = frameLen / effSr;

  const fullEnv = new Float32Array(nFrames);
  const bassEnv = new Float32Array(nFrames);
  const midEnv = new Float32Array(nFrames);
  const bassFlux = new Float32Array(nFrames);
  const midFlux = new Float32Array(nFrames);
  const onsetEnv = new Float32Array(nFrames);

  let maxBass = 1e-6;
  let maxMid = 1e-6;
  let maxFull = 1e-6;
  let maxFlux = 1e-6;
  let maxMidFlux = 1e-6;

  for (let f = 0; f < nFrames; f++) {
    const start = f * frameLen;
    let sqFull = 0;
    let sqBass = 0;
    let sqMid = 0;
    for (let i = 0; i < frameLen; i++) {
      const v = Number.isFinite(workMono[start + i]) ? workMono[start + i] : 0;
      const b = bass[start + i];
      const m = mid[start + i];
      sqFull += v * v;
      sqBass += b * b;
      sqMid += m * m;
    }
    fullEnv[f] = Math.sqrt(sqFull / frameLen);
    bassEnv[f] = Math.sqrt(sqBass / frameLen);
    midEnv[f] = Math.sqrt(sqMid / frameLen);
    if (fullEnv[f] > maxFull) maxFull = fullEnv[f];
    if (bassEnv[f] > maxBass) maxBass = bassEnv[f];
    if (midEnv[f] > maxMid) maxMid = midEnv[f];
  }

  for (let f = 1; f < nFrames; f++) {
    const delta = Math.max(0, bassEnv[f] - bassEnv[f - 1]);
    const normalizedBass = bassEnv[f] / maxBass;
    bassFlux[f] = (delta / maxBass) * (0.4 + 0.6 * normalizedBass);
    if (bassFlux[f] > maxFlux) maxFlux = bassFlux[f];

    const mDelta = Math.max(0, midEnv[f] - midEnv[f - 1]);
    const normalizedMid = midEnv[f] / maxMid;
    midFlux[f] = (mDelta / maxMid) * (0.45 + 0.55 * normalizedMid);
    if (midFlux[f] > maxMidFlux) maxMidFlux = midFlux[f];
  }

  for (let f = 0; f < nFrames; f++) {
    onsetEnv[f] = 0.65 * (bassFlux[f] / maxFlux) + 0.35 * (midFlux[f] / maxMidFlux);
  }

  // Full-track adaptive 40-150Hz kick onset picking
  const winHalf = Math.max(8, Math.round(0.50 / frameDt));
  const minSpacingSec = 0.28;
  const allBeatTimes: number[] = [];
  const allBeatScores: number[] = [];

  if (maxFlux > 1e-5 && maxBass >= Math.max(1e-3, 0.04 * maxFull)) {
    for (let f = 1; f < nFrames - 1; f++) {
      const t = f * frameDt;
      if (t < 0.15 || t > trackDurationSec - 0.15) continue;
      if (bassFlux[f] < bassFlux[f - 1] || bassFlux[f] <= bassFlux[f + 1]) continue;
      if (bassEnv[f] < 0.14 * maxBass) continue;
      if (bassEnv[f] - bassEnv[f - 1] < 0.12 * bassEnv[f]) continue;

      let localSum = 0;
      let cnt = 0;
      const w0 = Math.max(0, f - winHalf);
      const w1 = Math.min(nFrames - 1, f + winHalf);
      for (let k = w0; k <= w1; k++) {
        localSum += bassFlux[k];
        cnt++;
      }
      const localMean = localSum / Math.max(1, cnt);
      const threshold = Math.max(0.08 * maxFlux, localMean * 1.40);
      if (bassFlux[f] <= threshold) continue;

      const tRounded = Number(t.toFixed(3));
      if (allBeatTimes.length === 0 || tRounded - allBeatTimes[allBeatTimes.length - 1] >= minSpacingSec) {
        allBeatTimes.push(tRounded);
        allBeatScores.push(bassFlux[f]);
      } else if (bassFlux[f] > allBeatScores[allBeatScores.length - 1]) {
        allBeatTimes[allBeatTimes.length - 1] = tRounded;
        allBeatScores[allBeatScores.length - 1] = bassFlux[f];
      }
    }
  }

  // O(1) prefix sums for full-track structural Drop scoring
  const prefFull = new Float64Array(nFrames + 1);
  const prefBass = new Float64Array(nFrames + 1);
  for (let f = 0; f < nFrames; f++) {
    prefFull[f + 1] = prefFull[f] + fullEnv[f] / maxFull;
    prefBass[f + 1] = prefBass[f] + bassEnv[f] / maxBass;
  }
  const winMean = (pref: Float64Array, i0: number, i1: number): number => {
    const a = Math.max(0, i0);
    const b = Math.min(nFrames, i1);
    return b > a ? (pref[b] - pref[a]) / (b - a) : 0;
  };

  const minDropSec = Math.min(2.0, Math.max(0.8, trackDurationSec * 0.25));
  const maxDropSec = Math.max(
    minDropSec + 0.2,
    trackDurationSec - Math.min(clipDur * 0.35, Math.max(4.0, clipDur - 6.5))
  );
  const minIdx = Math.max(2, Math.floor(minDropSec / frameDt));
  const maxIdx = Math.min(nFrames - 3, Math.ceil(maxDropSec / frameDt));

  const n4s = Math.round(4.0 / frameDt);
  const nHalfS = Math.round(0.50 / frameDt);
  const nPauseStart = Math.round(0.50 / frameDt);
  const nPauseEnd = Math.round(0.06 / frameDt);
  const nImm = Math.round(0.70 / frameDt);
  const nSustLateStart = Math.round(1.50 / frameDt);

  const rawScores = new Float32Array(nFrames);
  const hasRealBass = maxBass >= Math.max(1e-3, 0.04 * maxFull) && allBeatTimes.length > 0;

  if (hasRealBass) {
    for (let f = minIdx; f <= maxIdx; f++) {
      const t = f * frameDt;
      const preBassLong = winMean(prefBass, f - n4s, f - nHalfS);
      const preFullLong = winMean(prefFull, f - n4s, f - nHalfS);
      const prePauseBass = winMean(prefBass, f - nPauseStart, f - nPauseEnd);
      const preImmBass = winMean(prefBass, f - nImm, f - 1);

      const postWinSec = Math.min(6.0, Math.max(2.0, trackDurationSec - t));
      const nPost = Math.max(nImm, Math.round(postWinSec / frameDt));
      const postBassSust = winMean(prefBass, f, f + nPost);
      const postFullSust = winMean(prefFull, f, f + nPost);
      const postImmBass = winMean(prefBass, f, f + nImm);
      const lateBassSust =
        nPost > nSustLateStart + 10 ? winMean(prefBass, f + nSustLateStart, f + nPost) : postBassSust;

      // Reject lone intro hits or brief pops that die within 1.5s
      const sustainGuard = postBassSust < 0.14 || lateBassSust < 0.22 * postBassSust ? 0.12 : 1.0;

      let localFlux = 0;
      for (let k = Math.max(1, f - 2); k <= Math.min(nFrames - 1, f + 2); k++) {
        if (bassFlux[k] > localFlux) localFlux = bassFlux[k];
      }
      const fluxBoost = localFlux / maxFlux;

      const bassContrast = Math.max(0, postBassSust - preBassLong * 0.78);
      const fullContrast = Math.max(0, postFullSust - preFullLong * 0.75);
      const edgeJump = Math.max(0, postImmBass - preImmBass);
      const pauseBonus = postBassSust > 0.26 ? Math.max(0, 0.35 - prePauseBass) * 0.45 : 0;
      const tailFactor = trackDurationSec - t >= Math.min(clipDur - 4.0, 6.0) ? 1.0 : 0.6;

      rawScores[f] =
        (bassContrast * 1.4 + fullContrast * 0.55 + edgeJump * 1.15 + fluxBoost * 0.5 + pauseBonus) *
        (0.4 + 0.85 * (0.65 * postBassSust + 0.35 * postFullSust)) *
        sustainGuard *
        tailFactor;
    }
  }

  // Pick local maxima across entire track
  const peakHalf = Math.max(6, Math.round(0.45 / frameDt));
  const rawPeaks: { idx: number; score: number }[] = [];
  for (let f = minIdx; f <= maxIdx; f++) {
    const sc = rawScores[f];
    if (sc <= 0.04) continue;
    let isMax = true;
    const p0 = Math.max(minIdx, f - peakHalf);
    const p1 = Math.min(maxIdx, f + peakHalf);
    for (let k = p0; k <= p1; k++) {
      if (rawScores[k] > sc) {
        isMax = false;
        break;
      }
    }
    if (isMax) rawPeaks.push({ idx: f, score: sc });
  }
  rawPeaks.sort((a, b) => b.score - a.score);

  const kickEnvData = extractKickAndMidEnvelopes(workMono, effSr);
  const refineDropToPeakImpact = (rawT: number): number => {
    if (!kickEnvData || kickEnvData.p95KickEnergy < 0.025) return Number(rawT.toFixed(3));
    const { hopDt, nFrames: nk, kickRms, kickRms40, midRms40, kickFlux } = kickEnvData;
    const fStart = Math.max(3, Math.floor((rawT - 0.10) / hopDt));
    const fEnd = Math.min(nk - 2, Math.ceil((rawT + 0.65) / hopDt));
    const postEnd = Math.min(nk - 1, Math.ceil((rawT + 1.40) / hopDt));
    let maxPostRms = 1e-6;
    let maxPostFlux = 1e-6;
    for (let f = fStart; f <= postEnd; f++) {
      if (kickRms[f] > maxPostRms) maxPostRms = kickRms[f];
      if (kickFlux[f] > maxPostFlux) maxPostFlux = kickFlux[f];
    }
    for (let f = fStart; f <= fEnd; f++) {
      const isPeak = kickFlux[f] >= kickFlux[f - 1] && kickFlux[f] >= kickFlux[f + 1];
      if (
        isPeak &&
        kickRms[f] >= 0.65 * maxPostRms &&
        kickFlux[f] >= 0.45 * maxPostFlux &&
        kickRms40[f] >= 0.25 * midRms40[f]
      ) {
        return Number((f * hopDt).toFixed(3));
      }
    }
    return Number(rawT.toFixed(3));
  };

  // Deduplicate (>= 8.0s separation) and refine each globalDropTime onto exact peak Kick impact (< 30ms error)
  const chosenGlobals: { globalDropTime: number; score: number }[] = [];
  for (const pk of rawPeaks) {
    const rawT = pk.idx * frameDt;
    if (chosenGlobals.some((c) => Math.abs(c.globalDropTime - rawT) < 8.0)) continue;

    let snappedT = refineDropToPeakImpact(rawT);
    if (Math.abs(snappedT - rawT) < 0.01) {
      let bestBeatMetric = -Infinity;
      for (let bi = 0; bi < allBeatTimes.length; bi++) {
        const bt = allBeatTimes[bi];
        if (Math.abs(bt - rawT) <= 0.25) {
          const bf = Math.min(nFrames - 1, Math.max(1, Math.round(bt / frameDt)));
          const preLocal = winMean(prefBass, bf - Math.round(0.35 / frameDt), bf - 1);
          const postLocal = winMean(prefBass, bf, bf + Math.round(0.35 / frameDt));
          const bMetric = (postLocal - preLocal) * 1.5 + allBeatScores[bi] / maxFlux;
          if (bMetric > bestBeatMetric) {
            bestBeatMetric = bMetric;
            snappedT = bt;
          }
        }
      }
    }

    chosenGlobals.push({ globalDropTime: snappedT, score: Number(pk.score.toFixed(4)) });
    if (chosenGlobals.length >= 3) break;
  }

  // Fallback for tracks without distinct drops
  if (chosenGlobals.length === 0) {
    const fallbackGlobal = Number(Math.min(Math.max(1.2, clipDur * 0.42), trackDurationSec * 0.5).toFixed(3));
    chosenGlobals.push({ globalDropTime: fallbackGlobal, score: 0 });
  }

  const dropCandidates: DualDropCandidate[] = chosenGlobals.map((c, idx) => {
    const gDrop = c.globalDropTime;
    const isShortFull = trackDurationSec < 30.0 && clipDur >= trackDurationSec - 0.15;
    const keepFromZero =
      isShortFull ||
      trackDurationSec <= clipDur + 2.0 ||
      (gDrop >= 2.5 && gDrop <= 7.5 && trackDurationSec <= 24.0);

    let offset = 0;
    if (!keepFromZero) {
      const targetLead = clipDur <= 12 ? 4.5 : clipDur >= 18 ? 5.6 : 5.0;
      const minLead = clipDur >= 18 ? 5.0 : 4.0;
      const maxLead = 6.5;
      const minStart = Math.max(0, gDrop - maxLead);
      const maxStart = Math.max(minStart, gDrop - minLead);
      const idealStart = Math.max(minStart, Math.min(maxStart, gDrop - targetLead));

      let bestBeat: number | null = null;
      let bestDist = Infinity;
      for (const bt of allBeatTimes) {
        if (bt >= minStart && bt <= maxStart) {
          const d = Math.abs(bt - idealStart);
          if (d < bestDist) {
            bestDist = d;
            bestBeat = bt;
          }
        }
      }
      const maxValidOffset = Math.max(0, trackDurationSec - clipDur);
      offset = Number(Math.max(0, Math.min(maxValidOffset, bestBeat ?? idealStart)).toFixed(2));
    }

    const relDrop = Number(Math.max(0.5, Math.min(clipDur - 0.5, gDrop - offset)).toFixed(3));
    return {
      globalDropTime: gDrop,
      musicStartOffset: offset,
      dropTime: relDrop,
      leadInSec: relDrop,
      score: c.score,
      label: `Drop #${idx + 1} (${formatMinSec(gDrop)})`,
    };
  });

  const allKickTimes = detectPureKickTimes(workMono, effSr);
  const topCand = dropCandidates[0];
  const sliced = sliceDualWindow(
    {
      trackDurationSec,
      clipDurationSec: clipDur,
      allBeatTimes,
      allKickTimes,
      dropCandidates,
      bassFluxEnv: bassFlux,
      onsetEnv,
      envFrameDt: frameDt,
      workMono,
      workSampleRate: effSr,
    },
    topCand.musicStartOffset,
    topCand.globalDropTime
  );

  return {
    trackDurationSec,
    clipDurationSec: clipDur,
    musicStartOffset: sliced.musicStartOffset,
    dropTime: sliced.dropTime,
    bpm: sliced.bpm,
    beatTimes: sliced.beatTimes,
    photo1KeyTimes: sliced.photo1KeyTimes,
    photo2BeatTimes: sliced.photo2BeatTimes,
    motionGridTimes: sliced.motionGridTimes,
    kickTimes: sliced.kickTimes,
    allKickTimes,
    allBeatTimes,
    dropCandidates,
    activeCandidateIndex: 0,
    bassFluxEnv: bassFlux,
    onsetEnv,
    envFrameDt: frameDt,
    beatDensity: "1x",
    workMono,
    workSampleRate: effSr,
  };
}

/* Removed legacy Blur-Pulse choreographer — replaced cleanly by keyframeTimeline.ts */

/** Merge keepSegments and badSegments into one sorted non-overlapping timeline of segments. */
export function buildTimelineSegments(
  keepSegments: TimeInterval[],
  badSegments: TimeInterval[],
  totalDuration: number
): CutSegment[] {
  const raw: CutSegment[] = [
    ...keepSegments.map((s) => ({
      start: Math.max(0, s.start),
      end: Math.min(totalDuration, s.end),
      keep: true,
      label: "clean" as const,
    })),
    ...badSegments.map((s) => ({
      start: Math.max(0, s.start),
      end: Math.min(totalDuration, s.end),
      keep: false,
      label: "banner" as const,
    })),
  ].filter((s) => s.end - s.start > 0.05);

  raw.sort((a, b) => a.start - b.start);
  if (raw.length === 0 && totalDuration > 0.05) {
    return [{ start: 0, end: totalDuration, keep: true, label: "clean" }];
  }
  return raw;
}

export function toggleSegmentKeep(segments: CutSegment[], index: number): CutSegment[] {
  if (index < 0 || index >= segments.length) return segments;
  return segments.map((seg, idx) =>
    idx === index
      ? { ...seg, keep: !seg.keep, label: !seg.keep ? "clean" : "banner" }
      : seg
  );
}

export function nudgeSegmentEdge(
  segments: CutSegment[],
  index: number,
  edge: "start" | "end",
  deltaSec: number,
  totalDuration: number
): CutSegment[] {
  if (index < 0 || index >= segments.length) return segments;
  const minSegLen = 0.25;
  const copy = segments.map((s) => ({ ...s }));
  const target = copy[index];

  if (edge === "start") {
    const minBound = index > 0 ? copy[index - 1].start + minSegLen : 0;
    const maxBound = target.end - minSegLen;
    const nextStart = Number(Math.max(minBound, Math.min(maxBound, target.start + deltaSec)).toFixed(3));
    target.start = nextStart;
    if (index > 0 && copy[index - 1].end > nextStart) {
      copy[index - 1].end = nextStart;
    } else if (index > 0 && Math.abs(copy[index - 1].end - segments[index].start) < 0.05) {
      copy[index - 1].end = nextStart;
    }
  } else {
    const minBound = target.start + minSegLen;
    const maxBound = index < copy.length - 1 ? copy[index + 1].end - minSegLen : Math.max(minBound, totalDuration - 0.001);
    const nextEnd = Number(Math.max(minBound, Math.min(maxBound, target.end + deltaSec)).toFixed(3));
    target.end = nextEnd;
    if (index < copy.length - 1 && copy[index + 1].start < nextEnd) {
      copy[index + 1].start = nextEnd;
    } else if (index < copy.length - 1 && Math.abs(copy[index + 1].start - segments[index].end) < 0.05) {
      copy[index + 1].start = nextEnd;
    }
  }
  return copy;
}

export function splitKeepAndBad(segments: CutSegment[]): {
  keepSegments: TimeInterval[];
  badSegments: TimeInterval[];
} {
  const keepSegments: TimeInterval[] = [];
  const badSegments: TimeInterval[] = [];
  for (const s of segments) {
    if (s.end - s.start <= 0.05) continue;
    if (s.keep) {
      keepSegments.push({ start: s.start, end: s.end, label: "clean" });
    } else {
      badSegments.push({ start: s.start, end: s.end, label: "banner" });
    }
  }
  return { keepSegments, badSegments };
}

export function computeCutTimestamps(keepSegments: TimeInterval[]): number[] {
  if (keepSegments.length <= 1) return [];
  const cuts: number[] = [];
  let accum = 0;
  for (let i = 0; i < keepSegments.length - 1; i++) {
    accum += Math.max(0, keepSegments[i].end - keepSegments[i].start);
    cuts.push(Number(accum.toFixed(4)));
  }
  return cuts;
}
