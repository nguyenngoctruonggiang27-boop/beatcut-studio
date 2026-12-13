import type {
  DualPhotoFrameState,
  DualPhotoKeyframe,
  DualPhotoTimeline,
  PulseStrength,
} from "./types";

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function outCubic(x: number): number {
  const t = clamp01(x);
  return 1 - Math.pow(1 - t, 3);
}

/**
 * CapCut snappy Cubic Bezier (0.16, 1.0, 0.3, 1.0):
 * Covers >85% of the travel cleanly in the first half of each 1-beat interval, then eases softly to rest.
 */
export function cubicBezierSnap(x: number): number {
  const target = clamp01(x);
  if (target <= 0) return 0;
  if (target >= 1) return 1;
  const p1x = 0.16;
  const p2x = 0.30;
  let u = target;
  for (let i = 0; i < 5; i++) {
    const inv = 1 - u;
    const bx = 3 * inv * inv * u * p1x + 3 * inv * u * u * p2x + u * u * u;
    const dbx = 3 * inv * inv * p1x + 6 * inv * u * (p2x - p1x) + 3 * u * u * (1 - p2x);
    if (Math.abs(dbx) < 1e-5) break;
    u = clamp01(u - (bx - target) / dbx);
  }
  const inv = 1 - u;
  // Since p1y = 1.0 and p2y = 1.0, By(u) = 1 - (1 - u)^3
  return clamp01(1 - inv * inv * inv);
}

// CapCut Plus (+) Keyframe sequence alternating cleanly through Center (1 beat = 1 complete step):
// Center -> Left -> Center -> Right -> Center -> Up -> Center -> Down -> repeat
const PHOTO1_PLUS_PATTERN: readonly { x: number; y: number }[] = [
  { x: 0, y: 0 },
  { x: -0.035, y: 0 },
  { x: 0, y: 0 },
  { x: 0.035, y: 0 },
  { x: 0, y: 0 },
  { x: 0, y: 0.030 },
  { x: 0, y: 0 },
  { x: 0, y: -0.030 },
];

export interface BuildTimelineInput {
  durationSec: number;
  dropTime: number;
  beatTimes: number[];
  photo1KeyTimes?: number[];
  photo2BeatTimes?: number[];
  bpm?: number;
  pulseStrength?: PulseStrength;
  /** UI multiplier (1.0 = default 15% setting -> 10-18% subtle CapCut flash; 0.0 = off). */
  flashIntensity?: number;
}

function deriveFallbackGrid(
  dur: number,
  cutT: number,
  beatTimes: number[],
  bpm = 130
): { p1Times: number[]; p2Times: number[] } {
  let period = 60 / Math.max(65, Math.min(175, bpm));
  while (period > 0.62) period *= 0.5;
  while (period < 0.36) period *= 2.0;
  period = Math.max(0.36, Math.min(0.56, period));

  const p1Rev: number[] = [];
  let cursor = cutT - period;
  while (cursor >= 0.28) {
    p1Rev.push(Number(cursor.toFixed(3)));
    cursor -= period;
  }
  const p1Times = [0, ...p1Rev.reverse(), cutT];

  const p2Times: number[] = [cutT];
  let prev = cutT;
  while (prev + period <= dur - 0.12) {
    let t = prev + period;
    let bestB: number | null = null;
    let bestD = 0.08;
    for (const b of beatTimes) {
      const d = Math.abs(b - t);
      if (d <= bestD && b - prev >= 0.30 && b - prev <= 0.60) {
        bestD = d;
        bestB = b;
      }
    }
    if (bestB !== null) t = bestB;
    prev = Number(t.toFixed(3));
    p2Times.push(prev);
  }
  return { p1Times, p2Times };
}

/** Build explicit CapCut-style 1-beat keyframe timeline for sequential 9:16 2-Photo playback & export. */
export function buildDualPhotoTimeline(input: BuildTimelineInput): DualPhotoTimeline {
  const dur = Math.max(1.0, input.durationSec);
  const cutT = Number(Math.max(0.4, Math.min(dur - 0.3, input.dropTime)).toFixed(3));
  const bpm = input.bpm && input.bpm >= 65 && input.bpm <= 175 ? input.bpm : 130;
  const pulseStrength: PulseStrength = input.pulseStrength ?? "medium";
  const rawFlash = input.flashIntensity;
  const flashIntensity =
    typeof rawFlash === "number" && Number.isFinite(rawFlash) ? Math.max(0, Math.min(2.5, rawFlash)) : 1.0;

  let p1Times =
    input.photo1KeyTimes && input.photo1KeyTimes.length >= 2
      ? [...input.photo1KeyTimes]
      : deriveFallbackGrid(dur, cutT, input.beatTimes, bpm).p1Times;

  let p2Times =
    input.photo2BeatTimes && input.photo2BeatTimes.length >= 1
      ? [...input.photo2BeatTimes]
      : deriveFallbackGrid(dur, cutT, input.beatTimes, bpm).p2Times;

  p1Times = Array.from(
    new Set(
      p1Times
        .map((t) => Number(Math.max(0, Math.min(cutT, t)).toFixed(3)))
        .sort((a, b) => a - b)
    )
  );
  if (p1Times[0] !== 0) p1Times.unshift(0);
  if (p1Times[p1Times.length - 1] !== cutT) p1Times.push(cutT);

  p2Times = Array.from(
    new Set(
      p2Times
        .filter((t) => t >= cutT - 0.005 && t <= dur - 0.1)
        .map((t) => Number(Math.max(cutT, t).toFixed(3)))
        .sort((a, b) => a - b)
    )
  );
  if (p2Times.length === 0 || Math.abs(p2Times[0] - cutT) > 0.05) {
    p2Times.unshift(cutT);
  } else {
    p2Times[0] = cutT;
  }

  const photo1Keyframes: DualPhotoKeyframe[] = p1Times.map((t, idx) => {
    const pos = PHOTO1_PLUS_PATTERN[idx % PHOTO1_PLUS_PATTERN.length];
    return {
      timeSec: t,
      offsetX: pos.x,
      offsetY: pos.y,
      scale: 1.14,
    };
  });

  // Photo 1 directional keyframes after 0.33s fade-in and before drop cut trigger subtle Black Flash
  const photo1FlashTimes = p1Times.filter((t) => t > 0.33 && t < cutT - 0.05);

  return {
    durationSec: dur,
    dropTime: cutT,
    bpm,
    pulseStrength,
    flashIntensity,
    photo1Keyframes,
    photo1FlashTimes,
    photo2BeatTimes: p2Times,
  };
}

/**
 * Single authoritative evaluator used by BOTH 60fps Live Preview and MP4 Hardware Export:
 * - Every 1 keyframe interval completes 1 snappy Plus step in Photo 1 (cubicBezierSnap 0.16,1,0.3,1)
 * - Every Photo 2 beat completes 1 clean +offsetY kick + zoom inside < 0.22s (< 60% beat interval)
 * - Subtle CapCut Black Flash: 10-13% Photo 1, 24% drop cut, 14-18% Photo 2 (scaled by flashIntensity)
 */
export function evaluateDualPhotoFrame(
  timeline: DualPhotoTimeline,
  tSec: number
): DualPhotoFrameState {
  const dur = Math.max(1.0, timeline.durationSec);
  const t = Math.max(0, Math.min(dur, tSec));
  const cutT = timeline.dropTime;
  const flashScale = timeline.flashIntensity ?? 1.0;

  if (t < cutT) {
    // -------------------- SEGMENT 1: PHOTO 1 --------------------
    const fadeAlpha = t < 0.33 ? outCubic(t / 0.33) : 1.0;

    const kfs = timeline.photo1Keyframes;
    let offsetX = 0;
    let offsetY = 0;
    const scale = 1.14;

    if (kfs.length >= 2) {
      let segIdx = kfs.length - 2;
      for (let i = 0; i < kfs.length - 1; i++) {
        if (t >= kfs[i].timeSec && t <= kfs[i + 1].timeSec) {
          segIdx = i;
          break;
        }
      }
      const a = kfs[segIdx];
      const b = kfs[segIdx + 1];
      const span = Math.max(1e-4, b.timeSec - a.timeSec);
      const u = cubicBezierSnap((t - a.timeSec) / span);
      offsetX = a.offsetX + (b.offsetX - a.offsetX) * u;
      offsetY = a.offsetY + (b.offsetY - a.offsetY) * u;
    }

    // Subtle Photo 1 Black Flash (10-13% default, clears in ~0.10s)
    let blackFlashAlpha = 0;
    const p1Peak = Math.min(0.42, 0.12 * flashScale);
    if (p1Peak > 0.001) {
      const fTimes = timeline.photo1FlashTimes;
      for (let i = fTimes.length - 1; i >= 0; i--) {
        if (fTimes[i] <= t) {
          const dt = t - fTimes[i];
          if (dt <= 0.017) {
            blackFlashAlpha = p1Peak;
          } else if (dt <= 0.117) {
            blackFlashAlpha = p1Peak * (1.0 - outCubic((dt - 0.017) / 0.10));
          }
          break;
        }
      }
    }

    return {
      activePhoto: 1,
      offsetX,
      offsetY,
      scale,
      blackFlashAlpha,
      motionBlurY: 0,
      fadeAlpha,
      timeSec: t,
    };
  }

  // -------------------- SEGMENT 2: PHOTO 2 --------------------
  const rem = dur - t;
  const fadeAlpha = rem < 0.40 ? outCubic(rem / 0.40) : 1.0;

  const strength = timeline.pulseStrength;
  const liftAmp = strength === "light" ? 0.0065 : strength === "strong" ? 0.0135 : 0.0090;
  const zoomBoost = strength === "light" ? 0.008 : strength === "strong" ? 0.020 : 0.012;
  const baseBeatPeak = strength === "light" ? 0.14 : strength === "strong" ? 0.18 : 0.16;

  // Subtle transition cut flash at dropTime (24% default <= 28%, clears in 0.14s)
  const dtCut = t - cutT;
  const cutPeak = flashScale <= 1.0 ? Math.min(0.26, 0.24 * flashScale) : Math.min(0.45, 0.24 * flashScale);
  let cutFlash = 0;
  if (cutPeak > 0.001 && dtCut >= 0 && dtCut <= 0.157) {
    cutFlash =
      dtCut <= 0.017
        ? cutPeak
        : cutPeak * (1.0 - outCubic((dtCut - 0.017) / 0.14));
  }

  // Find active beat in tight Photo 2 grid
  const beats = timeline.photo2BeatTimes;
  let bi = 0;
  for (let i = beats.length - 1; i >= 0; i--) {
    if (beats[i] <= t) {
      bi = i;
      break;
    }
  }
  const bTime = beats[bi] ?? cutT;
  const dt = Math.max(0, t - bTime);
  const nextGap = bi + 1 < beats.length ? Math.max(0.22, beats[bi + 1] - bTime) : 0.45;
  const attackDur = 0.025;
  // Strictly finish and settle back to 0 within < 0.22s (< 60% of gap) so beats never smear together
  const returnDur = Math.min(0.195, Math.max(0.10, nextGap * 0.56 - attackDur));

  // 1. Crisp upward +offsetY kick (offsetX locked to 0)
  let envY = 0;
  if (dt <= attackDur) {
    envY = 0.55 + 0.45 * outCubic(dt / attackDur);
  } else if (dt <= attackDur + returnDur) {
    envY = 1.0 - outCubic((dt - attackDur) / returnDur);
  }
  const offsetX = 0;
  const offsetY = liftAmp * envY;

  // 2. Subtle 1-beat zoom punch (1.100 -> 1.112 -> 1.100 at Medium)
  const scale = 1.100 + zoomBoost * envY;

  // 3. Subtle CapCut Black Flash on EVERY Photo 2 beat (14-18% default, clears in ~0.11s)
  const beatPeak = Math.min(0.42, baseBeatPeak * flashScale);
  let beatFlash = 0;
  if (beatPeak > 0.001) {
    if (dt <= 0.017) {
      beatFlash = beatPeak;
    } else if (dt <= 0.127) {
      beatFlash = beatPeak * (1.0 - outCubic((dt - 0.017) / 0.11));
    }
  }
  const blackFlashAlpha = Math.max(cutFlash, beatFlash);

  // 4. Thin vertical motion blur on attack only (< 0.08s)
  let motionBlurY = 0;
  if (dt <= 0.020) {
    motionBlurY = 0.0020 * (dt / 0.020);
  } else if (dt <= 0.085) {
    motionBlurY = 0.0020 * (1.0 - outCubic((dt - 0.020) / 0.065));
  }

  return {
    activePhoto: 2,
    offsetX,
    offsetY,
    scale,
    blackFlashAlpha,
    motionBlurY,
    fadeAlpha,
    timeSec: t,
  };
}
