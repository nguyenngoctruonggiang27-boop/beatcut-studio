import type {
  BeatChoreography,
  BlurPulseFrameState,
  CutSegment,
  TimeInterval,
} from "./types";

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function outCubic(x: number): number {
  const t = clamp01(x);
  return 1 - Math.pow(1 - t, 3);
}

/** Simple biquad low-pass / bandpass helper for sub-bass kick isolation (40-150Hz). */
function biquadLowBand(input: Float32Array, sampleRate: number, cutoffHz: number): Float32Array {
  const out = new Float32Array(input.length);
  const w0 = (2 * Math.PI * Math.min(cutoffHz, sampleRate * 0.4)) / sampleRate;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * 0.707);
  const b0 = (1 - cosW) * 0.5;
  const b1 = 1 - cosW;
  const b2 = (1 - cosW) * 0.5;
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

/**
 * Analyzes mono PCM up to `maxDurationSec` (capped at 30s) to extract:
 * - `beatTimes`: main kick/snare pulse instants for 0.15s Blur-Pulse beats
 * - `dropTime`: strongest energy jump / drop instant (preferring 25%..70% window)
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
  const bass = biquadLowBand(slice, sr, 150);

  const frameLen = Math.max(128, Math.round(0.025 * sr)); // 25ms steps
  const nFrames = Math.max(4, Math.floor(usedLen / frameLen));
  const frameDt = frameLen / sr;

  const fullEnv = new Float32Array(nFrames);
  const bassEnv = new Float32Array(nFrames);
  const highEnv = new Float32Array(nFrames);
  const score = new Float32Array(nFrames);

  let maxBass = 1e-6;
  let maxHigh = 1e-6;
  let maxFull = 1e-6;

  for (let f = 0; f < nFrames; f++) {
    const start = f * frameLen;
    let sqFull = 0;
    let sqBass = 0;
    let sqHigh = 0;
    for (let i = 0; i < frameLen; i++) {
      const v = Number.isFinite(slice[start + i]) ? slice[start + i] : 0;
      const b = bass[start + i];
      const h = v - b;
      sqFull += v * v;
      sqBass += b * b;
      sqHigh += h * h;
    }
    fullEnv[f] = Math.sqrt(sqFull / frameLen);
    bassEnv[f] = Math.sqrt(sqBass / frameLen);
    highEnv[f] = Math.sqrt(sqHigh / frameLen);
    if (fullEnv[f] > maxFull) maxFull = fullEnv[f];
    if (bassEnv[f] > maxBass) maxBass = bassEnv[f];
    if (highEnv[f] > maxHigh) maxHigh = highEnv[f];
  }

  // Onset + multi-band weighted punch score
  for (let f = 0; f < nFrames; f++) {
    const bassNorm = bassEnv[f] / maxBass;
    const highNorm = highEnv[f] / maxHigh;
    const bassOnset = f > 0 ? Math.max(0, bassEnv[f] - bassEnv[f - 1]) / maxBass : 0;
    const fullOnset = f > 0 ? Math.max(0, fullEnv[f] - fullEnv[f - 1]) / maxFull : 0;
    score[f] = 0.45 * bassOnset + 0.30 * bassNorm + 0.15 * fullOnset + 0.10 * highNorm;
  }

  // Adaptive local threshold peak picking for beatTimes
  const winHalf = Math.max(4, Math.round(0.35 / frameDt));
  const minSpacingSec = 0.36;
  const startGuardSec = 0.75;
  const endGuardSec = Math.max(startGuardSec + 0.2, durationSec - 0.8);
  const beatTimes: number[] = [];

  for (let f = 1; f < nFrames - 1; f++) {
    const t = f * frameDt;
    if (t < startGuardSec || t > endGuardSec) continue;
    if (score[f] < score[f - 1] || score[f] <= score[f + 1]) continue;

    let localSum = 0;
    let cnt = 0;
    const w0 = Math.max(0, f - winHalf);
    const w1 = Math.min(nFrames - 1, f + winHalf);
    for (let k = w0; k <= w1; k++) {
      localSum += score[k];
      cnt++;
    }
    const localMean = localSum / Math.max(1, cnt);
    if (score[f] > Math.max(0.18, localMean * 1.28)) {
      if (beatTimes.length === 0 || t - beatTimes[beatTimes.length - 1] >= minSpacingSec) {
        beatTimes.push(Number(t.toFixed(3)));
      } else if (score[f] > score[Math.round(beatTimes[beatTimes.length - 1] / frameDt)]) {
        // Replace weaker beat within spacing window
        beatTimes[beatTimes.length - 1] = Number(t.toFixed(3));
      }
    }
  }

  // Fallback regular rhythmic pulse if silent/flat audio was supplied
  if (beatTimes.length === 0 && durationSec > 2.2) {
    for (let t = 1.0; t < endGuardSec; t += 0.65) {
      beatTimes.push(Number(t.toFixed(3)));
    }
  }

  // Find strongest Drop moment inside 25%..70% of clipped duration (biggest pre->post energy leap)
  const dropMinSec = Math.max(0.85, durationSec * 0.25);
  const dropMaxSec = Math.max(dropMinSec + 0.3, durationSec * 0.70);
  const minDropIdx = Math.max(2, Math.floor(dropMinSec / frameDt));
  const maxDropIdx = Math.min(nFrames - 3, Math.ceil(dropMaxSec / frameDt));
  const jumpLook = Math.max(4, Math.round(0.55 / frameDt));

  let bestDropIdx = Math.round((dropMinSec + dropMaxSec) * 0.5 / frameDt);
  let bestDropScore = -Infinity;

  for (let f = minDropIdx; f <= maxDropIdx; f++) {
    let preSum = 0;
    let preCnt = 0;
    for (let k = Math.max(0, f - jumpLook); k < f; k++) {
      preSum += fullEnv[k] / maxFull;
      preCnt++;
    }
    let postSum = 0;
    let postCnt = 0;
    for (let k = f; k < Math.min(nFrames, f + jumpLook); k++) {
      postSum += 0.6 * (bassEnv[k] / maxBass) + 0.4 * (fullEnv[k] / maxFull);
      postCnt++;
    }
    const preMean = preSum / Math.max(1, preCnt);
    const postMean = postSum / Math.max(1, postCnt);
    const dropMetric = (postMean - preMean * 0.65) + 0.65 * score[f];
    if (dropMetric > bestDropScore) {
      bestDropScore = dropMetric;
      bestDropIdx = f;
    }
  }

  // Snap dropTime to closest strong beat within +/-0.18s if available
  let dropTime = Number(Math.max(dropMinSec, Math.min(dropMaxSec, bestDropIdx * frameDt)).toFixed(3));
  let bestBeatSnap = dropTime;
  let bestDist = 0.18;
  for (const b of beatTimes) {
    if (b >= dropMinSec - 0.1 && b <= dropMaxSec + 0.1) {
      const d = Math.abs(b - dropTime);
      if (d <= bestDist) {
        bestDist = d;
        bestBeatSnap = b;
      }
    }
  }
  dropTime = bestBeatSnap;

  return { durationSec, beatTimes, dropTime };
}

/**
 * Deterministic frame choreographer shared identically by live 60fps WebGL2 preview and MP4 export.
 */
export function computeBlurPulseState(
  tSec: number,
  durationSec: number,
  beatTimes: number[],
  dropTime: number
): BlurPulseFrameState {
  const dur = Math.max(1.0, durationSec);
  const t = Math.max(0, Math.min(dur, tSec));

  // Layer 2: Film intro (0..1s) & outro (last 1s) fade blur & dark
  const fadeIn = t < 1.0 ? 1.0 - outCubic(t / 1.0) : 0.0;
  const rem = dur - t;
  const fadeOut = rem < 1.0 ? 1.0 - outCubic(rem / 1.0) : 0.0;
  const fadeBlur = Math.max(fadeIn, fadeOut);
  const fadeDark = clamp01(Math.max(fadeIn * 0.85, fadeOut * 0.9));

  // Layer 4: Beat Blur-Pulse (0.15s envelope per beat)
  let pulseAmount = 0.0;
  const pulseWindow = 0.15;
  for (let i = beatTimes.length - 1; i >= 0; i--) {
    const dt = t - beatTimes[i];
    if (dt >= 0 && dt <= pulseWindow) {
      const p = dt / pulseWindow;
      // Rapid snap up in first 20%, Out-Cubic settle back to crisp focus
      pulseAmount = p < 0.2 ? p / 0.2 : 1.0 - outCubic((p - 0.2) / 0.8);
      break;
    }
  }

  // Layer 5: Pre-drop rapid dip (-0.12s .. 0) + Drop explosion (0 .. +0.22s)
  let preDropDip = 0.0;
  const dtToDrop = dropTime - t;
  if (dtToDrop > 0 && dtToDrop <= 0.12) {
    preDropDip = 1.0 - dtToDrop / 0.12;
  }

  let dropAmount = 0.0;
  const dtAfterDrop = t - dropTime;
  if (dtAfterDrop >= 0 && dtAfterDrop <= 0.22) {
    const p = dtAfterDrop / 0.22;
    dropAmount = p < 0.12 ? p / 0.12 : 1.0 - outCubic((p - 0.12) / 0.88);
  }

  // Layer 3: Light Leak warm glow boosts softly at intro and right on drop
  const introLeak = t < 1.4 ? Math.sin(clamp01(t / 1.4) * Math.PI) * 0.55 : 0.0;
  const dropLeak =
    dtAfterDrop >= 0 && dtAfterDrop <= 0.65
      ? Math.sin(clamp01(dtAfterDrop / 0.65) * Math.PI) * 0.85
      : 0.0;
  const breathLeak = 0.18 + 0.1 * Math.sin(t * 1.4);
  const lightLeakBoost = clamp01(breathLeak + introLeak + dropLeak);

  return {
    fadeDark,
    fadeBlur,
    pulseAmount,
    preDropDip,
    dropAmount,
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

/**
 * Returns output-timeline timestamps (in seconds) of every cut boundary where one kept clip switches to the next.
 * Impact FX triggers immediately at each cut transition timestamp.
 */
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
