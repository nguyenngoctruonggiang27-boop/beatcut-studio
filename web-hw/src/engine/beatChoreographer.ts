import type {
  BeatChoreography,
  BlurPulseFrameState,
  CutSegment,
  DualDropCandidate,
  FullTrackDualAnalysis,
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

export function formatMinSec(sec: number): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  return `${mins}:${rem.toFixed(1).padStart(4, "0")}`;
}

/**
 * Re-slice beats & relative dropTime inside [musicStartOffset, musicStartOffset + clipDurationSec]
 * without re-decoding audio.
 */
export function sliceDualWindow(
  analysis: Pick<
    FullTrackDualAnalysis,
    "trackDurationSec" | "clipDurationSec" | "allBeatTimes" | "dropCandidates"
  >,
  musicStartOffset: number,
  preferredGlobalDrop?: number
): { musicStartOffset: number; dropTime: number; beatTimes: number[] } {
  const clipDur = Math.max(1.0, analysis.clipDurationSec);
  const maxOff = Math.max(0, analysis.trackDurationSec - 1.0);
  const offset = Number(Math.max(0, Math.min(maxOff, musicStartOffset)).toFixed(2));
  const winEnd = offset + clipDur;

  const beatTimes = analysis.allBeatTimes
    .filter((b) => b >= offset + 0.15 && b <= winEnd - 0.15)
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
    for (const b of beatTimes) {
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

  return { musicStartOffset: offset, dropTime, beatTimes };
}

/**
 * Scan the ENTIRE AudioBuffer to find up to 3 top structural "Build-Up -> Drop" candidates:
 * 1) Strongest bass/RMS contrast vs preceding 1.5s-4.5s build-up (and optional 0.1-0.6s pre-drop breath)
 * 2) Sustained post-drop energy >= 4s-6s (rejects lone intro hits)
 * 3) Auto-computes lead-in musicStartOffset (4.0s-6.5s before Drop, beat-snapped) or 0s for short tracks
 */
export function analyzeFullTrackForDualPhoto(
  mono: Float32Array,
  sampleRate: number,
  clipDurationSec = 15
): FullTrackDualAnalysis {
  const sr = Math.max(8000, sampleRate);
  const trackDurationSec = Number(Math.max(0.5, mono.length / sr).toFixed(3));
  const clipDur = Math.min(30, Math.max(1.0, clipDurationSec > 0 ? Math.min(trackDurationSec, clipDurationSec) : 15));

  if (mono.length < 512) {
    const fallbackDrop = Number((clipDur * 0.42).toFixed(3));
    return {
      trackDurationSec,
      clipDurationSec: clipDur,
      musicStartOffset: 0,
      dropTime: fallbackDrop,
      beatTimes: [],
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
  const frameLen = Math.max(96, Math.round(0.020 * effSr));
  const nFrames = Math.max(4, Math.floor(workMono.length / frameLen));
  const frameDt = frameLen / effSr;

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
      const v = Number.isFinite(workMono[start + i]) ? workMono[start + i] : 0;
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
    const normalizedBass = bassEnv[f] / maxBass;
    bassFlux[f] = (delta / maxBass) * (0.4 + 0.6 * normalizedBass);
    if (bassFlux[f] > maxFlux) maxFlux = bassFlux[f];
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
  const maxDropSec = Math.max(minDropSec + 0.2, trackDurationSec - Math.min(clipDur * 0.35, 4.0));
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

  // Deduplicate (>= 8.0s separation) and snap each globalDropTime to nearest true kick onset
  const chosenGlobals: { globalDropTime: number; score: number }[] = [];
  for (const pk of rawPeaks) {
    const rawT = pk.idx * frameDt;
    if (chosenGlobals.some((c) => Math.abs(c.globalDropTime - rawT) < 8.0)) continue;

    // Snap cleanly to the strongest bass onset within [-0.25s, +0.25s]
    let snappedT = Number(rawT.toFixed(3));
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
    const keepFromZero =
      trackDurationSec <= clipDur + 3.0 || (gDrop >= 2.5 && gDrop <= 7.5 && trackDurationSec <= 24.0);

    let offset = 0;
    if (!keepFromZero) {
      const targetLead = clipDur <= 12 ? 4.5 : 5.0;
      const minStart = Math.max(0, gDrop - 6.5);
      const maxStart = Math.max(minStart, gDrop - 4.0);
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
      offset = Number((bestBeat ?? idealStart).toFixed(2));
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

  const topCand = dropCandidates[0];
  const sliced = sliceDualWindow(
    {
      trackDurationSec,
      clipDurationSec: clipDur,
      allBeatTimes,
      dropCandidates,
    },
    topCand.musicStartOffset,
    topCand.globalDropTime
  );

  return {
    trackDurationSec,
    clipDurationSec: clipDur,
    musicStartOffset: sliced.musicStartOffset,
    dropTime: sliced.dropTime,
    beatTimes: sliced.beatTimes,
    allBeatTimes,
    dropCandidates,
    activeCandidateIndex: 0,
  };
}

/**
 * Sequential Full-Screen 9:16 2-Photo Choreographer (CapCut style):
 * - Photo 1 (t < dropTime): 0.33s smooth black/blur intro fade + smooth Ease-In-Out Sine Plus (+) drift
 * - At dropTime: crisp cut to Photo 2 with short 0.17s transition blur (no harsh blackout/RGB split)
 * - Photo 2 (t >= dropTime): subtle ~10-unit upward beat kick + max 1.5% micro-zoom (Medium) + thin vertical motion blur
 * - Ending (last 0.40s): smooth fade-out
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
  const cutT = Math.max(0.4, Math.min(dur - 0.3, dropTime));
  const activePhoto: 0 | 1 = t < cutT ? 0 : 1;

  // Strength multipliers strictly bounded to prevent harsh jitter
  const liftAmp = pulseStrength === "light" ? 0.0045 : pulseStrength === "strong" ? 0.0120 : 0.0075; // ~6 / ~10 / ~16 CapCut units
  const zoomAmp = pulseStrength === "light" ? 0.0080 : pulseStrength === "strong" ? 0.0250 : 0.0150; // 0.8% / 1.5% / 2.5%
  const vBlurScale = pulseStrength === "light" ? 0.55 : pulseStrength === "strong" ? 1.40 : 1.00;
  const glowScale = pulseStrength === "light" ? 0.025 : pulseStrength === "strong" ? 0.055 : 0.040;

  // Opening 0.33s dark fade + 0.36s soft blur release, and ending 0.40s fade
  const fadeInDark = t < 0.33 ? 1.0 - outCubic(t / 0.33) : 0.0;
  const fadeInBlur = t < 0.36 ? (1.0 - outCubic(t / 0.36)) * 0.65 : 0.0;
  const rem = dur - t;
  const fadeOutProg = rem < 0.40 ? 1.0 - outCubic(rem / 0.40) : 0.0;
  const fadeDark = clamp01(Math.max(fadeInDark, fadeOutProg * 0.96));
  const fadeBlur = clamp01(Math.max(fadeInBlur, fadeOutProg * 0.55));

  let transitionBlur = 0.0;
  let verticalBlur = 0.0;
  let pulseAmount = 0.0;
  let beatGlow = 0.0;
  let breathZoom = 1.0;
  let swayX = 0.0;
  let swayY = 0.0;
  let dropFlash = 0.0;

  if (activePhoto === 0) {
    // Photo 1: smooth Plus (+) trajectory: Center -> Up -> Center -> Right -> Center -> Down -> Center -> Left -> Center
    let cycleSec = 3.2;
    if (beatTimes.length >= 3) {
      const diffs: number[] = [];
      for (let i = 1; i < beatTimes.length; i++) {
        const d = beatTimes[i] - beatTimes[i - 1];
        if (d > 0.25 && d < 1.5) diffs.push(d);
      }
      if (diffs.length > 0) {
        diffs.sort((a, b) => a - b);
        const medDt = diffs[Math.floor(diffs.length / 2)];
        cycleSec = Math.max(2.4, Math.min(4.0, medDt * 4.0));
      }
    }

    const phase = ((t % cycleSec) / cycleSec) * 4.0;
    const branch = Math.floor(phase) % 4;
    const u = phase - Math.floor(phase);
    // Ease-In-Out Sine out-and-back: 0 -> 1 -> 0 with C1 continuity at turns
    const arm = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * u));
    const plusAmp = 0.015; // 1.5% frame width/height

    if (branch === 0) {
      swayY = -plusAmp * arm;
    } else if (branch === 1) {
      swayX = plusAmp * arm;
    } else if (branch === 2) {
      swayY = plusAmp * arm;
    } else {
      swayX = -plusAmp * arm;
    }

    breathZoom = 1.0 + 0.004 * Math.sin(t * 0.9);

    // Whisper-thin beat cushion for beats strictly inside Photo 1 after intro
    let lastBeat1 = -1;
    for (let i = beatTimes.length - 1; i >= 0; i--) {
      if (beatTimes[i] <= t && beatTimes[i] < cutT - 0.05) {
        lastBeat1 = beatTimes[i];
        break;
      }
    }
    if (lastBeat1 >= 0 && t > 0.35) {
      const dtB = t - lastBeat1;
      if (dtB >= 0 && dtB <= 0.14) {
        const raw = dtB < 0.025 ? dtB / 0.025 : 1.0 - outCubic((dtB - 0.025) / 0.115);
        pulseAmount = clamp01(raw * 0.16 * vBlurScale);
        beatGlow = pulseAmount * 0.12;
      }
    }
  } else {
    // Photo 2: crisp cut transition blur (0.17s) + upward beat kicks (~10 CapCut units)
    const dtAfterCut = t - cutT;
    if (dtAfterCut >= 0 && dtAfterCut <= 0.17) {
      transitionBlur = 1.0 - outCubic(dtAfterCut / 0.17);
      dropFlash = transitionBlur;
    }

    // Collect kicks strictly belonging to Photo 2 (cutT landing + beats >= cutT + 0.14)
    let lastKickT = cutT;
    for (let i = beatTimes.length - 1; i >= 0; i--) {
      const bt = beatTimes[i];
      if (bt <= t && bt >= cutT + 0.14) {
        lastKickT = bt;
        break;
      }
    }
    const dtKick = Math.max(0, t - lastKickT);

    // Upward Y lift envelope: 0..0.036s attack -> 0.036..0.21s Ease-Out Cubic/Quart return
    let kickEnv = 0.0;
    if (dtKick <= 0.036) {
      kickEnv = outCubic(dtKick / 0.036);
    } else if (dtKick <= 0.21) {
      const pR = (dtKick - 0.036) / (0.21 - 0.036);
      const oneMinus = Math.max(0, 1.0 - pR);
      kickEnv = 0.5 * (Math.pow(oneMinus, 3) + Math.pow(oneMinus, 4));
    }

    // Subtle zoom envelope: 0..0.032s -> 0.18s
    let zoomEnv = 0.0;
    if (dtKick <= 0.032) {
      zoomEnv = outCubic(dtKick / 0.032);
    } else if (dtKick <= 0.18) {
      const pR = (dtKick - 0.032) / (0.18 - 0.032);
      const oneMinus = Math.max(0, 1.0 - pR);
      zoomEnv = 0.5 * (Math.pow(oneMinus, 3) + Math.pow(oneMinus, 4));
    }

    // Thin vertical motion blur envelope: 0..0.024s -> 0.135s
    let vBlurEnv = 0.0;
    if (dtKick <= 0.024) {
      vBlurEnv = outCubic(dtKick / 0.024);
    } else if (dtKick <= 0.135) {
      const pR = (dtKick - 0.024) / (0.135 - 0.024);
      vBlurEnv = 1.0 - outCubic(pR);
    }

    swayX = 0.001 * Math.sin(t * 0.8);
    swayY = -liftAmp * kickEnv + 0.001 * Math.cos(t * 0.7);
    breathZoom = 1.0 + 0.015 * transitionBlur + zoomAmp * zoomEnv;
    verticalBlur = vBlurEnv * vBlurScale;
    pulseAmount = vBlurEnv * 0.14 * vBlurScale;
    beatGlow = kickEnv * glowScale;
  }

  // Soft understated Warm Light Leak (gentle during intro/cut, never loud)
  const dtAfterCutAll = t - cutT;
  const introLeak = t < 1.2 ? (1.0 - outCubic(t / 1.2)) * 0.35 : 0.0;
  const cutLeak = dtAfterCutAll >= 0 && dtAfterCutAll <= 0.45 ? Math.sin(clamp01(dtAfterCutAll / 0.45) * Math.PI) * 0.30 : 0.0;
  const ambientLeak = 0.12 + 0.06 * Math.sin(t * 1.1);
  const lightLeakBoost = clamp01(ambientLeak + introLeak + cutLeak);

  return {
    activePhoto,
    fadeDark,
    fadeBlur,
    transitionBlur,
    verticalBlur,
    pulseAmount,
    beatGlow,
    breathZoom,
    swayX,
    swayY,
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
