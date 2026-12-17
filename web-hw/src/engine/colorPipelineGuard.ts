export const PREVIEW_PROXY_WIDTH = 540;
export const PREVIEW_PROXY_HEIGHT = 960;
export const PREVIEW_MAX_DPR = 1.0;
export const EXPORT_FULL_WIDTH = 1080;
export const EXPORT_FULL_HEIGHT = 1920;

export interface VibeCatalogItem {
  id: "chill_intro" | "bw_drop_reveal" | "stutter_bass" | "radial_rgb_drop" | "multi_glitch_grid";
  label: string;
  icon: string;
}

export const VIBE_CATALOG: readonly VibeCatalogItem[] = [
  { id: "chill_intro", label: "Chill Cháy Phim", icon: "🌅" },
  { id: "bw_drop_reveal", label: "Lột Màu B&W", icon: "🎞️" },
  { id: "stutter_bass", label: "Stutter Bass", icon: "⚡" },
  { id: "radial_rgb_drop", label: "Nháy Đúp RGB", icon: "💥" },
  { id: "multi_glitch_grid", label: "Glitch 9 Ô", icon: "🎛️" },
];

export interface LiveFilterInput {
  isBakedPreview: boolean;
  bypassColor: boolean;
  preset: string;
  intensity01: number;
  isDualCanvasLive?: boolean;
}

export interface LiveFilterDecision {
  applyLiveFilter: boolean;
  isBakedPreview: boolean;
  effectiveIntensity: number;
  cssFilterAllowed: boolean;
  shaderFilterAllowed: boolean;
}

/**
 * Single-Pass Grading Invariant coordinator for both Highlight Video and Dual-Photo modes:
 * - Baked MP4 preview (`isBakedPreview === true`) MUST disable all live CSS & GPU filters (100% bypass).
 * - Live Tab 2 WebGL2 canvas (`isDualCanvasLive === true`) applies the shader pass only once and forbids
 *   stacking CSS filters or DOM gradient overlays on top.
 * - Hold-to-Compare (`bypassColor === true`) cleanly disables both CSS and shader filters.
 */
export function resolveLiveFilterState(input: LiveFilterInput): LiveFilterDecision {
  const rawIntensity = Number.isFinite(input.intensity01)
    ? Math.max(0, Math.min(1, input.intensity01))
    : 0;
  const hasPreset = Boolean(input.preset && input.preset !== "none" && rawIntensity > 0.01);

  if (input.isBakedPreview || input.bypassColor || !hasPreset) {
    return {
      applyLiveFilter: false,
      isBakedPreview: Boolean(input.isBakedPreview),
      effectiveIntensity: 0,
      cssFilterAllowed: false,
      shaderFilterAllowed: false,
    };
  }

  return {
    applyLiveFilter: true,
    isBakedPreview: false,
    effectiveIntensity: rawIntensity,
    cssFilterAllowed: !input.isDualCanvasLive,
    shaderFilterAllowed: true,
  };
}
