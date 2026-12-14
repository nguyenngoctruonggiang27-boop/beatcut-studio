import { extractKickAndMidEnvelopes } from "./beatChoreographer";
import type { FullTrackDualAnalysis, MusicTelemetry } from "./types";

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function p95Sorted(vals: Float32Array): number {
  if (vals.length === 0) return 0;
  const copy = Float32Array.from(vals).sort();
  return copy[Math.min(copy.length - 1, Math.floor(0.95 * (copy.length - 1)))];
}

export function analyzeMusicTelemetry(
  mono: Float32Array,
  sampleRate: number,
  analysis: FullTrackDualAnalysis
): MusicTelemetry {
  const sr = Math.max(8000, sampleRate);
  const clipDur = Math.max(1.0, analysis.clipDurationSec || 15);
  const bpm = Math.max(65, Math.min(175, analysis.bpm || 124));
  const drop = clamp(analysis.dropTime || clipDur * 0.4, 0.2, clipDur - 0.2);

  const s0 = clamp(Math.floor((analysis.musicStartOffset || 0) * sr), 0, mono.length);
  const s1 = clamp(Math.floor(((analysis.musicStartOffset || 0) + clipDur) * sr), s0, mono.length);
  const clip = mono.subarray(s0, s1);

  const env = extractKickAndMidEnvelopes(clip, sr);
  let dropContrastDb = 0;
  let hasStrongDrop = false;

  if (env && env.nFrames > 4) {
    const pre0 = Math.max(0, Math.floor(Math.max(0, drop - 2.5) / env.hopDt));
    const pre1 = clamp(Math.floor(drop / env.hopDt), 1, env.nFrames);
    const post0 = clamp(Math.floor(drop / env.hopDt), 0, env.nFrames - 1);
    const post1 = clamp(Math.ceil(Math.min(clipDur, drop + 2.5) / env.hopDt), post0 + 1, env.nFrames);

    let preSum = 0;
    for (let f = pre0; f < pre1; f++) preSum += env.kickRms[f];
    const preMean = pre1 > pre0 ? preSum / (pre1 - pre0) : 0;

    const postSlice = env.kickRms.subarray(post0, post1);
    let postSum = 0;
    for (let f = 0; f < postSlice.length; f++) postSum += postSlice[f];
    const postMean = postSlice.length > 0 ? postSum / postSlice.length : 0;
    const postSorted = Float32Array.from(postSlice).sort();
    const postP90 = postSorted.length > 0 ? postSorted[Math.floor(0.9 * (postSorted.length - 1))] : 0;

    dropContrastDb = Number(
      clamp(20 * Math.log10(Math.max(postMean, 1e-5) / Math.max(preMean, 1e-5)), -20, 40).toFixed(2)
    );
    hasStrongDrop =
      dropContrastDb >= 5.5 && env.p95KickEnergy >= 0.025 && postP90 >= 0.35 * env.p95KickEnergy;
  }

  // Full-band 10ms RMS onset flux to catch fast stutter repeats right before Drop
  let hasStutterIntro = false;
  let stutterTimes: number[] = [];
  const hopLen = Math.max(80, Math.round(0.01 * sr));
  const n10 = Math.floor(clip.length / hopLen);
  if (n10 >= 12) {
    const hopDt10 = hopLen / sr;
    const rms10 = new Float32Array(n10);
    for (let f = 0; f < n10; f++) {
      let sq = 0;
      const base = f * hopLen;
      for (let i = 0; i < hopLen; i++) {
        const v = clip[base + i];
        if (Number.isFinite(v)) sq += v * v;
      }
      rms10[f] = Math.sqrt(sq / hopLen);
    }
    const flux10 = new Float32Array(n10);
    for (let f = 1; f < n10; f++) {
      flux10[f] = Math.max(0, rms10[f] - rms10[f - 1]);
    }
    const fluxThresh = Math.max(0.25 * p95Sorted(flux10), 1e-4);

    const fStart = clamp(Math.floor(Math.max(0, drop - 2.0) / hopDt10), 1, n10 - 2);
    const fEnd = clamp(Math.floor(drop / hopDt10), fStart, n10 - 2);
    const peaks: { t: number; v: number }[] = [];
    for (let f = fStart; f <= fEnd; f++) {
      if (flux10[f] > fluxThresh && flux10[f] >= flux10[f - 1] && flux10[f] > flux10[f + 1]) {
        const t = Number((f * hopDt10).toFixed(3));
        if (peaks.length === 0 || t - peaks[peaks.length - 1].t >= 0.09) {
          peaks.push({ t, v: flux10[f] });
        } else if (flux10[f] > peaks[peaks.length - 1].v) {
          peaks[peaks.length - 1] = { t, v: flux10[f] };
        }
      }
    }

    if (peaks.length >= 4) {
      let runStart = 0;
      let runLen = 0;
      let bestStart = 0;
      let bestLen = 0;
      for (let i = 1; i < peaks.length; i++) {
        const gap = peaks[i].t - peaks[i - 1].t;
        if (gap >= 0.12 && gap <= 0.24) {
          if (runLen === 0) runStart = i - 1;
          runLen++;
          if (runLen > bestLen) {
            bestLen = runLen;
            bestStart = runStart;
          }
        } else {
          runLen = 0;
        }
      }
      if (bestLen >= 3) {
        hasStutterIntro = true;
        stutterTimes = peaks.slice(bestStart, bestStart + bestLen + 1).map((p) => p.t);
      }
    }
  }

  // Per-second energy timeline (max 25 points)
  const nBins = Math.min(25, Math.max(1, Math.floor(clipDur)));
  const rawSecRms: number[] = [];
  let maxSecRms = 1e-5;
  for (let sec = 0; sec < nBins; sec++) {
    const a = clamp(Math.floor(sec * sr), 0, clip.length);
    const b = clamp(Math.floor((sec + 1) * sr), a, clip.length);
    let sq = 0;
    for (let i = a; i < b; i++) {
      const v = clip[i];
      if (Number.isFinite(v)) sq += v * v;
    }
    const r = b > a ? Math.sqrt(sq / (b - a)) : 0;
    rawSecRms.push(r);
    if (r > maxSecRms) maxSecRms = r;
  }
  const energyTimeline = rawSecRms.map((v) => Number((v / maxSecRms).toFixed(2)));

  let preE = 0;
  let preN = 0;
  let postE = 0;
  let postN = 0;
  for (let i = 0; i < energyTimeline.length; i++) {
    if (i + 0.5 < drop) {
      preE += energyTimeline[i];
      preN++;
    } else {
      postE += energyTimeline[i];
      postN++;
    }
  }
  const preDropEnergy = Number((preN > 0 ? preE / preN : 0).toFixed(3));
  const postDropEnergy = Number((postN > 0 ? postE / postN : 0).toFixed(3));

  const kickCoverageRatio = Number(
    clamp(((analysis.kickTimes?.length || 0) * (60 / bpm)) / Math.max(0.5, clipDur), 0, 1).toFixed(3)
  );

  return {
    bpm,
    introDuration: Number(drop.toFixed(3)),
    dropTime: Number(drop.toFixed(3)),
    clipDurationSec: Number(clipDur.toFixed(3)),
    dropContrastDb,
    hasStrongDrop,
    hasStutterIntro,
    stutterTimes,
    kickCoverageRatio,
    energyTimeline,
    preDropEnergy,
    postDropEnergy,
  };
}
