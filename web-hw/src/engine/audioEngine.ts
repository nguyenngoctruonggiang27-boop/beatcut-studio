import type {
  AVSyncResult,
  AudioExtractionResult,
  DemuxedVideoTrack,
  ExtractedAudioTrackMeta,
  MixedAudioPCM,
  MusicScanResult,
  StereoPCM,
  TimeInterval,
} from "./types";
import {
  seekHtmlVideo,
  selectVideoDecoderConfig,
  withDetachedHtmlVideo,
} from "./videoDecoderFallback";

export function sanitizeSample(v: number): number {
  return Number.isFinite(v) ? (v > 1 ? 1 : v < -1 ? -1 : v) : 0;
}

function sampleLinear(arr: Float32Array, exactIdx: number): number {
  if (!Number.isFinite(exactIdx) || exactIdx < 0 || exactIdx >= arr.length) return 0;
  const i0 = Math.floor(exactIdx);
  const frac = exactIdx - i0;
  const s0 = sanitizeSample(arr[i0]);
  const s1 = i0 + 1 < arr.length ? sanitizeSample(arr[i0 + 1]) : s0;
  return s0 + (s1 - s0) * frac;
}

/** Compute max absolute sample across stereo channels (NaN/Infinity safe). */
export function computeStereoPcmPeak(pcm: StereoPCM | MixedAudioPCM): number {
  let peak = 0;
  const l = pcm.left;
  const r = pcm.right;
  for (let i = 0; i < l.length; i++) {
    const v = l[i];
    if (Number.isFinite(v)) {
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
  }
  for (let i = 0; i < r.length; i++) {
    const v = r[i];
    if (Number.isFinite(v)) {
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

export function audioBufferToStereoPCM(buf: AudioBuffer): StereoPCM {
  const len = buf.length;
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  const c0 = buf.getChannelData(0);
  const c1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : c0;
  for (let i = 0; i < len; i++) {
    left[i] = sanitizeSample(c0[i]);
    right[i] = sanitizeSample(c1[i]);
  }
  return { left, right, sampleRate: buf.sampleRate };
}

export interface AudioTrimWindow {
  sourceStartSec: number;
  targetDelaySec: number;
  copyDurationSec: number;
}

/**
 * Exact math port of Python linear_renderer A/V offset compensation:
 * - offsetMs < 0 (game audio delayed behind video): pull audio window FORWARD (+|offset|)
 * - offsetMs > 0 (game audio early): shift window backward or insert leading silence
 */
export function computeGameAudioTrimWindow(
  segStartSec: number,
  segDurationSec: number,
  offsetMs: number,
  maxSourceDurSec: number
): AudioTrimWindow {
  const offsetSec = offsetMs / 1000.0;
  if (offsetSec < 0) {
    const shift = Math.abs(offsetSec);
    const aStart = Math.min(maxSourceDurSec, segStartSec + shift);
    const aEnd = Math.min(maxSourceDurSec, segStartSec + segDurationSec + shift);
    return {
      sourceStartSec: aStart,
      targetDelaySec: 0,
      copyDurationSec: Math.max(0, aEnd - aStart),
    };
  }
  if (offsetSec > 0) {
    if (segStartSec >= offsetSec) {
      const aStart = segStartSec - offsetSec;
      const aEnd = Math.min(maxSourceDurSec, aStart + segDurationSec);
      return {
        sourceStartSec: aStart,
        targetDelaySec: 0,
        copyDurationSec: Math.max(0, aEnd - aStart),
      };
    }
    const leadSec = offsetSec - segStartSec;
    const avail = Math.max(0, segDurationSec - leadSec);
    return {
      sourceStartSec: 0,
      targetDelaySec: leadSec,
      copyDurationSec: Math.min(maxSourceDurSec, avail),
    };
  }
  const aEnd = Math.min(maxSourceDurSec, segStartSec + segDurationSec);
  return {
    sourceStartSec: segStartSec,
    targetDelaySec: 0,
    copyDurationSec: Math.max(0, aEnd - segStartSec),
  };
}

/** Simple 2nd-order Butterworth bandpass biquad filter for 40-160Hz bass or >400Hz highpass. */
function applyBiquadFilter(
  input: Float32Array,
  sampleRate: number,
  mode: "bandpass_bass" | "highpass_gun"
): Float32Array {
  const out = new Float32Array(input.length);
  const f0 = mode === "bandpass_bass" ? 90.0 : 450.0;
  const q = mode === "bandpass_bass" ? 0.85 : 0.707;
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  if (mode === "bandpass_bass") {
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
  } else {
    b0 = (1 + cosW) / 2;
    b1 = -(1 + cosW);
    b2 = (1 + cosW) / 2;
  }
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
    const x0 = input[i];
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
 * Pure PCM Smart Music Scanner (port of beat_engine/music_scanner.py).
 */
export function scanMusicPCM(
  mono: Float32Array,
  sampleRate: number,
  targetVideoDuration = 0,
  numBins = 600
): MusicScanResult {
  const durationSec = mono.length / Math.max(1, sampleRate);
  const waveformPeaks: number[] = new Array(numBins).fill(0);
  if (mono.length > 0) {
    const step = Math.max(1, Math.floor(mono.length / numBins));
    let globalPeak = 1e-6;
    for (let b = 0; b < numBins; b++) {
      const i0 = b * step;
      const i1 = Math.min(mono.length, i0 + step);
      let mx = 0;
      for (let i = i0; i < i1; i++) {
        const v = Math.abs(mono[i]);
        if (v > mx) mx = v;
      }
      waveformPeaks[b] = mx;
      if (mx > globalPeak) globalPeak = mx;
    }
    for (let b = 0; b < numBins; b++) {
      waveformPeaks[b] = Number((waveformPeaks[b] / globalPeak).toFixed(4));
    }
  }

  if (mono.length < 256 || durationSec <= 0.1) {
    return {
      durationSec: Math.max(0, durationSec),
      silenceEndSec: 0,
      vocalOrBeatInSec: 0,
      hypeDropStartSec: 0,
      hypeZoneStartSec: 0,
      hypeZoneEndSec: Math.max(0, durationSec),
      waveformPeaks,
    };
  }

  const frameLen = Math.max(256, Math.round(0.05 * sampleRate)); // 50ms
  const nFrames = Math.max(1, Math.floor(mono.length / frameLen));
  const frameDt = frameLen / sampleRate;
  const bass = applyBiquadFilter(mono, sampleRate, "bandpass_bass");

  const rmsEnv = new Float32Array(nFrames);
  const bassEnv = new Float32Array(nFrames);
  const onsetEnv = new Float32Array(nFrames);

  let peakRms = 1e-6;
  let peakBass = 1e-6;
  let peakOnset = 1e-6;

  for (let f = 0; f < nFrames; f++) {
    const start = f * frameLen;
    let sumSq = 0;
    let bassSq = 0;
    for (let i = 0; i < frameLen; i++) {
      const v = mono[start + i];
      const bv = bass[start + i];
      sumSq += v * v;
      bassSq += bv * bv;
    }
    const r = Math.sqrt(sumSq / frameLen);
    const bs = Math.sqrt(bassSq / frameLen);
    rmsEnv[f] = r;
    bassEnv[f] = bs;
    const on = f > 0 ? Math.max(0, r - rmsEnv[f - 1]) : 0;
    onsetEnv[f] = on;
    if (r > peakRms) peakRms = r;
    if (bs > peakBass) peakBass = bs;
    if (on > peakOnset) peakOnset = on;
  }

  // 1. Leading silence end (>=3 consecutive 50ms frames above threshold)
  const silThresh = Math.max(0.012, 0.08 * peakRms);
  let silenceEndIdx = 0;
  let consec = 0;
  for (let i = 0; i < nFrames; i++) {
    if (rmsEnv[i] >= silThresh) {
      consec++;
      if (consec >= 3) {
        silenceEndIdx = Math.max(0, i - 2);
        break;
      }
    } else {
      consec = 0;
    }
  }
  const silenceEndSec = Number((silenceEndIdx * frameDt).toFixed(3));

  // 2. Beat / vocal entry
  const entryThresh = Math.max(0.025, 0.22 * peakRms);
  let vocalIdx = silenceEndIdx;
  for (let i = silenceEndIdx; i < nFrames; i++) {
    if (rmsEnv[i] >= entryThresh || onsetEnv[i] >= 0.35 * peakOnset) {
      vocalIdx = i;
      break;
    }
  }
  const vocalOrBeatInSec = Number((vocalIdx * frameDt).toFixed(3));

  // 3. Hype drop sliding window (4.0s) constrained so music covers targetVideoDuration
  const hypeScore = new Float32Array(nFrames);
  for (let i = 0; i < nFrames; i++) {
    hypeScore[i] =
      0.4 * (rmsEnv[i] / peakRms) +
      0.4 * (bassEnv[i] / peakBass) +
      0.2 * (onsetEnv[i] / peakOnset);
  }

  const winFrames = Math.max(4, Math.min(nFrames, Math.round(4.0 / frameDt)));
  const maxValidSec =
    targetVideoDuration > 0
      ? Math.max(silenceEndSec, Math.min(durationSec * 0.45, durationSec - targetVideoDuration))
      : Math.max(silenceEndSec, durationSec - 4.0);
  const maxSearchIdx = Math.min(
    nFrames,
    Math.max(silenceEndIdx + winFrames + 1, Math.round(maxValidSec / frameDt) + winFrames)
  );

  let bestWinStart = silenceEndIdx;
  let bestMean = -1;
  if (maxSearchIdx - silenceEndIdx > winFrames) {
    for (let s = silenceEndIdx; s <= maxSearchIdx - winFrames; s++) {
      let sum = 0;
      for (let k = 0; k < winFrames; k++) sum += hypeScore[s + k];
      const mean = sum / winFrames;
      if (mean > bestMean) {
        bestMean = mean;
        bestWinStart = s;
      }
    }
  }

  const backFrames = Math.round(1.5 / frameDt);
  const fwdFrames = Math.round(1.5 / frameDt);
  const maxValidIdx = Math.max(silenceEndIdx, Math.round(maxValidSec / frameDt));
  const s0 = Math.max(silenceEndIdx, bestWinStart - backFrames);
  const s1 = Math.min(nFrames, maxValidIdx + 1, bestWinStart + fwdFrames);

  let dropIdx = Math.min(bestWinStart, maxValidIdx);
  if (s1 - s0 >= 3) {
    let localPeak = 0;
    for (let i = s0; i < s1; i++) {
      if (hypeScore[i] > localPeak) localPeak = hypeScore[i];
    }
    for (let i = s0; i < s1; i++) {
      if (hypeScore[i] >= 0.55 * localPeak) {
        dropIdx = i;
        break;
      }
    }
  }

  const rawDropSec = Math.min(maxValidSec, dropIdx * frameDt);
  const hypeDropStartSec = Number(Math.max(silenceEndSec, rawDropSec - 0.5).toFixed(3));
  const hypeZoneStartSec = Number(Math.max(0, rawDropSec).toFixed(3));
  const hypeZoneEndSec = Number(
    Math.min(durationSec, hypeZoneStartSec + Math.max(4.0, durationSec * 0.25)).toFixed(3)
  );

  return {
    durationSec: Number(durationSec.toFixed(4)),
    silenceEndSec,
    vocalOrBeatInSec,
    hypeDropStartSec,
    hypeZoneStartSec,
    hypeZoneEndSec,
    waveformPeaks,
  };
}

function zscorePositive(arr: Float32Array): Float32Array {
  const out = new Float32Array(arr.length);
  if (arr.length < 10) return out;
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  const mean = sum / arr.length;
  let sq = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - mean;
    sq += d * d;
  }
  const std = Math.sqrt(sq / arr.length);
  if (std <= 1e-6) return out;
  for (let i = 0; i < arr.length; i++) {
    out[i] = Math.max(0, (arr[i] - mean) / std);
  }
  return out;
}

/** Cross-correlation offset estimator in [-600ms, +600ms] at 100Hz (10ms bins). */
export function estimateAVOffsetFromSignals(
  audioOnset100Hz: Float32Array,
  visualSpikes100Hz: Float32Array,
  searchMs = 600,
  stepMs = 10
): AVSyncResult {
  const n = Math.min(audioOnset100Hz.length, visualSpikes100Hz.length);
  if (n < 150) {
    return {
      recommendedOffsetMs: 0,
      detectedLagMs: 0,
      confidence: 0,
      reliable: false,
      message: "Đoạn gameplay quá ngắn để bắt tương quan tiếng súng.",
    };
  }
  const aSig = zscorePositive(audioOnset100Hz.subarray(0, n));
  const vSig = zscorePositive(visualSpikes100Hz.subarray(0, n));

  let maxA = 0;
  let maxV = 0;
  let sumA2 = 0;
  let sumV2 = 0;
  for (let i = 0; i < n; i++) {
    if (aSig[i] > maxA) maxA = aSig[i];
    if (vSig[i] > maxV) maxV = vSig[i];
    sumA2 += aSig[i] * aSig[i];
    sumV2 += vSig[i] * vSig[i];
  }
  if (maxA < 1.5 || maxV < 1.5) {
    return {
      recommendedOffsetMs: 0,
      detectedLagMs: 0,
      confidence: 0,
      reliable: false,
      message: "Không đủ xung tiếng súng/hình ảnh rõ rệt — giữ nguyên 0ms.",
    };
  }

  const denom = Math.sqrt(sumA2 * sumV2) + 1e-6;
  const maxLag = Math.max(1, Math.floor(searchMs / stepMs));
  const scores: { lag: number; score: number }[] = [];

  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const vStart = lag >= 0 ? 0 : -lag;
    const aStart = lag >= 0 ? lag : 0;
    const len = n - Math.abs(lag);
    if (len < 50) continue;
    let dot = 0;
    for (let i = 0; i < len; i++) {
      dot += vSig[vStart + i] * aSig[aStart + i];
    }
    scores.push({ lag, score: dot / denom });
  }

  if (scores.length === 0) {
    return {
      recommendedOffsetMs: 0,
      detectedLagMs: 0,
      confidence: 0,
      reliable: false,
      message: "Không tính được tương quan âm-hình — giữ nguyên 0ms.",
    };
  }

  let best = scores[0];
  const sortedVals = scores.map((s) => s.score).sort((a, b) => a - b);
  for (const s of scores) {
    if (s.score > best.score) best = s;
  }
  const med = sortedVals[Math.floor(sortedVals.length / 2)];
  let sMean = 0;
  for (const v of sortedVals) sMean += v;
  sMean /= sortedVals.length;
  let sSq = 0;
  for (const v of sortedVals) sSq += (v - sMean) * (v - sMean);
  const stdScore = Math.sqrt(sSq / sortedVals.length) + 1e-6;
  const marginZ = Math.max(0, (best.score - med) / stdScore);
  const confidence = Math.min(
    1,
    0.55 * Math.min(1, best.score * 2.2) + 0.45 * Math.min(1, marginZ / 5.0)
  );

  const lagMs = best.lag * stepMs;
  if (confidence < 0.22 || best.score < 0.08) {
    return {
      recommendedOffsetMs: 0,
      detectedLagMs: lagMs,
      confidence: Number(confidence.toFixed(3)),
      reliable: false,
      message: `Độ tin cậy thấp (${Math.round(confidence * 100)}%) — giữ nguyên 0ms.`,
    };
  }

  const recMs = Math.max(-searchMs, Math.min(searchMs, -lagMs));
  if (Math.abs(recMs) <= 15) {
    return {
      recommendedOffsetMs: 0,
      detectedLagMs: lagMs,
      confidence: Number(confidence.toFixed(3)),
      reliable: true,
      message: `Âm thanh game đã khớp khá chuẩn (lệch ~${lagMs}ms) -> Giữ 0ms.`,
    };
  }
  const msg =
    recMs < 0
      ? `Phát hiện tiếng súng trễ ~${Math.abs(recMs)}ms -> Đã tự bù ${recMs}ms.`
      : `Phát hiện tiếng súng sớm ~${recMs}ms -> Đã tự bù +${recMs}ms.`;

  return {
    recommendedOffsetMs: recMs,
    detectedLagMs: lagMs,
    confidence: Number(confidence.toFixed(3)),
    reliable: true,
    message: msg,
  };
}

export function audioBufferToMono(buf: AudioBuffer): Float32Array {
  const ch = buf.numberOfChannels;
  const len = buf.length;
  if (ch === 1) return buf.getChannelData(0).slice();
  const mono = new Float32Array(len);
  const c0 = buf.getChannelData(0);
  const c1 = buf.getChannelData(1);
  for (let i = 0; i < len; i++) mono[i] = 0.5 * (c0[i] + c1[i]);
  return mono;
}

/** Decode audio from audio OR video (MP4/MOV) file via Web Audio API. */
export async function decodeAudioFromFile(file: File): Promise<AudioBuffer | null> {
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

  const rawBuf = await file.arrayBuffer();
  const freshCopy = rawBuf.slice(0);

  const decodeWithCtx = (ctx: BaseAudioContext): Promise<AudioBuffer> =>
    new Promise<AudioBuffer>((resolve, reject) => {
      try {
        const p = ctx.decodeAudioData(
          freshCopy.slice(0),
          (decoded) => resolve(decoded),
          (err) => reject(err || new Error("Không giải mã được track âm thanh."))
        );
        if (p && typeof p.then === "function") {
          p.then(resolve, reject);
        }
      } catch (err) {
        reject(err);
      }
    });

  if (OfflineCtx) {
    try {
      const off = new OfflineCtx(2, 48000, 48000);
      return await decodeWithCtx(off);
    } catch {
      // Fallback to AudioContext if OfflineAudioContext decode rejects
    }
  }
  if (!AudioCtx) throw new Error("Trình duyệt không hỗ trợ Web Audio API.");
  const ctx = new AudioCtx();
  try {
    return await decodeWithCtx(ctx);
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function decodeAudioBufferFromArrayBuffer(rawBuf: ArrayBuffer): Promise<AudioBuffer> {
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

  const copy = rawBuf.slice(0);
  const decodeWithCtx = (ctx: BaseAudioContext): Promise<AudioBuffer> =>
    new Promise<AudioBuffer>((resolve, reject) => {
      try {
        const p = ctx.decodeAudioData(
          copy.slice(0),
          (decoded) => resolve(decoded),
          (err) => reject(err || new Error("Không giải mã được track âm thanh."))
        );
        if (p && typeof p.then === "function") {
          p.then(resolve, reject);
        }
      } catch (err) {
        reject(err);
      }
    });

  if (OfflineCtx) {
    try {
      const off = new OfflineCtx(2, 48000, 48000);
      return await decodeWithCtx(off);
    } catch {
      // Fallback to AudioContext
    }
  }
  if (!AudioCtx) throw new Error("Trình duyệt không hỗ trợ Web Audio API.");
  const ctx = new AudioCtx();
  try {
    return await decodeWithCtx(ctx);
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * Compute mean & peak dBFS across stereo channels and apply the shared OBS silence threshold:
 * `max_volume <= -60.0 dB` or `mean_volume <= -75.0 dB`.
 */
export function computeStereoRmsAndPeakDb(
  left: Float32Array,
  right?: Float32Array
): { meanVolumeDb: number; maxVolumeDb: number; isSilent: boolean } {
  const len = left.length;
  if (len === 0) {
    return { meanVolumeDb: -91.0, maxVolumeDb: -91.0, isSilent: true };
  }
  const hasR = right && right.length === len;
  let sumSq = 0;
  let count = 0;
  let peak = 0;
  for (let i = 0; i < len; i++) {
    const l = sanitizeSample(left[i]);
    const al = Math.abs(l);
    if (al > peak) peak = al;
    sumSq += l * l;
    count++;
    if (hasR) {
      const r = sanitizeSample(right[i]);
      const ar = Math.abs(r);
      if (ar > peak) peak = ar;
      sumSq += r * r;
      count++;
    }
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  const meanDb = Math.max(-91.0, 20 * Math.log10(Math.max(1e-5, rms)));
  const maxDb = Math.max(-91.0, 20 * Math.log10(Math.max(1e-5, peak)));
  const isSilent = maxDb <= -60.0 || meanDb <= -75.0;
  return {
    meanVolumeDb: Number(meanDb.toFixed(2)),
    maxVolumeDb: Number(maxDb.toFixed(2)),
    isSilent,
  };
}

export interface RawAudioPcmChunk {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  timestampSec: number;
  durationSec?: number;
}

/**
 * Stitch decoded audio chunks onto a clean 48kHz stereo timeline while dropping negative-CTS
 * pre-roll samples (`timestamp < 0`) so OBS Hybrid MP4 `use_negative_cts=1` never desyncs.
 */
export function stitchAudioChunksToStereo48kPCM(chunks: RawAudioPcmChunk[]): StereoPCM {
  const targetRate = 48000;
  const placed: Array<{ startFrame: number; left: Float32Array; right: Float32Array }> = [];
  let cursorFrame = 0;
  let maxEndFrame = 0;

  for (const ch of chunks) {
    const sr = Math.max(8000, Math.round(ch.sampleRate || targetRate));
    const srcLen = Math.min(ch.left.length, ch.right.length);
    if (srcLen <= 0) continue;

    const rawDur = ch.durationSec && ch.durationSec > 0 ? ch.durationSec : srcLen / sr;
    const rawTs = Number.isFinite(ch.timestampSec) ? ch.timestampSec : 0;
    if (rawTs + rawDur <= 0) continue;

    let trimStartSamples = 0;
    let effectiveStartSec = rawTs;
    if (rawTs < 0) {
      trimStartSamples = Math.min(srcLen, Math.round(-rawTs * sr));
      effectiveStartSec = 0;
    }
    const availSrc = srcLen - trimStartSamples;
    if (availSrc <= 0) continue;

    const dstLen = Math.max(1, Math.round((availSrc / sr) * targetRate));
    const outL = new Float32Array(dstLen);
    const outR = new Float32Array(dstLen);

    if (sr === targetRate) {
      for (let i = 0; i < dstLen; i++) {
        const sIdx = Math.min(srcLen - 1, trimStartSamples + i);
        outL[i] = sanitizeSample(ch.left[sIdx]);
        outR[i] = sanitizeSample(ch.right[sIdx]);
      }
    } else {
      const ratio = sr / targetRate;
      for (let i = 0; i < dstLen; i++) {
        const exact = trimStartSamples + i * ratio;
        outL[i] = sampleLinear(ch.left, exact);
        outR[i] = sampleLinear(ch.right, exact);
      }
    }

    let dstStart = Math.max(0, Math.round(effectiveStartSec * targetRate));
    if (Math.abs(dstStart - cursorFrame) <= 16) {
      dstStart = cursorFrame;
    }
    cursorFrame = dstStart + dstLen;
    if (cursorFrame > maxEndFrame) maxEndFrame = cursorFrame;
    placed.push({ startFrame: dstStart, left: outL, right: outR });
  }

  const totalFrames = Math.max(1, maxEndFrame);
  const left = new Float32Array(totalFrames);
  const right = new Float32Array(totalFrames);
  for (const p of placed) {
    left.set(p.left, p.startFrame);
    right.set(p.right, p.startFrame);
  }
  return { left, right, sampleRate: targetRate };
}

export function stereoPcmToAudioBuffer(pcm: StereoPCM): AudioBuffer {
  const sr = Math.max(8000, Math.round(pcm.sampleRate || 48000));
  const len = Math.max(1, pcm.left.length);
  const OfflineCtx =
    typeof window !== "undefined"
      ? window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext
      : undefined;
  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      : undefined;

  let buf: AudioBuffer;
  if (OfflineCtx) {
    const off = new OfflineCtx(2, len, sr);
    buf = off.createBuffer(2, len, sr);
  } else if (AudioCtx) {
    const ctx = new AudioCtx();
    try {
      buf = ctx.createBuffer(2, len, sr);
    } finally {
      ctx.close().catch(() => {});
    }
  } else {
    throw new Error("Trình duyệt không hỗ trợ tạo AudioBuffer.");
  }
  buf.getChannelData(0).set(pcm.left.subarray(0, len));
  buf.getChannelData(1).set(pcm.right.subarray(0, len));
  return buf;
}

function buildTrackMetaFallback(buf: AudioBuffer): ExtractedAudioTrackMeta[] {
  const pcm = audioBufferToStereoPCM(buf);
  const stats = computeStereoRmsAndPeakDb(pcm.left, pcm.right);
  return [
    {
      index: 0,
      relativeIndex: 0,
      codec: "audio",
      channels: buf.numberOfChannels,
      sampleRate: buf.sampleRate,
      startTimeSec: 0,
      title: "Track 1",
      meanVolumeDb: stats.meanVolumeDb,
      maxVolumeDb: stats.maxVolumeDb,
      isSilent: stats.isSilent,
    },
  ];
}

async function decodeSingleMediabunnyTrackPCM(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  track: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  AudioBufferSinkCtor: any,
  maxEndSec?: number
): Promise<StereoPCM> {
  const sink = new AudioBufferSinkCtor(track);
  const chunks: RawAudioPcmChunk[] = [];
  const iterator = maxEndSec !== undefined ? sink.buffers(0, maxEndSec) : sink.buffers(0);
  for await (const wrapped of iterator) {
    const b: AudioBuffer = wrapped.buffer;
    const c0 = b.getChannelData(0);
    const c1 = b.numberOfChannels > 1 ? b.getChannelData(1) : c0;
    chunks.push({
      left: c0.slice(),
      right: c1.slice(),
      sampleRate: b.sampleRate,
      timestampSec: wrapped.timestamp,
      durationSec: wrapped.duration,
    });
  }
  return stitchAudioChunksToStereo48kPCM(chunks);
}

/**
 * Bulletproof 3-tier OBS / multi-track audio ingest:
 * - Tier 1 (App PC): calls FastAPI `/api/extract-audio` (FFprobe + volumedetect + FFmpeg clean 48kHz WAV).
 * - Tier 2 (Web/Mobile): uses `mediabunny` (`ALL_FORMATS` incl. MKV/MP4/MOV/WebM/FLAC/Opus/PCM) to inspect
 *   all audio tracks in the first 10s, skip silent Track 1, trim `timestamp < 0` (`use_negative_cts`), and
 *   stitch or mix to clean 48kHz Stereo `AudioBuffer`.
 * - Tier 3 (Legacy Safari fallback): `decodeAudioFromFile` with explicit error on unsupported MKV containers.
 */
export async function extractAudioFromMediaFile(
  file: File,
  preferredTrackIndex?: number | "mix",
  options?: {
    pcApiBase?: string;
    sourceMediaId?: string;
    skipPcApi?: boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mediabunnyLoader?: () => Promise<any>;
    webAudioDecoder?: (file: File) => Promise<AudioBuffer | null>;
  }
): Promise<AudioExtractionResult> {
  const pcModeGlobal =
    typeof window !== "undefined" && Boolean((window as unknown as { __BEATCUT_PC_MODE__?: boolean }).__BEATCUT_PC_MODE__);
  const usePcBackend = !options?.skipPcApi && (options?.pcApiBase !== undefined || pcModeGlobal);

  if (usePcBackend) {
    const base = options?.pcApiBase ?? "";
    const fd = new FormData();
    if (options?.sourceMediaId) {
      fd.append("source_media_id", options.sourceMediaId);
    } else {
      fd.append("file", file);
    }
    fd.append(
      "track_index",
      preferredTrackIndex === undefined ? "auto" : String(preferredTrackIndex)
    );
    const resp = await fetch(`${base}/api/extract-audio`, { method: "POST", body: fd });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.detail || `Lỗi server tách âm thanh (${resp.status}).`);
    }
    const wavResp = await fetch(`${base}${data.media_url}`);
    if (!wavResp.ok) {
      throw new Error(`Không tải được file WAV đã tách (${wavResp.status}).`);
    }
    const wavBuf = await wavResp.arrayBuffer();
    const audioBuffer = await decodeAudioBufferFromArrayBuffer(wavBuf.slice(0));
    const rawTracks = Array.isArray(data.audio_tracks) ? data.audio_tracks : [];
    const tracks: ExtractedAudioTrackMeta[] = rawTracks.map((t: Record<string, unknown>, idx: number) => ({
      index: Number(t.relative_index ?? t.index ?? idx),
      relativeIndex: Number(t.relative_index ?? t.index ?? idx),
      codec: String(t.codec_name || "pcm"),
      channels: Number(t.channels || 2),
      sampleRate: Number(t.sample_rate || 48000),
      startTimeSec: Number(t.start_time || 0),
      title: String(t.title || `Track ${idx + 1}`),
      meanVolumeDb: Number(t.mean_volume_db ?? -91),
      maxVolumeDb: Number(t.max_volume_db ?? -91),
      isSilent: Boolean(t.is_silent),
    }));
    const audibleTrackIndices: number[] = Array.isArray(data.audible_track_indices)
      ? data.audible_track_indices.map((n: unknown) => Number(n))
      : tracks.filter((t) => !t.isSilent).map((t) => t.index);
    const selectedTrackIndex: number | "mix" =
      data.selected_track_index === "mix"
        ? "mix"
        : Number(data.selected_track_index ?? (audibleTrackIndices[0] ?? 0));

    return {
      audioBuffer,
      tracks,
      selectedTrackIndex,
      audibleTrackIndices,
      sourceEngine: "pc_ffmpeg",
      sourceMediaId: typeof data.source_media_id === "string" ? data.source_media_id : undefined,
      serverMediaId: typeof data.media_id === "string" ? data.media_id : undefined,
      serverMediaUrl: typeof data.media_url === "string" ? data.media_url : undefined,
      serverMusicScan: data.music_scan || null,
    };
  }

  let mbFailureReason = "";
  try {
    const mb = options?.mediabunnyLoader ? await options.mediabunnyLoader() : await import("mediabunny");
    const mbFile = new File([file.slice(0, file.size, file.type)], file.name, {
      type: file.type || "application/octet-stream",
      lastModified: file.lastModified,
    });
    const input = new mb.Input({
      formats: mb.ALL_FORMATS,
      source: new mb.BlobSource(mbFile),
    });
    try {
      const tracks = await input.getAudioTracks();
      if (!tracks || tracks.length === 0) {
        throw new Error("File không có track âm thanh (silent/no audio). Vui lòng chọn file có tiếng!");
      }

      const decodableMask: boolean[] = [];
      for (const tr of tracks) {
        decodableMask.push(await tr.canDecode().catch(() => false));
      }
      if (!decodableMask.some(Boolean)) {
        throw new Error("Trình duyệt chưa hỗ trợ giải mã codec âm thanh trong file này.");
      }

      const metas: ExtractedAudioTrackMeta[] = [];
      for (let i = 0; i < tracks.length; i++) {
        const tr = tracks[i];
        const codec = (await tr.getCodec().catch(() => null)) || "unknown";
        const channels = await tr.getNumberOfChannels().catch(() => 2);
        const sampleRate = await tr.getSampleRate().catch(() => 48000);
        const startTimeSec = await tr.getFirstTimestamp().catch(() => 0);
        const title = (await tr.getName().catch(() => null)) || `Track ${i + 1}`;
        let meanVolumeDb = -91.0;
        let maxVolumeDb = -91.0;
        let isSilent = true;

        if (decodableMask[i]) {
          try {
            const samplePcm = await decodeSingleMediabunnyTrackPCM(tr, mb.AudioBufferSink, 10.0);
            const stats = computeStereoRmsAndPeakDb(samplePcm.left, samplePcm.right);
            meanVolumeDb = stats.meanVolumeDb;
            maxVolumeDb = stats.maxVolumeDb;
            isSilent = stats.isSilent;
          } catch {
            isSilent = true;
          }
        }
        metas.push({
          index: i,
          relativeIndex: i,
          codec: String(codec),
          channels,
          sampleRate,
          startTimeSec,
          title,
          meanVolumeDb,
          maxVolumeDb,
          isSilent,
        });
      }

      const audibleTrackIndices = metas
        .filter((m, idx) => decodableMask[idx] && !m.isSilent)
        .map((m) => m.index);

      let chosen: number | "mix" = 0;
      if (preferredTrackIndex === "mix" && audibleTrackIndices.length >= 2) {
        chosen = "mix";
      } else if (
        typeof preferredTrackIndex === "number" &&
        preferredTrackIndex >= 0 &&
        preferredTrackIndex < tracks.length &&
        decodableMask[preferredTrackIndex]
      ) {
        chosen = preferredTrackIndex;
      } else if (audibleTrackIndices.length > 0) {
        let bestIdx = audibleTrackIndices[0];
        let bestDb = -999;
        for (const idx of audibleTrackIndices) {
          if (metas[idx].meanVolumeDb > bestDb) {
            bestDb = metas[idx].meanVolumeDb;
            bestIdx = idx;
          }
        }
        chosen = bestIdx;
      } else {
        const firstDec = decodableMask.findIndex(Boolean);
        chosen = firstDec >= 0 ? firstDec : 0;
      }

      let finalPcm: StereoPCM;
      if (chosen === "mix") {
        const pcms: StereoPCM[] = [];
        let maxLen = 1;
        for (const idx of audibleTrackIndices) {
          const p = await decodeSingleMediabunnyTrackPCM(tracks[idx], mb.AudioBufferSink);
          if (p.left.length > maxLen) maxLen = p.left.length;
          pcms.push(p);
        }
        const mixL = new Float32Array(maxLen);
        const mixR = new Float32Array(maxLen);
        const invGain = 1 / Math.max(1, Math.sqrt(pcms.length));
        for (const p of pcms) {
          for (let i = 0; i < p.left.length; i++) {
            mixL[i] += p.left[i] * invGain;
            mixR[i] += p.right[i] * invGain;
          }
        }
        for (let i = 0; i < maxLen; i++) {
          mixL[i] = sanitizeSample(mixL[i]);
          mixR[i] = sanitizeSample(mixR[i]);
        }
        finalPcm = { left: mixL, right: mixR, sampleRate: 48000 };
      } else {
        finalPcm = await decodeSingleMediabunnyTrackPCM(tracks[chosen], mb.AudioBufferSink);
      }

      if (finalPcm.left.length <= 16) {
        throw new Error("Track âm thanh giải mã ra rỗng.");
      }
      const finalStats = computeStereoRmsAndPeakDb(finalPcm.left, finalPcm.right);
      if (finalStats.isSilent) {
        throw new Error("Mediabunny trả về buffer rỗng hoặc im lặng.");
      }
      const audioBuffer = stereoPcmToAudioBuffer(finalPcm);
      return {
        audioBuffer,
        tracks: metas,
        selectedTrackIndex: chosen,
        audibleTrackIndices,
        sourceEngine: "mediabunny",
      };
    } finally {
      input.dispose();
    }
  } catch (err) {
    mbFailureReason = err instanceof Error ? err.message : String(err);
    // Do not swallow an explicit "no audio track" container finding unless WebAudio somehow works
  }

  // Tier 3: Legacy Safari / missing AudioDecoder fallback
  try {
    const freshFallbackFile = new File([file.slice(0, file.size, file.type)], file.name, {
      type: file.type || "audio/mpeg",
      lastModified: file.lastModified,
    });
    const legacyBuf = options?.webAudioDecoder
      ? await options.webAudioDecoder(freshFallbackFile)
      : await decodeAudioFromFile(freshFallbackFile);
    if (legacyBuf && legacyBuf.length > 0) {
      const pcm = audioBufferToStereoPCM(legacyBuf);
      const stereoBuf = stereoPcmToAudioBuffer(pcm);
      const tracks = buildTrackMetaFallback(stereoBuf);
      const audibleTrackIndices = tracks.filter((t) => !t.isSilent).map((t) => t.index);
      return {
        audioBuffer: stereoBuf,
        tracks,
        selectedTrackIndex: 0,
        audibleTrackIndices,
        sourceEngine: "legacy_web_audio",
      };
    }
    throw new Error("Không giải mã được dữ liệu âm thanh (buffer rỗng).");
  } catch (legacyErr) {
    const legacyMsg = legacyErr instanceof Error ? legacyErr.message : String(legacyErr);
    const ext = file.name.split(".").pop()?.toLowerCase() || "";
    if (ext === "mkv" || ext === "webm" || ext === "flv") {
      throw new Error(
        `Không đọc được file .${ext} trên trình duyệt này (thiếu AudioDecoder WebCodecs hoặc track rỗng). Hãy dùng Chrome/Safari 16.4+ hoặc bản BeatCut PC. (${mbFailureReason || legacyMsg})`
      );
    }
    throw new Error(
      `Không tách được âm thanh từ ${file.name}: ${mbFailureReason || legacyMsg}`
    );
  }
  throw new Error(mbFailureReason || `Không tìm thấy track âm thanh hợp lệ trong ${file.name}.`);
}

/** Hardware Auto-Sync using decoded game audio + VideoDecoder flash/motion correlation on 100Hz grid. */
export async function estimateAutoSyncHardware(
  track: DemuxedVideoTrack,
  gameAudio: AudioBuffer | null,
  startSec = 0,
  onProgress?: (msg: string) => void
): Promise<AVSyncResult> {
  if (!gameAudio || track.durationSec < 1.5) {
    return {
      recommendedOffsetMs: 0,
      detectedLagMs: 0,
      confidence: 0,
      reliable: false,
      message: "Video không có tiếng game hoặc quá ngắn để tự động đo độ trễ.",
    };
  }
  const safeStart = Math.max(0, Math.min(startSec, Math.max(0, track.durationSec - 2.0)));
  const scanDur = Math.min(12.0, Math.max(1.5, track.durationSec - safeStart));
  const sr = gameAudio.sampleRate;
  const mono = audioBufferToMono(gameAudio);
  const i0 = Math.floor(safeStart * sr);
  const i1 = Math.min(mono.length, Math.floor((safeStart + scanDur) * sr));
  const slice = applyBiquadFilter(mono.subarray(i0, i1), sr, "highpass_gun");

  const hop = Math.max(1, Math.floor(sr / 100));
  const nBins = Math.floor(slice.length / hop);
  const audioOnset = new Float32Array(nBins);
  let prevEnv = 0;
  for (let b = 0; b < nBins; b++) {
    let sq = 0;
    let mx = 0;
    const base = b * hop;
    for (let k = 0; k < hop; k++) {
      const a = Math.abs(slice[base + k]);
      sq += a * a;
      if (a > mx) mx = a;
    }
    const env = 0.5 * Math.sqrt(sq / hop) + 0.5 * mx;
    audioOnset[b] = b > 0 ? Math.max(0, env - prevEnv) : 0;
    prevEnv = env;
  }

  onProgress?.("Đang phân tích xung hình ảnh trên GPU...");
  const w = 160;
  const h = 90;
  const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true }) as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  if (!ctx) {
    return { recommendedOffsetMs: 0, detectedLagMs: 0, confidence: 0, reliable: false, message: "Không tạo được canvas Auto-Sync." };
  }

  const visualSpikes = new Float32Array(nBins);
  const samples = track.samples;
  const startUs = safeStart * 1_000_000;
  const endUs = (safeStart + scanDur) * 1_000_000;

  let prevGray: Float32Array | null = null;
  let prevLuma = 0;
  let lastBin = -1;

  const scoreFrame = (src: CanvasImageSource, bin: number) => {
    ctx.drawImage(src, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const x0 = Math.floor(w * 0.2), x1 = Math.floor(w * 0.8);
    const y0 = Math.floor(h * 0.15), y1 = Math.floor(h * 0.85);
    const count = (x1 - x0) * (y1 - y0);
    const gray = new Float32Array(count);
    let lumaSum = 0;
    let ptr = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const p = (y * w + x) * 4;
        const g = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        gray[ptr++] = g;
        lumaSum += g;
      }
    }
    const luma = lumaSum / Math.max(1, count);
    if (prevGray) {
      let diffSum = 0;
      for (let i = 0; i < count; i++) diffSum += Math.abs(gray[i] - prevGray[i]);
      const motion = diffSum / (count * 255);
      const flash = Math.max(0, (luma - prevLuma) / 35);
      const score = 0.55 * Math.min(1, motion * 4) + 0.45 * Math.min(1, flash);
      visualSpikes[bin] = Math.max(visualSpikes[bin], score);
      if (lastBin >= 0 && bin - lastBin > 1 && bin - lastBin <= 6) {
        visualSpikes[bin - 1] = Math.max(visualSpikes[bin - 1], score * 0.65);
      }
    }
    prevGray = gray;
    prevLuma = luma;
    lastBin = bin;
  };

  const decSel =
    track.decodeMode === "html_video" || samples.length === 0
      ? null
      : await selectVideoDecoderConfig(track);

  if (!decSel) {
    const stepSec = 0.04; // 25 fps HTMLVideo fallback sampling
    const steps = Math.max(1, Math.floor(scanDur / stepSec));
    await withDetachedHtmlVideo(track.file, async (video) => {
      for (let i = 0; i < steps; i++) {
        const t = safeStart + i * stepSec;
        await seekHtmlVideo(video, t);
        const bin = Math.min(nBins - 1, Math.max(0, Math.round((t - safeStart) * 100)));
        scoreFrame(video, bin);
      }
    });
    return estimateAVOffsetFromSignals(audioOnset, visualSpikes, 600, 10);
  }

  // Locate first keyframe at or before startUs
  let firstKf = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].isKeyframe && samples[i].timestampUs <= startUs) firstKf = i;
    if (samples[i].timestampUs > startUs) break;
  }

  const decoder = new VideoDecoder({
    output(frame: VideoFrame) {
      try {
        const tsUs = frame.timestamp ?? 0;
        if (tsUs < startUs || tsUs > endUs) return;
        const bin = Math.min(nBins - 1, Math.max(0, Math.round(((tsUs - startUs) / 1_000_000) * 100)));
        scoreFrame(frame, bin);
      } finally {
        frame.close();
      }
    },
    error() {},
  });

  decoder.configure(decSel.config);

  try {
    for (let i = firstKf; i < samples.length; i++) {
      const s = samples[i];
      if (s.timestampUs > endUs + 500_000) break;
      while (decoder.decodeQueueSize > 8) await new Promise((r) => setTimeout(r, 4));
      decoder.decode(
        new EncodedVideoChunk({
          type: s.isKeyframe ? "key" : "delta",
          timestamp: s.timestampUs,
          duration: s.durationUs,
          data: s.data,
        })
      );
    }
    await decoder.flush();
  } finally {
    if (decoder.state !== "closed") decoder.close();
  }

  return estimateAVOffsetFromSignals(audioOnset, visualSpikes, 600, 10);
}

/** Instant 5-second Web Audio sync test without waiting for video render. */
export function playSyncTest5s(
  videoEl: HTMLVideoElement,
  gameAudio: AudioBuffer | null,
  startSec: number,
  offsetMs: number,
  gameVolume: number
): () => void {
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  const prevMuted = videoEl.muted;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    videoEl.pause();
    videoEl.muted = prevMuted;
    ctx.close().catch(() => {});
  };

  videoEl.muted = true;
  videoEl.currentTime = startSec;

  const timer = window.setTimeout(stop, 5100);
  const startPlayback = async () => {
    await ctx.resume().catch(() => {});
    if (stopped) return;
    if (gameAudio) {
      const win = computeGameAudioTrimWindow(startSec, 5.0, offsetMs, gameAudio.duration);
      if (win.copyDurationSec > 0.05) {
        const src = ctx.createBufferSource();
        src.buffer = gameAudio;
        const gain = ctx.createGain();
        gain.gain.value = Math.max(0, Math.min(2.0, gameVolume));
        src.connect(gain);
        gain.connect(ctx.destination);
        src.start(ctx.currentTime + win.targetDelaySec, win.sourceStartSec, win.copyDurationSec);
      }
    }
    await videoEl.play().catch(() => {});
  };
  void startPlayback();

  return () => {
    window.clearTimeout(timer);
    stop();
  };
}

/**
 * Pure, NaN-safe stereo PCM mixer strictly locked to highlight `keepSegments` duration.
 * - Never clips or truncates output length to music duration.
 * - When `loopShortMusic` is true (default), smoothly loops short music + 0.6s final fade-out.
 * - When `loopShortMusic` is false, fades music out cleanly (0.5s) while game audio continues to clip end.
 */
export function mixStereoAudioPCM(opts: {
  keepSegments: TimeInterval[];
  gamePCM: StereoPCM | null;
  musicPCM: StereoPCM | null;
  musicStartSec: number;
  gameVolume: number;
  musicVolume: number;
  gameAudioOffsetMs: number;
  loopShortMusic?: boolean;
  respectExactMusicStart?: boolean;
  fadeInSec?: number;
  fadeOutSec?: number;
  targetSampleRate?: number;
}): MixedAudioPCM | null {
  const totalDur = opts.keepSegments.reduce((acc, s) => acc + Math.max(0, s.end - s.start), 0);
  if (totalDur <= 0.05) return null;
  if (!opts.gamePCM && !opts.musicPCM) return null;

  const targetSr = Math.max(8000, Math.round(opts.targetSampleRate || 48000));
  const totalFrames = Math.max(1, Math.round(totalDur * targetSr));
  const outL = new Float32Array(totalFrames);
  const outR = new Float32Array(totalFrames);

  // 1. Cut & stitch game audio chronologically across keepSegments with offset compensation
  if (opts.gamePCM && opts.gamePCM.left.length > 0 && opts.gameVolume > 0.001) {
    const gVol = Math.max(0, Math.min(2.0, opts.gameVolume));
    const gSr = Math.max(1, opts.gamePCM.sampleRate);
    const gLen = opts.gamePCM.left.length;
    const gDur = gLen / gSr;

    let cursorSec = 0;
    for (const seg of opts.keepSegments) {
      const segDur = Math.max(0, seg.end - seg.start);
      if (segDur <= 0) continue;
      const win = computeGameAudioTrimWindow(seg.start, segDur, opts.gameAudioOffsetMs, gDur);
      const dstStart = Math.max(0, Math.round((cursorSec + win.targetDelaySec) * targetSr));
      const copyFrames = Math.min(
        totalFrames - dstStart,
        Math.max(0, Math.floor(win.copyDurationSec * targetSr))
      );
      for (let k = 0; k < copyFrames; k++) {
        const srcIdx = (win.sourceStartSec + k / targetSr) * gSr;
        if (srcIdx >= gLen) break;
        outL[dstStart + k] += sampleLinear(opts.gamePCM.left, srcIdx) * gVol;
        outR[dstStart + k] += sampleLinear(opts.gamePCM.right, srcIdx) * gVol;
      }
      cursorSec += segDur;
    }
  }

  // 2. Mix background music (smart start pull-back & loop/non-loop handling)
  if (opts.musicPCM && opts.musicPCM.left.length > 0 && opts.musicVolume > 0.001) {
    const mVol = Math.max(0, Math.min(2.0, opts.musicVolume));
    const mSr = Math.max(1, opts.musicPCM.sampleRate);
    const mLen = opts.musicPCM.left.length;
    const mDur = mLen / mSr;

    const maxSafeStart = mDur > 0.25 ? mDur - 0.25 : Math.max(0, mDur - 0.05);
    let mStart = Math.max(0, Math.min(opts.musicStartSec, maxSafeStart));
    if (!opts.respectExactMusicStart && (mDur <= totalDur || mDur - mStart < totalDur)) {
      mStart = Math.max(0, mDur - totalDur);
    }

    const fadeInFrames =
      opts.fadeInSec !== undefined
        ? opts.fadeInSec > 0
          ? Math.min(Math.round(opts.fadeInSec * targetSr), Math.floor(totalFrames * 0.2))
          : 0
        : mStart > 0.1
          ? Math.min(Math.round(0.2 * targetSr), Math.floor(totalFrames * 0.2))
          : 0;
    const loopMusic = opts.loopShortMusic !== false;

    if (loopMusic) {
      const targetFadeOut = opts.fadeOutSec !== undefined ? opts.fadeOutSec : 0.6;
      const fadeOutFrames = Math.min(Math.round(targetFadeOut * targetSr), Math.floor(totalFrames * 0.25));
      const fadeOutStart = Math.max(0, totalFrames - fadeOutFrames);
      const xfadeFrames = Math.min(Math.round(0.08 * targetSr), Math.floor(mLen * 0.15));

      let posSec = mStart;
      let framesSinceLoop = xfadeFrames; // no fade-in dip on initial pass
      for (let i = 0; i < totalFrames; i++) {
        if (posSec >= mDur) {
          posSec = mDur > 0 ? posSec % mDur : 0;
          framesSinceLoop = 0;
        }
        let gain = mVol;
        if (fadeInFrames > 0 && i < fadeInFrames) {
          gain *= i / fadeInFrames;
        }
        if (xfadeFrames > 0 && framesSinceLoop < xfadeFrames) {
          gain *= framesSinceLoop / xfadeFrames;
        }
        if (fadeOutFrames > 0 && i >= fadeOutStart) {
          gain *= Math.max(0, (totalFrames - i) / fadeOutFrames);
        }
        const srcIdx = posSec * mSr;
        outL[i] += sampleLinear(opts.musicPCM.left, srcIdx) * gain;
        outR[i] += sampleLinear(opts.musicPCM.right, srcIdx) * gain;
        posSec += 1 / targetSr;
        framesSinceLoop++;
      }
    } else {
      const playDur = Math.min(totalDur, Math.max(0, mDur - mStart));
      const musicFrames = Math.min(totalFrames, Math.max(0, Math.floor(playDur * targetSr)));
      const targetFadeOut = opts.fadeOutSec !== undefined ? opts.fadeOutSec : 0.5;
      const fadeOutFrames = Math.min(Math.round(targetFadeOut * targetSr), Math.floor(musicFrames * 0.25));
      const fadeOutStart = Math.max(0, musicFrames - fadeOutFrames);

      for (let i = 0; i < musicFrames; i++) {
        const srcTimeSec = mStart + i / targetSr;
        if (srcTimeSec >= mDur) break;
        const srcIdx = srcTimeSec * mSr;
        if (srcIdx >= mLen) break;
        let gain = mVol;
        if (fadeInFrames > 0 && i < fadeInFrames) {
          gain *= i / fadeInFrames;
        }
        if (fadeOutFrames > 0 && i >= fadeOutStart) {
          gain *= Math.max(0, (musicFrames - i) / fadeOutFrames);
        }
        outL[i] += sampleLinear(opts.musicPCM.left, srcIdx) * gain;
        outR[i] += sampleLinear(opts.musicPCM.right, srcIdx) * gain;
      }
    }
  }

  // 3. Final NaN / clipping guard across entire output buffer
  for (let i = 0; i < totalFrames; i++) {
    outL[i] = sanitizeSample(outL[i]);
    outR[i] = sanitizeSample(outR[i]);
  }

  return {
    left: outL,
    right: outR,
    sampleRate: targetSr,
    durationSec: totalFrames / targetSr,
  };
}

/** Mix cut game audio + background music into sanitized stereo PCM at `targetSampleRate`. */
export async function renderMixedAudioPCM(opts: {
  keepSegments: TimeInterval[];
  gameAudio: AudioBuffer | null;
  musicAudio: AudioBuffer | null;
  musicStartSec: number;
  respectExactMusicStart?: boolean;
  gameVolume: number;
  musicVolume: number;
  gameAudioOffsetMs: number;
  loopShortMusic?: boolean;
  targetSampleRate?: number;
}): Promise<MixedAudioPCM | null> {
  return mixStereoAudioPCM({
    keepSegments: opts.keepSegments,
    gamePCM: opts.gameAudio ? audioBufferToStereoPCM(opts.gameAudio) : null,
    musicPCM: opts.musicAudio ? audioBufferToStereoPCM(opts.musicAudio) : null,
    musicStartSec: opts.musicStartSec,
    respectExactMusicStart: opts.respectExactMusicStart,
    gameVolume: opts.gameVolume,
    musicVolume: opts.musicVolume,
    gameAudioOffsetMs: opts.gameAudioOffsetMs,
    loopShortMusic: opts.loopShortMusic,
    targetSampleRate: opts.targetSampleRate,
  });
}
