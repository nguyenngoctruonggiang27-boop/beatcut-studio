import type { ArchetypeChoice, ArchetypeId, EditRecipe, MusicTelemetry } from "./types";

export const ARCHETYPE_LABELS: Record<ArchetypeId, string> = {
  chill_intro: "Chill Intro",
  bw_drop_reveal: "Lột Màu B&W",
  stutter_bass: "Stutter Bass",
  radial_rgb_drop: "Nháy Đúp RGB",
  multi_glitch_grid: "Glitch 9 Ô",
};

function clampDrift(v: number): number {
  return Math.max(0, Math.min(0.016, v));
}

export function describeTelemetry(t: MusicTelemetry): string {
  const introKind = t.preDropEnergy < 0.45 ? "êm" : "dồn";
  const dropDesc = t.hasStrongDrop
    ? `Drop bass mạnh (${t.dropContrastDb.toFixed(1)} dB)`
    : `không Drop gắt (${t.dropContrastDb.toFixed(1)} dB)`;
  return `Nhạc intro ${introKind} ${t.introDuration.toFixed(1)}s + ${dropDesc}`;
}

export function buildArchetypeRecipe(id: ArchetypeId, t?: MusicTelemetry): EditRecipe {
  const dropNote = t ? ` (${t.dropContrastDb.toFixed(1)} dB)` : "";
  switch (id) {
    case "chill_intro":
      return {
        archetypeId: "chill_intro",
        label: ARCHETYPE_LABELS.chill_intro,
        reasoning: t
          ? `Nhạc dạo êm ít bass${dropNote} → Tự chọn: Chill Intro + Cháy phim cam`
          : "Tự chọn: Chill Intro + Cháy phim cam & Hạt bụi",
        introStyle: "light_leak_blur",
        transitionStyle: "soft_blur",
        mainMotionStyle: "slow_float",
        photo1Filter: "film_vintage_sharp",
        photo2Filter: "same_as_photo1",
        overlays: {
          lightLeakIntro: true,
          filmDust: true,
          sparkles: true,
          vignette: true,
          bwReveal: false,
          grid3x3AtDrop: false,
          stutterFlash: false,
        },
        motionParams: {
          photo1DriftAmp: clampDrift(0.006),
          photo2TiltStartDeg: 0,
          photo2TiltEndDeg: 0,
          photo2ZoomStart: 1.04,
          photo2ZoomEnd: 1.0,
          midBeatLiftY: 0,
          exposurePulseAmp: 0.08,
        },
        captionStyle: "two_line_tilde",
        source: "offline",
      };

    case "bw_drop_reveal":
      return {
        archetypeId: "bw_drop_reveal",
        label: ARCHETYPE_LABELS.bw_drop_reveal,
        reasoning: t
          ? `Intro rõ ${t.introDuration.toFixed(1)}s + Drop bass mạnh${dropNote} → Tự chọn: Lột Màu Đen Trắng (B&W Reveal)`
          : "Tự chọn: Lột Màu Đen Trắng (B&W Reveal) ngay tại Drop",
        introStyle: "bw_drift",
        transitionStyle: "double_flash",
        mainMotionStyle: "tilt_zoom",
        photo1Filter: "film_vintage_sharp",
        photo2Filter: "original",
        overlays: {
          lightLeakIntro: false,
          filmDust: true,
          sparkles: false,
          vignette: true,
          bwReveal: true,
          grid3x3AtDrop: false,
          stutterFlash: false,
        },
        motionParams: {
          photo1DriftAmp: clampDrift(0.008),
          photo2TiltStartDeg: 1.5,
          photo2TiltEndDeg: -1.5,
          photo2ZoomStart: 1.08,
          photo2ZoomEnd: 1.0,
          midBeatLiftY: 0.0052,
          exposurePulseAmp: 0.187,
        },
        captionStyle: "two_line_tilde",
        source: "offline",
      };

    case "stutter_bass":
      return {
        archetypeId: "stutter_bass",
        label: ARCHETYPE_LABELS.stutter_bass,
        reasoning: t?.hasStutterIntro
          ? `Phát hiện cụm Stutter nhanh trước Drop${dropNote} → Tự chọn: Stutter Bass + Nháy tối nhanh`
          : `Drop vào sớm (${t?.introDuration.toFixed(1) ?? "2.0"}s) + bass nặng → Tự chọn: Stutter Bass`,
        introStyle: "stutter_dark",
        transitionStyle: "double_flash",
        mainMotionStyle: "kick_pulse",
        photo1Filter: "film_cool",
        photo2Filter: "same_as_photo1",
        overlays: {
          lightLeakIntro: false,
          filmDust: false,
          sparkles: false,
          vignette: true,
          bwReveal: true,
          grid3x3AtDrop: false,
          stutterFlash: true,
        },
        motionParams: {
          photo1DriftAmp: clampDrift(0.008),
          photo2TiltStartDeg: 2,
          photo2TiltEndDeg: -2,
          photo2ZoomStart: 1.1,
          photo2ZoomEnd: 1.0,
          midBeatLiftY: 0.0078,
          exposurePulseAmp: 0.22,
        },
        captionStyle: "two_line_tilde",
        source: "offline",
      };

    case "multi_glitch_grid":
      return {
        archetypeId: "multi_glitch_grid",
        label: ARCHETYPE_LABELS.multi_glitch_grid,
        reasoning: t
          ? `Nhiều ảnh + Drop mạnh${dropNote} → Tự chọn: Glitch + Chia lưới 9 ô`
          : "Tự chọn: Glitch chuyển cảnh + Chia lưới 3x3 (9 ô)",
        introStyle: "blur_focus",
        transitionStyle: "soft_blur",
        mainMotionStyle: "grid_cycle",
        photo1Filter: "film_vintage_sharp",
        photo2Filter: "original",
        overlays: {
          lightLeakIntro: false,
          filmDust: true,
          sparkles: false,
          vignette: true,
          bwReveal: false,
          grid3x3AtDrop: true,
          stutterFlash: false,
        },
        motionParams: {
          photo1DriftAmp: clampDrift(0.008),
          photo2TiltStartDeg: 1,
          photo2TiltEndDeg: -1,
          photo2ZoomStart: 1.06,
          photo2ZoomEnd: 1.0,
          midBeatLiftY: 0.004,
          exposurePulseAmp: 0.15,
        },
        captionStyle: "two_line_tilde",
        source: "offline",
      };

    case "radial_rgb_drop":
    default:
      return {
        archetypeId: "radial_rgb_drop",
        label: ARCHETYPE_LABELS.radial_rgb_drop,
        reasoning: t
          ? `Nhịp remix rõ (${t.bpm} BPM) + Drop tương phản cao${dropNote} → Tự chọn: Nháy Đúp RGB`
          : "Tự chọn: Nháy Đúp RGB chuẩn CapCut",
        introStyle: "fade_black",
        transitionStyle: "double_flash",
        mainMotionStyle: "plus_drift",
        photo1Filter: "film_vintage_sharp",
        photo2Filter: "original",
        overlays: {
          lightLeakIntro: false,
          filmDust: false,
          sparkles: false,
          vignette: true,
          bwReveal: false,
          grid3x3AtDrop: false,
          stutterFlash: false,
        },
        motionParams: {
          photo1DriftAmp: clampDrift(0.014),
          photo2TiltStartDeg: 2,
          photo2TiltEndDeg: -2,
          photo2ZoomStart: 1.1,
          photo2ZoomEnd: 1.0,
          midBeatLiftY: 0.0052,
          exposurePulseAmp: 0.187,
        },
        captionStyle: "two_line_tilde",
        source: "offline",
      };
  }
}

export function chooseAutoEditRecipe(
  t: MusicTelemetry,
  photoCount: number,
  choice: ArchetypeChoice = "auto"
): EditRecipe {
  let picked: ArchetypeId;
  if (choice !== "auto") {
    picked = choice;
  } else if (photoCount >= 3 && t.hasStrongDrop) {
    picked = "multi_glitch_grid";
  } else if (!t.hasStrongDrop || t.dropContrastDb < 3.5) {
    picked = "chill_intro";
  } else if (t.hasStutterIntro || (t.introDuration < 2.5 && t.dropContrastDb >= 8)) {
    picked = "stutter_bass";
  } else if (t.introDuration >= 3.0 && t.preDropEnergy < 0.45) {
    picked = "bw_drop_reveal";
  } else {
    picked = "radial_rgb_drop";
  }
  const recipe = buildArchetypeRecipe(picked, t);
  recipe.source = "offline";
  return recipe;
}
