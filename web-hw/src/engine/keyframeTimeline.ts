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

/** Rule 1: CapCut "Ra chạm dần" (Ease-Out) curve: fast start at keyframe, smooth deceleration. */
export function easeOutCapCut(u: number): number {
  const x = clamp01(u);
  return 1.0 - Math.pow(1.0 - x, 2.4);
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
  /** UI multiplier (1.0 = default 24% -> peakAlpha 0.24 full-interval black fade overlay; 0.0 = off). */
  flashIntensity?: number;
  /** Default true: Photo 1 filtered, Photo 2 crisp unfiltered original color at dropTime. */
  photo2KeepOriginalColor?: boolean;
  /** Default true: Photo 2 continuous 110%->105%->100% zoom-out + 0->+2->-2 deg tilt. */
  photo2SmoothTilt?: boolean;
  /** Default true: Soft dark vignette across BOTH Photo 1 and Photo 2. */
  vignetteEnabled?: boolean;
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

/** Build CapCut v3 timeline with Ease-Out Photo 1, full-interval black fade overlay, global vignette, Y=0/Y=5 lift, and 110->105->100% zoom + 0->+2->-2 deg tilt. */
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

  // Contiguous beat sequence across BOTH Photo 1 and Photo 2 (joined smoothly at dropTime)
  const avgP2 =
    p2Times.length >= 2
      ? (p2Times[p2Times.length - 1] - p2Times[0]) / (p2Times.length - 1)
      : Math.max(0.38, Math.min(0.56, 60 / bpm));
  const tailEnd =
    dur - p2Times[p2Times.length - 1] >= 0.15
      ? Number(Math.min(dur, p2Times[p2Times.length - 1] + avgP2).toFixed(3))
      : dur;

  const allOverlayKf = Array.from(
    new Set([...p1Times, ...p2Times, tailEnd].map((x) => Number(x.toFixed(3))))
  ).sort((a, b) => a - b);

  return {
    durationSec: dur,
    dropTime: cutT,
    bpm,
    pulseStrength,
    flashIntensity,
    photo2KeepOriginalColor: input.photo2KeepOriginalColor ?? true,
    photo2SmoothTilt: input.photo2SmoothTilt ?? true,
    vignetteEnabled: input.vignetteEnabled ?? true,
    photo1Keyframes,
    photo1FlashTimes: allOverlayKf,
    photo2BeatTimes: p2Times,
  };
}

/** Rule 2: Unified Full-Interval Black Overlay Fade-Out (sawtooth) across BOTH Photo 1 & Photo 2. */
function computeFullIntervalBlackOverlay(
  allKf: number[],
  t: number,
  dur: number,
  peakAlpha: number
): number {
  if (peakAlpha <= 0.001 || allKf.length < 2) return 0;
  for (let i = 0; i < allKf.length - 1; i++) {
    const kf0 = allKf[i];
    const kf1 = allKf[i + 1];
    if (t >= kf0 && t < kf1) {
      // Keep 0.00s..0.33s intro fade clean; start sawtooth black overlay from first beat at/after 0.33s
      if (kf0 < 0.33) return 0;
      const span = Math.max(1e-4, kf1 - kf0);
      const u = clamp01((t - kf0) / span);
      return peakAlpha * Math.pow(1.0 - u, 1.35);
    }
  }
  const lastKf = allKf[allKf.length - 1];
  if (t >= lastKf && lastKf >= 0.33 && dur > lastKf + 0.05) {
    const u = clamp01((t - lastKf) / (dur - lastKf));
    return peakAlpha * Math.pow(1.0 - u, 1.35);
  }
  return 0;
}

export function evaluateDualPhotoFrame(
  timeline: DualPhotoTimeline,
  tSec: number
): DualPhotoFrameState {
  const dur = Math.max(1.0, timeline.durationSec);
  const t = Math.max(0, Math.min(dur, tSec));
  const cutT = timeline.dropTime;
  const flashScale = timeline.flashIntensity ?? 1.0;
  const peakAlpha = Math.max(0, Math.min(0.45, 0.24 * flashScale));
  const blurAngle = 0.42;

  const overlayAlpha = computeFullIntervalBlackOverlay(
    timeline.photo1FlashTimes,
    t,
    dur,
    peakAlpha
  );

  if (t < cutT) {
    // -------------------- SEGMENT 1: PHOTO 1 (FILTERED + EASE-OUT) --------------------
    const introU = t < 0.33 ? outCubic(t / 0.33) : 1.0;
    const fadeAlpha = introU;
    const introBlur = t < 0.33 ? 0.012 * (1.0 - introU) : 0;

    // Rule 1: Plus (+) keyframes interpolated per interval with CapCut Ease-Out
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
      const u = easeOutCapCut((t - a.timeSec) / span);
      offsetX = a.offsetX + (b.offsetX - a.offsetX) * u;
      offsetY = a.offsetY + (b.offsetY - a.offsetY) * u;
    }

    // Brief pre-drop anticipation right before cut (dropTime - 0.14s -> dropTime)
    let scale = 1.14;
    let blurAmount = introBlur;
    let rgbSplit = 0;
    let preDropFlash = 0;
    const preStart = Math.max(0.35, cutT - 0.14);
    if (t >= preStart) {
      const u = clamp01((t - preStart) / Math.max(1e-4, cutT - preStart));
      preDropFlash = (flashScale > 0.01 ? 0.34 * Math.min(1.3, 0.4 + 0.6 * flashScale) : 0.24) * u * u;
      scale = 1.14 + 0.04 * u;
      blurAmount = Math.max(introBlur, 0.014 * u);
      rgbSplit = 0.004 * u;
    }

    return {
      activePhoto: 1,
      applyPhoto1Filter: true,
      vignetteEnabled: timeline.vignetteEnabled,
      offsetX,
      offsetY,
      visualZoom: 1.0,
      scale,
      rotationRad: 0,
      blurAmount,
      blurAngle,
      rgbSplit,
      blackFlashAlpha: Math.max(overlayAlpha, preDropFlash),
      fadeAlpha,
      timeSec: t,
    };
  }

  // -------------------- SEGMENT 2: PHOTO 2 (UNFILTERED + ZOOM-OUT + HALF-TILT + Y=0/Y=5 LIFT) --------------------
  const dtDrop = t - cutT;

  // Drop burst (0.00s -> 0.36s after dropTime): strong diagonal blur + RGB split settling cleanly
  let dropBlur = 0;
  let rgbSplit = 0;
  let dropFlash = 0;
  let dropZoomExtra = 0;
  if (dtDrop <= 0.36) {
    const q = 1.0 - outQuart(dtDrop / 0.36);
    dropBlur = 0.026 * q;
    rgbSplit = 0.0065 * q;
  }
  if (dtDrop <= 0.28) {
    dropZoomExtra = 0.06 * (1.0 - outQuart(dtDrop / 0.28));
  }
  if (dtDrop <= 0.14) {
    const dPeak = flashScale > 0.01 ? Math.min(0.45, 0.34 * Math.min(1.25, 0.5 + 0.5 * flashScale)) : 0.20;
    dropFlash = dPeak * (1.0 - outCubic(dtDrop / 0.14));
  }

  // Rule 4: Continuous Zoom-Out 110% -> 105% -> 100% + Smooth Tilt 0 -> +2 -> -2 deg
  const safeBaseScale = 1.08;
  const T2 = Math.max(0.2, dur - cutT);
  const p = clamp01(dtDrop / T2);
  let visualZoom = 1.0;
  let rotDeg = 0;
  if (p <= 0.5) {
    const u = p / 0.5;
    visualZoom = 1.10 - 0.05 * u;
    rotDeg = 2.0 * (0.5 - 0.5 * Math.cos(Math.PI * u));
  } else {
    const u = (p - 0.5) / 0.5;
    visualZoom = 1.05 - 0.05 * u;
    rotDeg = 2.0 - 4.0 * (0.5 - 0.5 * Math.cos(Math.PI * u));
  }
  const scale = safeBaseScale * (visualZoom + dropZoomExtra);
  const rotationRad = timeline.photo2SmoothTilt ? (rotDeg * Math.PI) / 180 : 0;

  // Rule 3: Photo 2 Y=0 on beats, Y=5 (+liftY) midway between beats, Ease-Out split interpolation
  const strength = timeline.pulseStrength;
  const liftY = strength === "light" ? 0.0035 : strength === "strong" ? 0.0078 : 0.0052;
  const beats = timeline.photo2BeatTimes;
  let offsetY = 0;
  if (beats.length >= 1) {
    const avgPeriod =
      beats.length >= 2
        ? (beats[beats.length - 1] - beats[0]) / (beats.length - 1)
        : Math.max(0.38, Math.min(0.56, 60 / timeline.bpm));
    const tailAnchor =
      dur - beats[beats.length - 1] >= 0.15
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
      if (u < 0.5) {
        const local = u / 0.5;
        offsetY = liftY * (0.65 * easeOutCapCut(local) + 0.35 * local);
      } else {
        const local = (u - 0.5) / 0.5;
        offsetY = liftY * (1.0 - easeOutCapCut(local));
      }
    }
  }

  // Outro smooth blur + fade in last 0.55s
  const rem = dur - t;
  const fadeAlpha = rem < 0.55 ? outCubic(rem / 0.55) : 1.0;
  const outroBlur = rem < 0.55 ? 0.016 * (1.0 - clamp01(rem / 0.55)) : 0;

  return {
    activePhoto: 2,
    applyPhoto1Filter: !timeline.photo2KeepOriginalColor,
    vignetteEnabled: timeline.vignetteEnabled,
    offsetX: 0,
    offsetY,
    visualZoom,
    scale,
    rotationRad,
    blurAmount: Math.max(dropBlur, outroBlur),
    blurAngle,
    rgbSplit,
    blackFlashAlpha: Math.max(overlayAlpha, dropFlash),
    fadeAlpha,
    timeSec: t,
  };
}
