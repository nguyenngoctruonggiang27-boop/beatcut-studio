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
