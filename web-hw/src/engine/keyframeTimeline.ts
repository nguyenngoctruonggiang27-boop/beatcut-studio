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

function inOutCubic(x: number): number {
  const u = clamp01(x);
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
}

// CapCut Plus (+) Keyframe sequence alternating through Center:
// Center -> Left -> Center -> Right -> Center -> Up -> Center -> Down -> repeat
const PHOTO1_PLUS_PATTERN: readonly { x: number; y: number }[] = [
  { x: 0, y: 0 },
  { x: -0.042, y: 0 },
  { x: 0, y: 0 },
  { x: 0.042, y: 0 },
  { x: 0, y: 0 },
  { x: 0, y: 0.036 },
  { x: 0, y: 0 },
  { x: 0, y: -0.036 },
];

export interface BuildTimelineInput {
  durationSec: number;
  dropTime: number;
  beatTimes: number[];
  photo1KeyTimes?: number[];
  photo2BeatTimes?: number[];
  bpm?: number;
  pulseStrength?: PulseStrength;
}

function deriveFallbackGrid(
  dur: number,
  cutT: number,
  beatTimes: number[],
  bpm = 124
): { p1Times: number[]; p2Times: number[] } {
  const period = Math.max(0.41, Math.min(0.66, 60 / Math.max(85, Math.min(155, bpm))));
  const p1Step = period < 0.52 ? Math.min(0.75, Math.max(0.55, period * 1.5)) : Math.min(0.75, Math.max(0.55, period));

  const p1Rev: number[] = [];
  let cursor = cutT - p1Step;
  while (cursor >= 0.40) {
    p1Rev.push(Number(cursor.toFixed(3)));
    cursor -= p1Step;
  }
  const p1Times = [0, ...p1Rev.reverse(), cutT];

  const p2Times: number[] = [cutT];
  let k = 1;
  while (cutT + k * period <= dur - 0.14) {
    let t = cutT + k * period;
    // Slight micro-snap to nearest raw beat if cleanly inside +-0.06s
    let bestB: number | null = null;
    let bestD = 0.06;
    for (const b of beatTimes) {
      const d = Math.abs(b - t);
      if (d <= bestD && b - p2Times[p2Times.length - 1] >= 0.36) {
        bestD = d;
        bestB = b;
      }
    }
    if (bestB !== null) t = bestB;
    p2Times.push(Number(t.toFixed(3)));
    k++;
  }
  return { p1Times, p2Times };
}

/** Build explicit CapCut-style keyframe timeline for sequential 9:16 2-Photo playback & export. */
export function buildDualPhotoTimeline(input: BuildTimelineInput): DualPhotoTimeline {
  const dur = Math.max(1.0, input.durationSec);
  const cutT = Number(Math.max(0.4, Math.min(dur - 0.3, input.dropTime)).toFixed(3));
  const bpm = input.bpm && input.bpm >= 85 && input.bpm <= 155 ? input.bpm : 124;
  const pulseStrength: PulseStrength = input.pulseStrength ?? "medium";

  let p1Times =
    input.photo1KeyTimes && input.photo1KeyTimes.length >= 2
      ? [...input.photo1KeyTimes]
      : deriveFallbackGrid(dur, cutT, input.beatTimes, bpm).p1Times;

  let p2Times =
    input.photo2BeatTimes && input.photo2BeatTimes.length >= 1
      ? [...input.photo2BeatTimes]
      : deriveFallbackGrid(dur, cutT, input.beatTimes, bpm).p2Times;

  // Ensure monotonic valid bounds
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

  // Photo 1 directional keyframes strictly after 0.33s fade-in and before drop cut trigger Black Flash
  const photo1FlashTimes = p1Times.filter((t) => t > 0.33 && t < cutT - 0.05);

  return {
    durationSec: dur,
    dropTime: cutT,
    bpm,
    pulseStrength,
    photo1Keyframes,
    photo1FlashTimes,
    photo2BeatTimes: p2Times,
  };
}

/**
 * Single authoritative evaluator used by BOTH 60fps Live Preview and MP4 Hardware Export:
 * - +offsetX = Right on screen
 * - +offsetY = UPWARD on screen
 * - scale >= 1.10 (guaranteed zero black borders)
 * - blackFlashAlpha applied AFTER color grading / vignette in shader & Python renderer
 */
export function evaluateDualPhotoFrame(
  timeline: DualPhotoTimeline,
  tSec: number
): DualPhotoFrameState {
  const dur = Math.max(1.0, timeline.durationSec);
  const t = Math.max(0, Math.min(dur, tSec));
  const cutT = timeline.dropTime;

  if (t < cutT) {
    // -------------------- SEGMENT 1: PHOTO 1 --------------------
    const fadeAlpha = t < 0.33 ? outCubic(t / 0.33) : 1.0;

    // Interpolate CapCut Plus (+) keyframes with Ease-In-Out Cubic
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
      const u = inOutCubic((t - a.timeSec) / span);
      offsetX = a.offsetX + (b.offsetX - a.offsetX) * u;
      offsetY = a.offsetY + (b.offsetY - a.offsetY) * u;
    }

    // Photo 1 Black Flash at keyframe direction flips after 0.33s intro
    let blackFlashAlpha = 0;
    const fTimes = timeline.photo1FlashTimes;
    for (let i = fTimes.length - 1; i >= 0; i--) {
      if (fTimes[i] <= t) {
        const dt = t - fTimes[i];
        const peak = 0.36;
        if (dt <= 0.03) {
          blackFlashAlpha = peak * (0.85 + 0.15 * (dt / 0.03));
        } else if (dt <= 0.23) {
          blackFlashAlpha = peak * (1.0 - outCubic((dt - 0.03) / 0.20));
        }
        break;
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
  const liftAmp = strength === "light" ? 0.009 : strength === "strong" ? 0.018 : 0.013;
  const zoomBoost = strength === "light" ? 0.016 : strength === "strong" ? 0.034 : 0.024;
  const flashPeak = strength === "light" ? 0.38 : strength === "strong" ? 0.50 : 0.44;

  // Crisp transition cut flash at dropTime (0.60 immediately on cut -> 0 over 0.22s)
  const dtCut = t - cutT;
  let cutFlash = 0;
  if (dtCut >= 0 && dtCut <= 0.245) {
    cutFlash =
      dtCut <= 0.025
        ? 0.60
        : 0.60 * (1.0 - outCubic((dtCut - 0.025) / 0.22));
  }

  // Find active beat in Photo 2 steady BPM grid (zero accumulation, zero missing beats)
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
  const nextGap = bi + 1 < beats.length ? Math.max(0.24, beats[bi + 1] - bTime) : 0.48;
  const returnDur = Math.max(0.18, nextGap - 0.035);

  // 1. Upward ~10-unit kick (+offsetY = UP on screen, offsetX locked to 0)
  let envY = 0;
  if (dt <= 0.035) {
    envY = 0.45 + 0.55 * outCubic(dt / 0.035);
  } else if (dt <= 0.035 + returnDur) {
    envY = 1.0 - outCubic((dt - 0.035) / returnDur);
  }
  const offsetX = 0;
  const offsetY = liftAmp * envY;

  // 2. Gentle elastic zoom punch (1.100 -> 1.124 -> 1.100 at Medium)
  const scale = 1.100 + zoomBoost * envY;

  // 3. Visible Black Flash on EVERY Photo 2 beat (30fps/60fps safe peak + 0.22s recovery)
  let beatFlash = 0;
  if (dt <= 0.025) {
    beatFlash = flashPeak * (0.82 + 0.18 * (dt / 0.025));
  } else if (dt <= 0.245) {
    beatFlash = flashPeak * (1.0 - outCubic((dt - 0.025) / 0.22));
  }
  const blackFlashAlpha = Math.max(cutFlash, beatFlash);

  // 4. Ultra-thin vertical motion blur on kick attack (<= 0.0025 UV, 0 after 0.10s)
  let motionBlurY = 0;
  if (dt <= 0.025) {
    motionBlurY = 0.0025 * (dt / 0.025);
  } else if (dt <= 0.10) {
    motionBlurY = 0.0025 * (1.0 - outCubic((dt - 0.025) / 0.075));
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
