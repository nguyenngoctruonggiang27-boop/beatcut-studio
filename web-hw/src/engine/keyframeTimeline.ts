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

function outQuart(x: number): number {
  const t = clamp01(x);
  return 1 - Math.pow(1 - t, 4);
}

function inOutCubic(x: number): number {
  const u = clamp01(x);
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
}

// CapCut Plus (+) Keyframe sequence alternating cleanly through Center per keyframe:
// Center -> Left -> Center -> Right -> Center -> Up -> Center -> Down -> repeat
const PHOTO1_PLUS_PATTERN: readonly { x: number; y: number }[] = [
  { x: 0, y: 0 },
  { x: -0.032, y: 0 },
  { x: 0, y: 0 },
  { x: 0.032, y: 0 },
  { x: 0, y: 0 },
  { x: 0, y: 0.028 },
  { x: 0, y: 0 },
  { x: 0, y: -0.028 },
];

export interface BuildTimelineInput {
  durationSec: number;
  dropTime: number;
  beatTimes: number[];
  photo1KeyTimes?: number[];
  photo2BeatTimes?: number[];
  bpm?: number;
  pulseStrength?: PulseStrength;
  /** UI multiplier (1.0 = default 15% setting -> 10-16% subtle CapCut flash; 0.0 = off). */
  flashIntensity?: number;
  /** Default true: Photo 1 filtered, Photo 2 switches to crisp unfiltered original color at dropTime. */
  photo2KeepOriginalColor?: boolean;
  /** Default true: Photo 2 tilts smoothly 0 -> 2.8deg (first half) -> 0deg (second half). */
  photo2SmoothTilt?: boolean;
}

function deriveFallbackGrid(
  dur: number,
  cutT: number,
  beatTimes: number[],
  bpm = 130
): { p1Times: number[]; p2Times: number[] } {
  let period = 60 / Math.max(65, Math.min(175, bpm));
  while (period > 0.62) period *= 0.5;
  while (period < 0.38) period *= 2.0;
  period = Math.max(0.38, Math.min(0.56, period));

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

/** Build clean v2 CapCut keyframe timeline for sequential 9:16 2-Photo playback & export. */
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
        .filter((t) => t >= cutT - 0.005 && t <= dur - 0.08)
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

  // Photo 1 subtle beat flashes strictly after 0.33s intro and before the 0.18s pre-drop anticipation
  const photo1FlashTimes = p1Times.filter((t) => t > 0.33 && t < cutT - 0.18);

  return {
    durationSec: dur,
    dropTime: cutT,
    bpm,
    pulseStrength,
    flashIntensity,
    photo2KeepOriginalColor: input.photo2KeepOriginalColor ?? true,
    photo2SmoothTilt: input.photo2SmoothTilt ?? true,
    photo1Keyframes,
    photo1FlashTimes,
    photo2BeatTimes: p2Times,
  };
}

/**
 * Clean v2 CapCut Evaluator (shared 1:1 across Preview 60fps, WebCodecs, AAC-WASM fallback & Python FFmpeg):
 * - Segment 1 (0 -> dropTime): Filtered Photo 1, 0.33s fade+deblur intro, Plus (+) keyframes, pre-drop build-up (-0.18s)
 * - Drop Burst (dropTime -> +0.36s): Photo 2 switches to unfiltered crisp color + Diagonal/Zoom Blur + RGB Split
 * - Segment 2 (dropTime -> dur): Unfiltered Photo 2, smooth 2.8deg half-tilt (no beat rotation jitter),
 *   symmetric mid-keyframe +Y lift (0 at beats, +liftY midway), subtle 12-16% flash, 0.55s blur+fade outro
 */
export function evaluateDualPhotoFrame(
  timeline: DualPhotoTimeline,
  tSec: number
): DualPhotoFrameState {
  const dur = Math.max(1.0, timeline.durationSec);
  const t = Math.max(0, Math.min(dur, tSec));
  const cutT = timeline.dropTime;
  const flashScale = timeline.flashIntensity ?? 1.0;
  const blurAngle = 0.42; // Crisp ~24deg diagonal direction matching sample transitions

  if (t < cutT) {
    // -------------------- SEGMENT 1: PHOTO 1 (FILTERED) --------------------
    const introU = t < 0.33 ? outCubic(t / 0.33) : 1.0;
    const fadeAlpha = introU;
    const introBlur = t < 0.33 ? 0.012 * (1.0 - introU) : 0;

    // 1. Plus (+) keyframes interpolated per interval with Ease-In-Out Cubic
    const kfs = timeline.photo1Keyframes;
    let offsetX = 0;
    let offsetY = 0;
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

    // 2. Subtle beat Black Flash (0.10 - 0.14 at flashIntensity=1.0, clears over 0.10s)
    let beatFlash = 0;
    const p1Peak = Math.min(0.40, 0.12 * flashScale);
    if (p1Peak > 0.001) {
      const fTimes = timeline.photo1FlashTimes;
      for (let i = fTimes.length - 1; i >= 0; i--) {
        if (fTimes[i] <= t) {
          const dt = t - fTimes[i];
          if (dt <= 0.017) {
            beatFlash = p1Peak;
          } else if (dt <= 0.117) {
            beatFlash = p1Peak * (1.0 - outCubic((dt - 0.017) / 0.10));
          }
          break;
        }
      }
    }

    // 3. Pre-drop anticipation (dropTime - 0.18s -> dropTime): dark dip + subtle push-in + blur + RGB split
    let scale = 1.14;
    let blurAmount = introBlur;
    let rgbSplit = 0;
    let preDropFlash = 0;
    const preStart = Math.max(0.35, cutT - 0.18);
    if (t >= preStart) {
      const u = clamp01((t - preStart) / Math.max(1e-4, cutT - preStart));
      preDropFlash = (flashScale > 0.01 ? 0.42 * Math.min(1.3, 0.4 + 0.6 * flashScale) : 0.28) * u * u;
      scale = 1.14 + 0.04 * u;
      blurAmount = Math.max(introBlur, 0.014 * u);
      rgbSplit = 0.004 * u;
    }

    return {
      activePhoto: 1,
      applyPhoto1Filter: true,
      offsetX,
      offsetY,
      scale,
      rotationRad: 0,
      blurAmount,
      blurAngle,
      rgbSplit,
      blackFlashAlpha: Math.max(beatFlash, preDropFlash),
      fadeAlpha,
      timeSec: t,
    };
  }

  // -------------------- SEGMENT 2: PHOTO 2 (CLEAN ORIGINAL BY DEFAULT) --------------------
  const dtDrop = t - cutT;

  // Drop burst (0.00s -> 0.36s after dropTime): strong diagonal/zoom blur + RGB split + scale snap -> clean settle
  let scale = 1.14;
  let dropBlur = 0;
  let rgbSplit = 0;
  let dropFlash = 0;
  if (dtDrop <= 0.36) {
    const q = 1.0 - outQuart(dtDrop / 0.36);
    dropBlur = 0.026 * q;
    rgbSplit = 0.0065 * q;
    scale = 1.14 + 0.08 * q;
  }
  if (dtDrop <= 0.18) {
    const dPeak = flashScale > 0.01 ? Math.min(0.45, 0.34 * Math.min(1.25, 0.5 + 0.5 * flashScale)) : 0.22;
    dropFlash = dPeak * (1.0 - outCubic(dtDrop / 0.18));
  }

  // Layer 1: Smooth Half-Tilt (0 -> 2.8deg over first half, 2.8deg -> 0deg over second half; ZERO beat rotation)
  let rotationRad = 0;
  if (timeline.photo2SmoothTilt) {
    const T2 = Math.max(0.2, dur - cutT);
    const p = clamp01(dtDrop / T2);
    const maxTiltRad = (2.8 * Math.PI) / 180;
    if (p <= 0.5) {
      const u = p / 0.5;
      rotationRad = maxTiltRad * (0.5 - 0.5 * Math.cos(Math.PI * u));
    } else {
      const u = (p - 0.5) / 0.5;
      rotationRad = maxTiltRad * (0.5 + 0.5 * Math.cos(Math.PI * u));
    }
  }

  // Layer 2: Mid-Keyframe Upward Y-Lift (Y=0 at KF[i], +liftY at midpoint, Y=0 at KF[i+1]; offsetX locked 0)
  const strength = timeline.pulseStrength;
  const liftY = strength === "light" ? 0.0055 : strength === "strong" ? 0.0120 : 0.0085;
  const beats = timeline.photo2BeatTimes;
  let offsetY = 0;
  if (beats.length >= 1) {
    // Append a virtual tail anchor at end so the final interval smoothly lifts & returns to 0 too
    const avgPeriod =
      beats.length >= 2
        ? (beats[beats.length - 1] - beats[0]) / (beats.length - 1)
        : Math.max(0.38, Math.min(0.56, 60 / timeline.bpm));
    const tailAnchor =
      dur - beats[beats.length - 1] >= 0.20
        ? Math.min(dur, beats[beats.length - 1] + avgPeriod)
        : dur;

    let a = beats[beats.length - 1];
    let b = tailAnchor;
    for (let i = 0; i < beats.length - 1; i++) {
      if (t >= beats[i] && t <= beats[i + 1]) {
        a = beats[i];
        b = beats[i + 1];
        break;
      }
    }
    if (b > a + 1e-4 && t >= a && t <= b) {
      const u = clamp01((t - a) / (b - a));
      offsetY = liftY * Math.pow(Math.sin(Math.PI * u), 1.4);
    }
  }

  // Subtle Photo 2 Black Flash at each keyframe after drop settle (0.12 - 0.16 at flashIntensity=1.0, clears in 0.10s)
  let beatFlash = 0;
  const baseBeatPeak = strength === "light" ? 0.12 : strength === "strong" ? 0.16 : 0.14;
  const beatPeak = Math.min(0.38, baseBeatPeak * flashScale);
  if (beatPeak > 0.001) {
    for (let i = beats.length - 1; i >= 0; i--) {
      if (beats[i] <= t) {
        if (beats[i] <= cutT + 0.18) break;
        const dt = t - beats[i];
        if (dt <= 0.017) {
          beatFlash = beatPeak;
        } else if (dt <= 0.117) {
          beatFlash = beatPeak * (1.0 - outCubic((dt - 0.017) / 0.10));
        }
        break;
      }
    }
  }

  // Outro smooth blur + black fade in last 0.55s
  const rem = dur - t;
  const fadeAlpha = rem < 0.55 ? outCubic(rem / 0.55) : 1.0;
  const outroBlur = rem < 0.55 ? 0.016 * (1.0 - clamp01(rem / 0.55)) : 0;

  return {
    activePhoto: 2,
    applyPhoto1Filter: !timeline.photo2KeepOriginalColor,
    offsetX: 0,
    offsetY,
    scale,
    rotationRad,
    blurAmount: Math.max(dropBlur, outroBlur),
    blurAngle,
    rgbSplit,
    blackFlashAlpha: Math.max(dropFlash, beatFlash),
    fadeAlpha,
    timeSec: t,
  };
}
