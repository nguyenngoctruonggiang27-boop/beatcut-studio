import type {
  BeatChoreography,
  BlurPulseFrameState,
  CutSegment,
  PulseStrength,
  TimeInterval,
} from "./types";

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function outCubic(x: number): number {
  const t = clamp01(x);
  return 1 - Math.pow(1 - t, 3);
}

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

/**
 * Calibrated frame choreographer matching reference `0890e4c8`:
 * - Continuous slow breathing zoom + gentle drift (never frozen static between kicks)
 * - Bass-kick synced Blur-Pulse (~160ms smooth bokeh) + Beat Glow breathing wave (~380ms) + damped micro-sway
 * - Drop explosion (-0.14s compression dip -> 0..0.42s radial+diagonal sweep + RGB + warm bloom flash)
 */
export function computeBlurPulseState(
  tSec: number,
  durationSec: number,
  beatTimes: number[],
  dropTime: number,
  pulseStrength: PulseStrength = "medium"
): BlurPulseFrameState {
  const dur = Math.max(1.0, durationSec);
  const t = Math.max(0, Math.min(dur, tSec));
  const mult = pulseStrength === "light" ? 0.62 : pulseStrength === "strong" ? 1.38 : 1.0;

  // Intro (0..1.1s) & outro (last 1.0s) film blur + dark fade
  const fadeIn = t < 1.1 ? 1.0 - outCubic(t / 1.1) : 0.0;
  const rem = dur - t;
  const fadeOut = rem < 1.0 ? 1.0 - outCubic(rem / 1.0) : 0.0;
  const fadeBlur = clamp01(Math.max(fadeIn, fadeOut));
  const fadeDark = clamp01(Math.max(fadeIn * 0.88, fadeOut * 0.92));

  // Find most recent bass-kick beat <= t
  let lastBeatIdx = -1;
  for (let i = beatTimes.length - 1; i >= 0; i--) {
    if (beatTimes[i] <= t) {
      lastBeatIdx = i;
      break;
    }
  }
  const dtBeat = lastBeatIdx >= 0 ? t - beatTimes[lastBeatIdx] : 99.0;

  // Blur-Pulse envelope (~160ms): smooth 25ms attack -> 135ms Out-Cubic focus pull
  let pulseAmount = 0.0;
  const pulseWin = 0.165;
  if (dtBeat >= 0 && dtBeat <= pulseWin) {
    const p = dtBeat / pulseWin;
    const raw = p < 0.16 ? p / 0.16 : 1.0 - outCubic((p - 0.16) / 0.84);
    pulseAmount = Math.min(1.45, raw * mult);
  }

  // Exposure glow wave matching reference luma pop (83 -> 98 -> 83 over ~380ms)
  let beatGlow = 0.0;
  const glowWin = 0.38;
  if (dtBeat >= 0 && dtBeat <= glowWin) {
    const p = dtBeat / glowWin;
    const env = p < 0.10 ? p / 0.10 : Math.pow(Math.max(0, 1.0 - (p - 0.10) / 0.90), 1.65);
    beatGlow = clamp01(env * 0.16 * mult);
  }

  // Continuous living breathing zoom + beat-damped subtle camera sway
  const baseBreath = 1.015 + 0.014 * Math.sin(t * 0.95);
  const pulseZoom = 0.028 * Math.min(1.3, pulseAmount);
  const breathZoom = baseBreath + pulseZoom;

  let swayX = 0.0028 * Math.sin(t * 0.85);
  let swayY = 0.0022 * Math.cos(t * 0.72);
  if (lastBeatIdx >= 0 && dtBeat < 0.34) {
    const signX = lastBeatIdx % 2 === 0 ? 1 : -1;
    const signY = lastBeatIdx % 3 === 0 ? -1 : 1;
    const swayEnv = Math.exp(-dtBeat * 11.0) * Math.min(1.3, mult);
    swayX += signX * 0.0045 * swayEnv;
    swayY += signY * 0.0032 * swayEnv;
  }

  // Cinematic Drop: pre-drop dark dip (-0.14s..0) & sweeping radial/diagonal burst (0..+0.42s)
  let preDropDip = 0.0;
  const dtToDrop = dropTime - t;
  if (dtToDrop > 0 && dtToDrop <= 0.14) {
    preDropDip = 1.0 - dtToDrop / 0.14;
  }

  let dropAmount = 0.0;
  let dropFlash = 0.0;
  const dtAfterDrop = t - dropTime;
  if (dtAfterDrop >= 0 && dtAfterDrop <= 0.42) {
    const p = dtAfterDrop / 0.42;
    dropAmount = p < 0.12 ? p / 0.12 : 1.0 - outCubic((p - 0.12) / 0.88);
    const pf = dtAfterDrop / 0.36;
    if (pf <= 1.0) {
      dropFlash = pf < 0.12 ? pf / 0.12 : Math.pow(Math.max(0, 1.0 - (pf - 0.12) / 0.88), 1.8);
    }
  }

  // Subtle top-left Warm Light Leak: stronger softly during intro (0..1.6s) & on Drop, subtle otherwise
  const introLeak = t < 1.6 ? (1.0 - outCubic(t / 1.6)) * 0.65 + 0.25 * Math.sin((t / 1.6) * Math.PI) : 0.0;
  const dropLeak = dtAfterDrop >= 0 && dtAfterDrop <= 0.75 ? Math.sin(clamp01(dtAfterDrop / 0.75) * Math.PI) * 0.75 : 0.0;
  const ambientLeak = 0.14 + 0.08 * Math.sin(t * 1.15);
  const lightLeakBoost = clamp01(ambientLeak + introLeak + dropLeak);

  return {
    fadeDark,
    fadeBlur,
    pulseAmount,
    beatGlow,
    breathZoom,
    swayX,
    swayY,
    preDropDip,
    dropAmount,
    dropFlash,
    lightLeakBoost,
    timeSec: t,
  };
}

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
