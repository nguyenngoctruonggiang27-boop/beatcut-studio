import referenceBlueprint from "./referenceBlueprint.json";
import type {
  DoubleFlashTransitionState,
  DualPhotoFrameState,
  DualPhotoKeyframe,
  DualPhotoTimeline,
  EditRecipe,
  FxToggles,
  Photo1MotionStrength,
  PulseStrength,
  TransitionStyle,
} from "./types";

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a: number, b: number, u: number): number {
  return a + (b - a) * u;
}

function smooth01(x: number): number {
  const u = clamp01(x);
  return u * u * (3 - 2 * u);
}

function outCubic(x: number): number {
  const t = clamp01(x);
  return 1 - Math.pow(1 - t, 3);
}

/** Rule 1: CapCut "Ra chạm dần" (Ease-Out) curve: fast start at keyframe, smooth deceleration. */
export function easeOutCapCut(u: number): number {
  const x = clamp01(u);
  return 1.0 - Math.pow(1.0 - x, 2.4);
}

/** Soft Cubic Bezier (0.22, 0.88, 0.36, 1.0) for calm natural Photo 1 drift without robotic snap. */
export function easeOutSmoothCapCut(u: number): number {
  const target = clamp01(u);
  if (target <= 0) return 0;
  if (target >= 1) return 1;
  const p1x = 0.22;
  const p1y = 0.88;
  const p2x = 0.36;
  const p2y = 1.0;
  let x = target;
  for (let i = 0; i < 5; i++) {
    const inv = 1 - x;
    const bx = 3 * inv * inv * x * p1x + 3 * inv * x * x * p2x + x * x * x;
    const dbx = 3 * inv * inv * p1x + 6 * inv * x * (p2x - p1x) + 3 * x * x * (1 - p2x);
    if (Math.abs(dbx) < 1e-5) break;
    x = clamp01(x - (bx - target) / dbx);
  }
  const inv = 1 - x;
  return clamp01(3 * inv * inv * x * p1y + 3 * inv * x * x * p2y + x * x * x);
}

const BP_DEFAULTS = referenceBlueprint?.calibratedDefaults ?? {
  introFadeSec: 0.65,
  introBlur: 0.018,
  photo1DriftX: 0.014,
  photo1DriftY: 0.0118,
  exposurePeakAlpha: 0.187,
  exposureDecayExp: 1.65,
};

const INTRO_FADE_SEC = Math.min(0.75, Math.max(0.50, BP_DEFAULTS.introFadeSec ?? 0.65));
const INTRO_BLUR_AMP = Math.min(0.022, Math.max(0.015, BP_DEFAULTS.introBlur ?? 0.018));
const BASE_DRIFT_X = Math.min(0.016, Math.max(0.008, BP_DEFAULTS.photo1DriftX ?? 0.014));
const BASE_DRIFT_Y = Math.min(0.016, Math.max(0.007, BP_DEFAULTS.photo1DriftY ?? 0.0118));
const BASE_EXPOSURE_PEAK = Math.min(0.22, Math.max(0.16, BP_DEFAULTS.exposurePeakAlpha ?? 0.187));
const EXPOSURE_DECAY_EXP = Math.min(2.0, Math.max(1.3, BP_DEFAULTS.exposureDecayExp ?? 1.65));

// CapCut Plus (+) Keyframe sequence alternating gently through Center:
// Center -> Left -> Center -> Right -> Center -> Up -> Center -> Down -> repeat
const PHOTO1_PLUS_UNIT: readonly { x: number; y: number }[] = [
  { x: 0, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 0, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: 0 },
  { x: 0, y: -1 },
];

export interface BuildTimelineInput {
  durationSec: number;
  dropTime: number;
  beatTimes: number[];
  photo1KeyTimes?: number[];
  photo2BeatTimes?: number[];
  /** Motion grid used strictly for Photo 1 (+) interpolation. */
  motionGridTimes?: number[];
  /** Pure kick-drum times ONLY used for Black Overlay Fade-Out & Photo 2 Y-lift. Empty = 0 flash! */
  kickTimes?: number[];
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
  /** Drop transition style: 'double_flash' (default CapCut Double Flash), 'soft_blur', or 'none'. */
  transitionStyle?: TransitionStyle;
  /** Photo 1 (+) drift strength: 'subtle' (~0.7%), 'medium' (default ~1.1%), 'strong' (~1.5%). */
  photo1MotionStrength?: Photo1MotionStrength;
  /** Optional Auto-Director EditRecipe overriding motion, transitions & CapCut FX modules. */
  recipe?: EditRecipe;
  /** Distinct photo slot count (1..5). Defaults to 2. */
  photoCount?: number;
  /** Detected pre-drop rapid stutter timestamps (sec) for stutter_bass archetype. */
  stutterTimes?: number[];
  /** Individual UI toggles for Light Leak, Dust/Sparkles, and Captions. */
  fxToggles?: FxToggles;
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

  const motionRaw = input.motionGridTimes ?? input.photo1KeyTimes;
  let p1Times =
    motionRaw && motionRaw.length >= 2
      ? [...motionRaw]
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

  const recipe = input.recipe;
  const p1Motion: Photo1MotionStrength = input.photo1MotionStrength ?? "medium";
  const motionMult = p1Motion === "subtle" ? 0.65 : p1Motion === "strong" ? 1.35 : 1.0;
  const ampX = recipe
    ? Math.min(0.016, Math.max(0, recipe.motionParams.photo1DriftAmp))
    : Math.min(0.016, BASE_DRIFT_X * motionMult);
  const ampY = recipe ? Number((ampX * 0.85).toFixed(5)) : Math.min(0.016, BASE_DRIFT_Y * motionMult);

  const effTransition: TransitionStyle = recipe ? recipe.transitionStyle : (input.transitionStyle ?? "double_flash");
  const effPhoto2KeepOrig = recipe
    ? recipe.photo2Filter === "original"
    : (input.photo2KeepOriginalColor ?? true);
  const effVignette = (input.vignetteEnabled ?? true) && (recipe ? recipe.overlays.vignette : true);
  const photoCount = Math.max(1, Math.min(5, Math.round(input.photoCount ?? 2)));
  const fxToggles: FxToggles = input.fxToggles
    ? { ...input.fxToggles }
    : { lightLeak: true, dust: true, caption: true };

  const photoSchedule: { start: number; idx: number }[] = [{ start: 0, idx: 0 }];
  if (photoCount >= 2) {
    photoSchedule.push({ start: cutT, idx: 1 });
  }
  if (photoCount >= 3) {
    const cycleStep = (8 * 60) / bpm;
    let cursor = recipe?.archetypeId === "multi_glitch_grid" ? cutT + 2.0 : cutT + cycleStep;
    let nextIdx = 2 % photoCount;
    if (nextIdx === 0 && photoCount > 1) nextIdx = 1;
    while (cursor < dur - 0.15) {
      photoSchedule.push({ start: Number(cursor.toFixed(3)), idx: nextIdx });
      nextIdx = nextIdx >= photoCount - 1 ? 1 : nextIdx + 1;
      cursor += cycleStep;
    }
  }

  const photo1Keyframes: DualPhotoKeyframe[] = p1Times.map((t, idx) => {
    const pos = PHOTO1_PLUS_UNIT[idx % PHOTO1_PLUS_UNIT.length];
    return {
      timeSec: t,
      offsetX: Number((pos.x * ampX).toFixed(5)),
      offsetY: Number((pos.y * ampY).toFixed(5)),
      scale: 1.14,
    };
  });

  // Pure kick times for Optical Exposure Fade & Photo 2 Y=0/Y=5 lift (preserve empty [] when track has no kicks)
  let kickTimes: number[];
  if (input.kickTimes !== undefined) {
    kickTimes = Array.from(
      new Set(
        input.kickTimes
          .filter((k) => Number.isFinite(k) && k >= 0 && k <= dur)
          .map((k) => Number(k.toFixed(3)))
      )
    ).sort((a, b) => a - b);
  } else {
    kickTimes = Array.from(
      new Set(
        [...p1Times.filter((k) => k >= 0.55 && k < cutT - 0.04), ...p2Times].map((x) =>
          Number(x.toFixed(3))
        )
      )
    ).sort((a, b) => a - b);
  }

  return {
    durationSec: dur,
    dropTime: cutT,
    bpm,
    pulseStrength,
    flashIntensity,
    photo2KeepOriginalColor: effPhoto2KeepOrig,
    photo2SmoothTilt: input.photo2SmoothTilt ?? true,
    vignetteEnabled: effVignette,
    transitionStyle: effTransition,
    photo1MotionStrength: p1Motion,
    photo1Keyframes,
    photo1FlashTimes: kickTimes,
    photo2BeatTimes: p2Times,
    kickTimes,
    ...(recipe ? { recipe } : {}),
    ...(input.photoCount !== undefined ? { photoCount } : {}),
    ...(input.stutterTimes ? { stutterTimes: [...input.stutterTimes] } : {}),
    ...(input.fxToggles ? { fxToggles } : {}),
    ...(photoCount >= 3 || recipe ? { photoSchedule } : {}),
  };
}

/**
 * Evaluate CapCut 0.56s Double Flash ("Nháy đúp") Drop transition curve around dropTime.
 * Window: dt in [-0.20s, +0.36s]:
 *  1) dt [-0.20..-0.14]: Opening sharp dark blink (darkDip peak ~0.58 at -0.18s)
 *  2) dt [-0.14..0.00]: Build-up + secondary pre-drop dip (-0.07s) + smooth cross-dissolve (-0.02..+0.02s)
 *  3) dt [0.00..+0.05]: Peak 1 flash glow + blur (blur 0.032, bloom +0.32, rgbSplit 0.011, zoom +0.06)
 *  4) dt [+0.05..+0.13]: Rapid Focus Lock 1 (blur ~0.0065, bloom ~0.035)
 *  5) dt [+0.13..+0.23]: Double Flash Bounce #2 peaking at +0.18s (blur ~0.019, bloom +0.19)
 *  6) dt [+0.23..+0.36]: Smooth Ease-Out Cubic landing to 0.0
 */
export function evaluateDoubleFlashTransition(
  tSec: number,
  dropTime: number,
  style: TransitionStyle = "double_flash"
): DoubleFlashTransitionState {
  const dt = tSec - dropTime;
  if (style === "none") {
    return {
      photoMix: dt >= 0 ? 1 : 0,
      blurAmount: 0,
      bloomGain: 0,
      darkDip: 0,
      rgbSplit: 0,
      zoomPulse: 0,
    };
  }

  if (style === "soft_blur") {
    const photoMix = dt <= -0.02 ? 0 : dt >= 0.02 ? 1 : smooth01((dt + 0.02) / 0.04);
    if (dt < -0.14 || dt >= 0.36) {
      return {
        photoMix: dt >= 0 ? 1 : 0,
        blurAmount: 0,
        bloomGain: 0,
        darkDip: 0,
        rgbSplit: 0,
        zoomPulse: 0,
      };
    }
    if (dt < 0) {
      const u = smooth01((dt + 0.14) / 0.14);
      return {
        photoMix,
        blurAmount: 0.020 * u,
        bloomGain: 0.06 * u,
        darkDip: 0.16 * u,
        rgbSplit: 0.0025 * u,
        zoomPulse: 0.03 * u,
      };
    }
    const q = 1.0 - outCubic(dt / 0.36);
    return {
      photoMix,
      blurAmount: 0.022 * q,
      bloomGain: 0.08 * q,
      darkDip: 0,
      rgbSplit: 0.0025 * q,
      zoomPulse: 0.03 * q,
    };
  }

  // 'double_flash' (0.56s: dropTime - 0.20s .. dropTime + 0.36s), clean max rgbSplit <= 0.0042
  if (dt < -0.20 || dt >= 0.36) {
    return {
      photoMix: dt >= 0 ? 1 : 0,
      blurAmount: 0,
      bloomGain: 0,
      darkDip: 0,
      rgbSplit: 0,
      zoomPulse: 0,
    };
  }

  const photoMix = dt <= -0.02 ? 0 : dt >= 0.02 ? 1 : smooth01((dt + 0.02) / 0.04);

  // Phase 1: dt [-0.20 .. -0.14) Opening sharp dark flash
  if (dt < -0.14) {
    const darkDip =
      dt < -0.18
        ? 0.58 * outCubic((dt + 0.20) / 0.02)
        : lerp(0.58, 0.10, outCubic((dt + 0.18) / 0.04));
    const blurAmount = lerp(0.0, 0.008, smooth01((dt + 0.20) / 0.06));
    return { photoMix, blurAmount, bloomGain: 0, darkDip, rgbSplit: 0, zoomPulse: 0 };
  }

  // Phase 2: dt [-0.14 .. 0.00) Build-up + secondary dip at -0.07s + flash onset into Peak 1
  if (dt < 0.0) {
    let darkDip = 0;
    if (dt < -0.07) {
      darkDip = lerp(0.10, 0.22, smooth01((dt + 0.14) / 0.07));
    } else if (dt < -0.02) {
      darkDip = lerp(0.22, 0.0, smooth01((dt + 0.07) / 0.05));
    }
    if (dt < -0.02) {
      const u = smooth01((dt + 0.14) / 0.12);
      const bloomGain = dt > -0.04 ? lerp(0.0, 0.14, smooth01((dt + 0.04) / 0.02)) : 0;
      return {
        photoMix,
        blurAmount: lerp(0.008, 0.028, u),
        bloomGain,
        darkDip,
        rgbSplit: lerp(0.0, 0.0034, u),
        zoomPulse: lerp(0.0, 0.05, u),
      };
    }
    const u = smooth01((dt + 0.02) / 0.02);
    return {
      photoMix,
      blurAmount: lerp(0.028, 0.032, u),
      bloomGain: lerp(0.14, 0.32, u),
      darkDip: 0,
      rgbSplit: lerp(0.0034, 0.0042, u),
      zoomPulse: lerp(0.05, 0.06, u),
    };
  }

  // Phase 3: dt [0.00 .. +0.05) Peak 1 Bloom & Blur
  if (dt < 0.05) {
    const u = smooth01(dt / 0.05);
    return {
      photoMix,
      blurAmount: lerp(0.032, 0.029, u),
      bloomGain: lerp(0.32, 0.28, u),
      darkDip: 0,
      rgbSplit: lerp(0.0042, 0.0036, u),
      zoomPulse: lerp(0.06, 0.052, u),
    };
  }

  // Phase 4: dt [+0.05 .. +0.13) Focus Lock 1 Valley
  if (dt < 0.13) {
    const u = outCubic((dt - 0.05) / 0.08);
    return {
      photoMix,
      blurAmount: lerp(0.029, 0.0065, u),
      bloomGain: lerp(0.28, 0.035, u),
      darkDip: 0,
      rgbSplit: lerp(0.0036, 0.0007, u),
      zoomPulse: lerp(0.052, 0.010, u),
    };
  }

  // Phase 5: dt [+0.13 .. +0.23) Double Flash Bounce #2 (Peak at +0.18s)
  if (dt < 0.23) {
    if (dt < 0.18) {
      const u = smooth01((dt - 0.13) / 0.05);
      return {
        photoMix,
        blurAmount: lerp(0.0065, 0.019, u),
        bloomGain: lerp(0.035, 0.19, u),
        darkDip: 0,
        rgbSplit: lerp(0.0007, 0.0022, u),
        zoomPulse: lerp(0.010, 0.026, u),
      };
    }
    const u = smooth01((dt - 0.18) / 0.05);
    return {
      photoMix,
      blurAmount: lerp(0.019, 0.013, u),
      bloomGain: lerp(0.19, 0.12, u),
      darkDip: 0,
      rgbSplit: lerp(0.0022, 0.0014, u),
      zoomPulse: lerp(0.026, 0.016, u),
    };
  }

  // Phase 6: dt [+0.23 .. +0.36) Smooth Ease-Out Cubic Landing to 0.0
  const q = 1.0 - outCubic((dt - 0.23) / 0.13);
  return {
    photoMix,
    blurAmount: 0.013 * q,
    bloomGain: 0.12 * q,
    darkDip: 0,
    rgbSplit: 0.0014 * q,
    zoomPulse: 0.016 * q,
  };
}

function estimateKickPeriod(kickTimes: number[], bpm: number): number {
  const gaps: number[] = [];
  for (let i = 1; i < kickTimes.length; i++) {
    const g = kickTimes[i] - kickTimes[i - 1];
    if (g >= 0.24 && g <= 1.20) gaps.push(g);
  }
  if (gaps.length > 0) {
    gaps.sort((a, b) => a - b);
    return Math.max(0.32, Math.min(0.65, gaps[Math.floor(gaps.length / 2)]));
  }
  return Math.max(0.38, Math.min(0.56, 60 / Math.max(65, Math.min(175, bpm))));
}

/** Kick-only Full-Interval Black Overlay Fade-Out: 0.0 during drumless intros/breakdowns. */
function computeKickBlackOverlay(
  kickTimes: number[],
  t: number,
  bpm: number,
  peakAlpha: number
): number {
  if (peakAlpha <= 0.001 || kickTimes.length === 0 || t < kickTimes[0]) return 0;
  const beatPeriod = estimateKickPeriod(kickTimes, bpm);

  let activeIdx = -1;
  for (let i = 0; i < kickTimes.length; i++) {
    if (kickTimes[i] <= t) {
      activeIdx = i;
    } else {
      break;
    }
  }
  if (activeIdx < 0) return 0;

  const k0 = kickTimes[activeIdx];
  if (k0 < 0.55) return 0;
  const gap = activeIdx < kickTimes.length - 1 ? kickTimes[activeIdx + 1] - k0 : Infinity;
  const fadeDur = gap <= 1.55 * beatPeriod ? gap : beatPeriod;
  const elapsed = t - k0;
  if (elapsed < 0 || elapsed > fadeDur) return 0;

  const u = clamp01(elapsed / Math.max(1e-4, fadeDur));
  return peakAlpha * Math.pow(1.0 - u, EXPOSURE_DECAY_EXP);
}

export function evaluateDualPhotoFrame(
  timeline: DualPhotoTimeline,
  tSec: number
): DualPhotoFrameState {
  const dur = Math.max(1.0, timeline.durationSec);
  const t = Math.max(0, Math.min(dur, tSec));
  const cutT = timeline.dropTime;
  const recipe = timeline.recipe;
  const flashScale = timeline.flashIntensity ?? 1.0;
  const basePeak = recipe ? recipe.motionParams.exposurePulseAmp : BASE_EXPOSURE_PEAK;
  const peakAlpha = Math.max(0, Math.min(0.40, basePeak * flashScale));
  const blurAngle = 0.42;

  const tStyle: TransitionStyle = timeline.transitionStyle ?? "double_flash";
  const tr = evaluateDoubleFlashTransition(t, cutT, tStyle);
  const dtRel = t - cutT;

  let overlayAlpha = computeKickBlackOverlay(
    timeline.kickTimes,
    t,
    timeline.bpm,
    peakAlpha
  );
  if (tStyle === "double_flash" && dtRel >= -0.02 && dtRel < 0.36) {
    const mask = dtRel < 0.24 ? 0 : smooth01((dtRel - 0.24) / 0.12);
    overlayAlpha *= mask;
  }

  const photo2Filtered = !timeline.photo2KeepOriginalColor;

  // Auto-Director CapCut FX channels (all strictly 0 when no recipe is present)
  let bwAmount = 0;
  let lightLeak = 0;
  let dustSparkle = 0;
  let glitchAmount = 0;
  let gridMode = 0;
  let stutterFlash = 0;

  if (recipe) {
    const fx = timeline.fxToggles ?? { lightLeak: true, dust: true, caption: true };
    const ov = recipe.overlays;
    const arch = recipe.archetypeId;

    if (fx.lightLeak) {
      if (arch === "chill_intro" || (ov.lightLeakIntro && arch !== "bw_drop_reveal")) {
        const introLeak =
          t < 1.2 ? 0.85 * smooth01(t / 0.12) * (1 - smooth01((t - 0.25) / 0.95)) : 0;
        const dropLeak = Math.abs(dtRel) < 0.35 ? 0.35 * (1 - Math.abs(dtRel) / 0.35) : 0;
        lightLeak = introLeak + dropLeak;
      } else if (arch === "bw_drop_reveal") {
        lightLeak = Math.abs(dtRel) < 0.3 ? 0.4 * (1 - Math.abs(dtRel) / 0.3) : 0;
      }
    }

    if (fx.dust) {
      if (arch === "chill_intro") {
        dustSparkle = 0.6;
      } else if (arch === "bw_drop_reveal") {
        dustSparkle = t >= cutT ? 0.35 : 0;
      } else if (arch === "multi_glitch_grid") {
        dustSparkle = 0.3;
      } else if (ov.filmDust || ov.sparkles) {
        dustSparkle = 0.3;
      }
    }

    if (arch === "bw_drop_reveal") {
      bwAmount = t < cutT ? 1 : 1 - smooth01(dtRel / 0.18);
    } else if (arch === "stutter_bass") {
      bwAmount = t < cutT ? 1 : 1 - smooth01(dtRel / 0.10);
    } else if (ov.bwReveal) {
      bwAmount = t < cutT ? 1 : 1 - smooth01(dtRel / 0.18);
    }

    if (arch === "stutter_bass" || ov.stutterFlash) {
      const sTimes =
        timeline.stutterTimes && timeline.stutterTimes.length > 0
          ? timeline.stutterTimes
          : [cutT - 0.6, cutT - 0.45, cutT - 0.3, cutT - 0.15];
      for (let i = 0; i < sTimes.length; i++) {
        const s = sTimes[i];
        if (t >= s && t < s + 0.11) {
          stutterFlash = (i % 2 === 0 ? -0.8 : 0.6) * (1 - (t - s) / 0.11);
          break;
        }
      }
    }

    if (arch === "multi_glitch_grid" || ov.grid3x3AtDrop) {
      glitchAmount = Math.abs(dtRel) < 0.2 ? 1 - Math.abs(dtRel) / 0.2 : 0;
      if (dtRel >= 0 && dtRel <= 2.0) {
        gridMode = smooth01(dtRel / 0.12) * (1 - smooth01((dtRel - 1.75) / 0.25));
      }
    }
  }

  // Multi-photo scheduling (only when photoCount >= 3; otherwise A=0, B=1, filterA=true)
  let photoIndexA = 0;
  let photoIndexB = 1;
  let filterA = true;
  let finalPhotoMix = tr.photoMix;
  if ((timeline.photoCount ?? 2) >= 3 && timeline.photoSchedule && timeline.photoSchedule.length >= 2) {
    const sched = timeline.photoSchedule;
    if (t < sched[1].start) {
      photoIndexA = 0;
      photoIndexB = 1;
      filterA = true;
      finalPhotoMix = tr.photoMix;
    } else {
      let curK = 1;
      for (let k = 1; k < sched.length; k++) {
        if (t >= sched[k].start) curK = k;
        else break;
      }
      // Check smooth cross-dissolve around post-drop schedule switches k >= 2
      let switched = false;
      for (let k = 2; k < sched.length; k++) {
        const s = sched[k].start;
        if (t >= s - 0.06 && t <= s + 0.06) {
          photoIndexA = sched[k - 1].idx;
          photoIndexB = sched[k].idx;
          finalPhotoMix = smooth01((t - (s - 0.06)) / 0.12);
          filterA = photo2Filtered;
          switched = true;
          break;
        }
      }
      if (!switched) {
        if (curK === 1 && dtRel < 0.36) {
          photoIndexA = 0;
          photoIndexB = 1;
          filterA = true;
          finalPhotoMix = tr.photoMix;
        } else {
          const curIdx = sched[curK].idx;
          photoIndexA = curIdx;
          photoIndexB = curIdx;
          filterA = curK === 1 && tr.photoMix < 0.999 ? true : photo2Filtered;
          finalPhotoMix = curIdx === 0 ? 0 : 1;
        }
      }
    }
  }

  const fxSpread = recipe
    ? {
        bwAmount,
        lightLeak,
        dustSparkle,
        glitchAmount,
        gridMode,
        stutterFlash,
        photoIndexA,
        photoIndexB,
        filterA,
      }
    : {
        bwAmount: 0,
        lightLeak: 0,
        dustSparkle: 0,
        glitchAmount: 0,
        gridMode: 0,
        stutterFlash: 0,
        photoIndexA: 0,
        photoIndexB: 1,
        filterA: true,
      };

  if (t < cutT) {
    // -------------------- SEGMENT 1: PHOTO 1 (CALM FILM DRIFT + CALIBRATED SMOOTH FADE-IN) --------------------
    const introDur = recipe?.archetypeId === "chill_intro" ? 0.8 : INTRO_FADE_SEC;
    const introU = t < introDur ? outCubic(t / introDur) : 1.0;
    const fadeAlpha = introU;
    let introBlur = t < introDur ? (recipe?.archetypeId === "chill_intro" ? 0.022 : INTRO_BLUR_AMP) * (1.0 - introU) : 0;
    if (recipe?.archetypeId === "multi_glitch_grid" && t < 1.2) {
      introBlur = Math.max(introBlur, 0.02 * (1 - smooth01(t / 1.2)));
    }

    // Gentle Plus (+) drift over slow beats using smooth Bezier (0.22, 0.88, 0.36, 1.0)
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
      const u = easeOutSmoothCapCut((t - a.timeSec) / span);
      offsetX = a.offsetX + (b.offsetX - a.offsetX) * u;
      offsetY = a.offsetY + (b.offsetY - a.offsetY) * u;
    }

    return {
      activePhoto: 1,
      applyPhoto1Filter: true,
      photo2Filtered,
      photoMix: finalPhotoMix,
      vignetteEnabled: timeline.vignetteEnabled,
      offsetX,
      offsetY,
      visualZoom: 1.0,
      scale: 1.14 + tr.zoomPulse,
      rotationRad: 0,
      blurAmount: Math.max(introBlur, tr.blurAmount),
      blurAngle,
      rgbSplit: tr.rgbSplit,
      bloomGain: tr.bloomGain,
      darkDip: tr.darkDip,
      blackFlashAlpha: overlayAlpha,
      fadeAlpha,
      timeSec: t,
      ...fxSpread,
    };
  }

  // -------------------- SEGMENT 2: PHOTO 2 (+2deg/110% -> 0deg/105% -> -2deg/100%, Kick Y=0/Y=5) --------------------
  const dtDrop = t - cutT;

  // Photo 2 starts already tilted +2.0 deg at 110% zoom (p=0), sweeps smoothly through 0 deg / 105% (p=0.5) to -2.0 deg / 100% (p=1.0)
  const safeBaseScale = 1.08;
  const T2 = Math.max(0.001, dur - cutT);
  const p = clamp01(dtDrop / T2);
  const zStart = recipe ? recipe.motionParams.photo2ZoomStart : 1.10;
  const zEnd = recipe ? recipe.motionParams.photo2ZoomEnd : 1.0;
  const tStart = recipe ? recipe.motionParams.photo2TiltStartDeg : 2.0;
  const tEnd = recipe ? recipe.motionParams.photo2TiltEndDeg : -2.0;
  const visualZoom = zStart + (zEnd - zStart) * p;
  const rotDeg = tStart + (tEnd - tStart) * p;
  const scale = safeBaseScale * (visualZoom + tr.zoomPulse);
  const rotationRad = timeline.photo2SmoothTilt ? (rotDeg * Math.PI) / 180 : 0;

  // Photo 2 Y=0 on true kick, Y=5 (+liftY) midway between continuous kicks (0 during drumless breaks)
  const strength = timeline.pulseStrength;
  const liftY = recipe
    ? recipe.motionParams.midBeatLiftY
    : strength === "light"
      ? 0.0035
      : strength === "strong"
        ? 0.0078
        : 0.0052;
  const kickPeriod = estimateKickPeriod(timeline.kickTimes, timeline.bpm);
  const p2Kicks = timeline.kickTimes.filter((k) => k >= cutT - 0.02);
  let offsetY = 0;
  if (p2Kicks.length >= 1) {
    let a = -1;
    let b = -1;
    for (let i = 0; i < p2Kicks.length - 1; i++) {
      const k0 = p2Kicks[i];
      const k1 = p2Kicks[i + 1];
      if (t >= k0 && t <= k1 && k1 - k0 <= 1.55 * kickPeriod) {
        a = k0;
        b = k1;
        break;
      }
    }
    if (a < 0 && p2Kicks.length >= 2) {
      const last = p2Kicks[p2Kicks.length - 1];
      if (t >= last && dur - last <= 1.55 * kickPeriod && dur > last + 0.15) {
        a = last;
        b = Math.min(dur, last + kickPeriod);
      }
    }
    if (a >= 0 && b > a + 1e-4 && t >= a && t <= b) {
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
    applyPhoto1Filter: photo2Filtered,
    photo2Filtered,
    photoMix: finalPhotoMix,
    vignetteEnabled: timeline.vignetteEnabled,
    offsetX: 0,
    offsetY,
    visualZoom,
    scale,
    rotationRad,
    blurAmount: Math.max(tr.blurAmount, outroBlur),
    blurAngle,
    rgbSplit: tr.rgbSplit,
    bloomGain: tr.bloomGain,
    darkDip: tr.darkDip,
    blackFlashAlpha: overlayAlpha,
    fadeAlpha,
    timeSec: t,
    ...fxSpread,
  };
}
