import type { SfxId } from "./sfxSynth";
import type {
  ArchetypeId,
  ColorFilterId,
  Photo1MotionStrength,
  PulseStrength,
  TransitionStyle,
} from "./types";

export type TemplateCategory = "gentle" | "energetic" | "mine";

export interface TemplateFxFlags {
  filmBurn: boolean;
  filmDust: boolean;
  bwIntro: boolean;
  glitchBurst: boolean;
  grid9: boolean;
  beatFlash: boolean;
  dreamyIntroSec: number;
  slowZoom: boolean;
}

export interface TemplateBlueprint {
  id: string;
  name: string;
  category: TemplateCategory;
  tagline: string;
  previewGradient: string;
  previewCssFilter: string;
  isUserTemplate?: boolean;
  archetype: ArchetypeId;
  colorFilter: ColorFilterId;
  colorIntensity: number;
  photo2KeepOriginalColor: boolean;
  transitionStyle: TransitionStyle;
  photo1Motion: Photo1MotionStrength;
  photo2SmoothTilt: boolean;
  vignetteEnabled: boolean;
  flashIntensity: number;
  pulseStrength: PulseStrength;
  fxFlags: TemplateFxFlags;
  rapidCutBeats?: number;
  dropSfxId: SfxId | null;
  dropSfxVolume: number;
  captionStyle: "classic" | "glow" | "minimal";
}

export const BUILTIN_TEMPLATES: TemplateBlueprint[] = [
  {
    id: "film_burn_gentle",
    name: "Cháy Phim Nhẹ Nhàng",
    category: "gentle",
    tagline: "Cháy phim cam mở đầu, trôi êm, hạt bụi lấp lánh",
    previewGradient: "linear-gradient(135deg, #4b2a1f 0%, #8f482b 45%, #2b1d26 100%)",
    previewCssFilter: "sepia(0.18) saturate(1.06) brightness(0.98)",
    archetype: "chill_intro",
    colorFilter: "film_vintage_sharp",
    colorIntensity: 0.72,
    photo2KeepOriginalColor: false,
    transitionStyle: "soft_blur",
    photo1Motion: "subtle",
    photo2SmoothTilt: false,
    vignetteEnabled: true,
    flashIntensity: 0.35,
    pulseStrength: "light",
    fxFlags: {
      filmBurn: true,
      filmDust: true,
      bwIntro: false,
      glitchBurst: false,
      grid9: false,
      beatFlash: false,
      dreamyIntroSec: 0.55,
      slowZoom: true,
    },
    dropSfxId: "whoosh",
    dropSfxVolume: 0.55,
    captionStyle: "classic",
  },
  {
    id: "bw_color_reveal",
    name: "Lột Màu Đen Trắng",
    category: "energetic",
    tagline: "Mở đầu đen trắng dịu, tới cao trào bung màu sắc nét",
    previewGradient: "linear-gradient(135deg, #1b1d22 0%, #525763 48%, #7b4a62 100%)",
    previewCssFilter: "grayscale(0.55) contrast(1.08)",
    archetype: "bw_drop_reveal",
    colorFilter: "ig_plum_rose_matte",
    colorIntensity: 0.76,
    photo2KeepOriginalColor: true,
    transitionStyle: "double_flash",
    photo1Motion: "subtle",
    photo2SmoothTilt: true,
    vignetteEnabled: true,
    flashIntensity: 0.9,
    pulseStrength: "medium",
    fxFlags: {
      filmBurn: false,
      filmDust: true,
      bwIntro: true,
      glitchBurst: false,
      grid9: false,
      beatFlash: true,
      dreamyIntroSec: 0.33,
      slowZoom: false,
    },
    dropSfxId: "boom",
    dropSfxVolume: 0.78,
    captionStyle: "classic",
  },
  {
    id: "double_flash_bass",
    name: "Nháy Đúp Bass Căng",
    category: "energetic",
    tagline: "Lướt mượt dấu cộng, chuyển cảnh nháy đúp, nghiêng theo trống",
    previewGradient: "linear-gradient(135deg, #2a1834 0%, #86386e 50%, #1c2238 100%)",
    previewCssFilter: "contrast(1.06) saturate(1.12)",
    archetype: "radial_rgb_drop",
    colorFilter: "ig_plum_rose_matte",
    colorIntensity: 0.8,
    photo2KeepOriginalColor: true,
    transitionStyle: "double_flash",
    photo1Motion: "medium",
    photo2SmoothTilt: true,
    vignetteEnabled: true,
    flashIntensity: 1.0,
    pulseStrength: "medium",
    fxFlags: {
      filmBurn: false,
      filmDust: false,
      bwIntro: false,
      glitchBurst: false,
      grid9: false,
      beatFlash: true,
      dreamyIntroSec: 0.33,
      slowZoom: false,
    },
    dropSfxId: "flash",
    dropSfxVolume: 0.75,
    captionStyle: "glow",
  },
  {
    id: "fast_stutter_beat",
    name: "Giật Nhịp Nhanh",
    category: "energetic",
    tagline: "Nháy dồn theo chuỗi nhịp nhanh trước cao trào, tông đêm nổi bật",
    previewGradient: "linear-gradient(135deg, #0d1629 0%, #274879 52%, #181a2a 100%)",
    previewCssFilter: "contrast(1.12) brightness(0.95)",
    archetype: "stutter_bass",
    colorFilter: "film_cool",
    colorIntensity: 0.78,
    photo2KeepOriginalColor: false,
    transitionStyle: "double_flash",
    photo1Motion: "medium",
    photo2SmoothTilt: true,
    vignetteEnabled: true,
    flashIntensity: 1.1,
    pulseStrength: "strong",
    fxFlags: {
      filmBurn: false,
      filmDust: false,
      bwIntro: true,
      glitchBurst: true,
      grid9: false,
      beatFlash: true,
      dreamyIntroSec: 0.25,
      slowZoom: false,
    },
    dropSfxId: "riser",
    dropSfxVolume: 0.72,
    captionStyle: "glow",
  },
  {
    id: "nine_grid_climax",
    name: "Chia 9 Ô Cao Trào",
    category: "energetic",
    tagline: "Mở đầu nét dần, tới cao trào chia lưới 9 ô chuyển sang ảnh mới",
    previewGradient: "linear-gradient(135deg, #271b3b 0%, #5c3a85 50%, #2e2038 100%)",
    previewCssFilter: "contrast(1.05) saturate(1.08)",
    archetype: "multi_glitch_grid",
    colorFilter: "ig_mist_pink",
    colorIntensity: 0.74,
    photo2KeepOriginalColor: true,
    transitionStyle: "soft_blur",
    photo1Motion: "subtle",
    photo2SmoothTilt: true,
    vignetteEnabled: true,
    flashIntensity: 0.85,
    pulseStrength: "medium",
    fxFlags: {
      filmBurn: false,
      filmDust: true,
      bwIntro: false,
      glitchBurst: true,
      grid9: true,
      beatFlash: true,
      dreamyIntroSec: 0.4,
      slowZoom: false,
    },
    dropSfxId: "glitch",
    dropSfxVolume: 0.74,
    captionStyle: "classic",
  },
  {
    id: "cinematic_zoom",
    name: "Phóng Thu Điện Ảnh",
    category: "gentle",
    tagline: "Phóng thu chậm đều, tối 4 góc nhẹ, nổi bật biểu cảm và dòng chữ",
    previewGradient: "linear-gradient(135deg, #251d1e 0%, #644b45 50%, #1c191f 100%)",
    previewCssFilter: "sepia(0.1) contrast(1.04)",
    archetype: "chill_intro",
    colorFilter: "ig_plum_rose_matte",
    colorIntensity: 0.68,
    photo2KeepOriginalColor: false,
    transitionStyle: "soft_blur",
    photo1Motion: "subtle",
    photo2SmoothTilt: false,
    vignetteEnabled: true,
    flashIntensity: 0.25,
    pulseStrength: "light",
    fxFlags: {
      filmBurn: false,
      filmDust: false,
      bwIntro: false,
      glitchBurst: false,
      grid9: false,
      beatFlash: false,
      dreamyIntroSec: 0.45,
      slowZoom: true,
    },
    dropSfxId: "whoosh",
    dropSfxVolume: 0.42,
    captionStyle: "minimal",
  },
  {
    id: "dreamy_mist_intro",
    name: "Mở Màn Mơ Màng",
    category: "gentle",
    tagline: "Mờ sương mở đầu êm ái, tông màu trong trẻo, chuyển cảnh tan sáng",
    previewGradient: "linear-gradient(135deg, #2a2433 0%, #7d5b74 52%, #3a2d3b 100%)",
    previewCssFilter: "brightness(1.04) saturate(0.92)",
    archetype: "chill_intro",
    colorFilter: "ig_mist_pink",
    colorIntensity: 0.75,
    photo2KeepOriginalColor: false,
    transitionStyle: "soft_blur",
    photo1Motion: "subtle",
    photo2SmoothTilt: false,
    vignetteEnabled: true,
    flashIntensity: 0.3,
    pulseStrength: "light",
    fxFlags: {
      filmBurn: true,
      filmDust: true,
      bwIntro: false,
      glitchBurst: false,
      grid9: false,
      beatFlash: false,
      dreamyIntroSec: 0.9,
      slowZoom: true,
    },
    dropSfxId: "flash",
    dropSfxVolume: 0.45,
    captionStyle: "minimal",
  },
  {
    id: "rapid_beat_cuts",
    name: "Cắt Nhịp Liên Thanh",
    category: "energetic",
    tagline: "Đổi ảnh liên tục mỗi 4 nhịp trống, nháy sáng gọn từng cú chuyển",
    previewGradient: "linear-gradient(135deg, #2c1428 0%, #9b305c 50%, #1c182c 100%)",
    previewCssFilter: "contrast(1.08) saturate(1.14)",
    archetype: "radial_rgb_drop",
    colorFilter: "ig_dark_ff",
    colorIntensity: 0.7,
    photo2KeepOriginalColor: true,
    transitionStyle: "double_flash",
    photo1Motion: "medium",
    photo2SmoothTilt: true,
    vignetteEnabled: true,
    flashIntensity: 1.05,
    pulseStrength: "strong",
    fxFlags: {
      filmBurn: false,
      filmDust: false,
      bwIntro: false,
      glitchBurst: false,
      grid9: false,
      beatFlash: true,
      dreamyIntroSec: 0.25,
      slowZoom: false,
    },
    rapidCutBeats: 4,
    dropSfxId: "boom",
    dropSfxVolume: 0.76,
    captionStyle: "glow",
  },
];
