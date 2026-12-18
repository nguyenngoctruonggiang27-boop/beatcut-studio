import { buildArchetypeRecipe } from "./autoDirector";
import { SFX_CATALOG, type SfxId } from "./sfxSynth";
import { buildProjectFromTemplate, type EditProject } from "./studioTimelineStore";
import { BUILTIN_TEMPLATES, type TemplateBlueprint } from "./templateLibrary";
import type { EditRecipe, FullTrackDualAnalysis, MusicTelemetry } from "./types";

export interface GeneratedTemplate {
  blueprint: TemplateBlueprint;
  matchScore: number;
  isBestMatch: boolean;
  badge: string;
  matchReason: string;
  recipe: EditRecipe;
  project: EditProject;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function buildRecipeFromBlueprint(
  bp: TemplateBlueprint,
  telemetry: MusicTelemetry,
  matchReason: string
): EditRecipe {
  const base = buildArchetypeRecipe(bp.archetype, telemetry);
  return {
    ...base,
    archetypeId: bp.archetype,
    label: bp.name,
    reasoning: matchReason,
    transitionStyle: bp.transitionStyle,
    photo1Filter: bp.colorFilter,
    photo2Filter: bp.photo2KeepOriginalColor ? "original" : "same_as_photo1",
    overlays: {
      ...base.overlays,
      lightLeakIntro: bp.fxFlags.filmBurn,
      filmDust: bp.fxFlags.filmDust,
      sparkles: bp.fxFlags.filmDust && bp.category === "gentle",
      vignette: bp.vignetteEnabled,
      bwReveal: bp.fxFlags.bwIntro,
      grid3x3AtDrop: bp.fxFlags.grid9,
      stutterFlash: bp.fxFlags.glitchBurst,
    },
    motionParams: {
      ...base.motionParams,
      photo1DriftAmp:
        bp.photo1Motion === "subtle" ? 0.006 : bp.photo1Motion === "strong" ? 0.011 : 0.008,
      photo2TiltStartDeg: bp.photo2SmoothTilt ? (bp.id === "double_flash_bass" ? 2.0 : 1.5) : 0,
      photo2TiltEndDeg: bp.photo2SmoothTilt ? (bp.id === "double_flash_bass" ? -2.0 : -1.5) : 0,
      exposurePulseAmp: clamp(0.18 * bp.flashIntensity, 0.05, 0.28),
    },
    source: "offline",
  };
}

function scoreBlueprintForMusic(
  bp: TemplateBlueprint,
  t: MusicTelemetry,
  photoCount: number
): { score: number; reason: string } {
  const contrast = t.dropContrastDb;
  const kickCov = t.kickCoverageRatio;
  const bpm = t.bpm;
  const intro = t.introDuration;

  if (bp.isUserTemplate) {
    const base = 74 + (t.hasStrongDrop && bp.fxFlags.beatFlash ? 8 : 4);
    return {
      score: clamp(Math.round(base), 55, 94),
      reason: "Mẫu bạn tự lưu — đã căn lại theo nhịp bài nhạc này",
    };
  }

  switch (bp.id) {
    case "film_burn_gentle": {
      let score = 62;
      if (contrast < 5.0) score += 22;
      if (kickCov < 0.45) score += 12;
      if (t.preDropEnergy < 0.42) score += 6;
      if (t.hasStrongDrop && contrast >= 6.5) score -= 18;
      return {
        score: clamp(score, 35, 98),
        reason:
          contrast < 5.0
            ? "Hợp nhạc êm dịu, ít trống mạnh"
            : "Màu phim ấm, chuyển cảnh trôi mượt",
      };
    }

    case "bw_color_reveal": {
      let score = 64;
      if (intro >= 3.2 && contrast >= 6.5) score += 24;
      else if (t.hasStrongDrop) score += 12;
      if (kickCov >= 0.45) score += 7;
      if (contrast < 4.0) score -= 16;
      return {
        score: clamp(score, 35, 99),
        reason:
          t.hasStrongDrop
            ? "Hợp nhạc có đoạn dạo êm và cao trào rõ"
            : "Mở đầu đen trắng dịu, tới cao trào bung màu",
      };
    }

    case "double_flash_bass": {
      let score = 70;
      if (t.hasStrongDrop) score += 18;
      if (contrast >= 5.5 && contrast < 7.5) score += 8;
      if (kickCov >= 0.5) score += 6;
      if (bpm >= 112 && bpm <= 145) score += 5;
      if (contrast < 3.8) score -= 18;
      return {
        score: clamp(score, 40, 99),
        reason: t.hasStrongDrop
          ? "Hợp nhạc nhịp rõ, cao trào bung sáng đẹp"
          : "Nháy đúp gọn theo nhịp, dễ phối mọi ảnh",
      };
    }

    case "fast_stutter_beat": {
      let score = 58;
      if (t.hasStutterIntro) score += 28;
      if (contrast >= 5.5) score += 9;
      if (bpm >= 122) score += 5;
      if (!t.hasStutterIntro && contrast < 5.0) score -= 12;
      return {
        score: clamp(score, 32, 98),
        reason: t.hasStutterIntro
          ? "Bắt trúng đoạn dồn nhịp trước cao trào"
          : "Hợp nhạc nhanh cần nháy dồn nổi bật",
      };
    }

    case "nine_grid_climax": {
      let score = 56;
      if (photoCount >= 3) score += 24;
      else if (photoCount === 2) score += 6;
      if (t.hasStrongDrop) score += 11;
      if (contrast < 4.5 && photoCount < 3) score -= 10;
      return {
        score: clamp(score, 35, 97),
        reason:
          photoCount >= 3
            ? "Tôn nhiều ảnh bằng lưới 9 ô ngay cao trào"
            : "Hợp đoạn bùng nổ với hiệu ứng chia khung",
      };
    }

    case "cinematic_zoom": {
      let score = 60;
      if (contrast < 5.2) score += 18;
      if (kickCov < 0.55) score += 8;
      if (bpm <= 115) score += 8;
      return {
        score: clamp(score, 38, 94),
        reason: "Hợp nhạc có chiều sâu, ít chớp, rõ chân dung",
      };
    }

    case "dreamy_mist_intro": {
      let score = 59;
      if (intro >= 3.5 && t.preDropEnergy < 0.45) score += 20;
      if (contrast < 4.8) score += 12;
      return {
        score: clamp(score, 38, 95),
        reason: "Hợp ảnh kỷ niệm, mở màn mờ sương nhẹ",
      };
    }

    case "rapid_beat_cuts": {
      let score = 54;
      if (photoCount >= 3) score += 25;
      if (bpm >= 120) score += 12;
      if (kickCov >= 0.55) score += 8;
      if (photoCount <= 1) score -= 24;
      return {
        score: clamp(score, 30, 99),
        reason:
          photoCount >= 3
            ? "Đổi ảnh liên tục mỗi 4 nhịp trống cực bắt tai"
            : "Thêm 3–5 ảnh sẽ phát huy hết nhịp cắt nhanh",
      };
    }

    default:
      return {
        score: 70,
        reason: bp.tagline,
      };
  }
}

export function generateTemplatesForMusic(
  telemetry: MusicTelemetry,
  analysis: FullTrackDualAnalysis,
  photoCount: number,
  userTemplates: TemplateBlueprint[] = [],
  existingAudioMeta?: {
    name?: string;
    waveformPeaks?: number[];
    volume?: number;
    loopShortMusic?: boolean;
  }
): GeneratedTemplate[] {
  // Respect smart duration law strictly:
  // track < 30s -> 100% duration, musicStartOffset = 0; >= 30s -> default >= 15s (commonly 20s)
  const normalizedAnalysis: FullTrackDualAnalysis = {
    ...analysis,
    clipDurationSec:
      analysis.trackDurationSec > 0 && analysis.trackDurationSec < 30
        ? analysis.trackDurationSec
        : analysis.clipDurationSec || 20,
    musicStartOffset:
      analysis.trackDurationSec > 0 && analysis.trackDurationSec < 30
        ? 0
        : analysis.musicStartOffset,
  };

  const allBlueprints = [...BUILTIN_TEMPLATES, ...userTemplates];
  const scored: GeneratedTemplate[] = allBlueprints.map((bp) => {
    const { score, reason } = scoreBlueprintForMusic(bp, telemetry, photoCount);
    const recipe = buildRecipeFromBlueprint(bp, telemetry, reason);
    const project = buildProjectFromTemplate(
      bp,
      normalizedAnalysis,
      recipe,
      photoCount,
      undefined,
      existingAudioMeta
    );
    return {
      blueprint: bp,
      matchScore: score,
      isBestMatch: false,
      badge: bp.isUserTemplate ? "Mẫu riêng" : "",
      matchReason: reason,
      recipe,
      project,
    };
  });

  scored.sort((a, b) => b.matchScore - a.matchScore);
  if (scored.length > 0) {
    scored[0].isBestMatch = true;
    scored[0].badge = "Hợp nhất";
  }

  return scored;
}

export function normalizeSfxId(raw: unknown): SfxId | null {
  if (typeof raw !== "string") return null;
  const hit = SFX_CATALOG.find((s) => s.id === raw);
  return hit ? hit.id : null;
}
