import { formatMinSec } from "../engine/beatChoreographer";

export interface DualTimingDOMState {
  durationSec: number;
  musicStartOffset: number;
  musicDurationSec: number;
  dropTimeInClip: number;
  kickCount: number;
  hasMusic: boolean;
  errorMessage?: string | null;
}

export interface DualTimingElements {
  musicStartSlider?: HTMLInputElement | null;
  musicStartVal?: HTMLElement | null;
  dropSlider?: HTMLInputElement | null;
  dropVal?: HTMLElement | null;
  climaxBadge?: HTMLElement | null;
  beatInfo?: HTMLElement | null;
}

export interface SyncedDualTimingResult {
  musicStartOffset: number;
  dropTimeInClip: number;
  dropMax: number;
  startMax: number;
}

/**
 * Single Source of Truth updater for `Vào nhạc` and `Mốc cao trào` across
 * sliders, labels, header badge, and summary text.
 */
export function syncDualTimingUI(
  state: DualTimingDOMState,
  customEls?: DualTimingElements
): SyncedDualTimingResult {
  const dur = Math.max(1.0, Number.isFinite(state.durationSec) ? state.durationSec : 20.0);
  const dropMax = Number(Math.max(1.0, dur - 0.5).toFixed(1));
  const clampedDrop = Number(
    Math.max(0.5, Math.min(dropMax, Number.isFinite(state.dropTimeInClip) ? state.dropTimeInClip : dur * 0.42)).toFixed(1)
  );
  const startMax = state.hasMusic
    ? Number(Math.max(0, (state.musicDurationSec || 0) - 1.0).toFixed(1))
    : 0;
  const clampedStart = Number(
    Math.max(0, Math.min(startMax, Number.isFinite(state.musicStartOffset) ? state.musicStartOffset : 0)).toFixed(1)
  );

  const doc = typeof document !== "undefined" ? document : null;
  const musicStartSlider =
    customEls?.musicStartSlider !== undefined
      ? customEls.musicStartSlider
      : (doc?.getElementById("dual-music-start") as HTMLInputElement | null);
  const musicStartVal =
    customEls?.musicStartVal !== undefined ? customEls.musicStartVal : doc?.getElementById("dual-music-start-val") ?? null;
  const dropSlider =
    customEls?.dropSlider !== undefined
      ? customEls.dropSlider
      : (doc?.getElementById("dual-drop-time") as HTMLInputElement | null);
  const dropVal = customEls?.dropVal !== undefined ? customEls.dropVal : doc?.getElementById("dual-drop-val") ?? null;
  const climaxBadge =
    customEls?.climaxBadge !== undefined ? customEls.climaxBadge : doc?.getElementById("dual-climax-badge") ?? null;
  const beatInfo = customEls?.beatInfo !== undefined ? customEls.beatInfo : doc?.getElementById("dual-beat-info") ?? null;

  if (musicStartSlider) {
    musicStartSlider.max = startMax.toFixed(1);
    musicStartSlider.value = clampedStart.toFixed(1);
  }
  if (musicStartVal) {
    musicStartVal.textContent = formatMinSec(clampedStart);
  }
  if (dropSlider) {
    dropSlider.max = dropMax.toFixed(1);
    dropSlider.value = clampedDrop.toFixed(1);
  }
  const dropLabel = `${clampedDrop.toFixed(1)}s`;
  if (dropVal) {
    dropVal.textContent = dropLabel;
  }
  if (climaxBadge) {
    climaxBadge.textContent = `Cao trào ${dropLabel}`;
  }
  if (beatInfo) {
    if (state.errorMessage) {
      beatInfo.textContent = `Lỗi đọc nhạc: ${state.errorMessage}`;
      beatInfo.classList.add("error-text");
    } else if (!state.hasMusic) {
      beatInfo.textContent = "Chưa nạp nhạc";
      beatInfo.classList.remove("error-text");
    } else {
      beatInfo.textContent = `${Math.max(0, Math.round(state.kickCount))} nhịp trống · Cao trào ${dropLabel}`;
      beatInfo.classList.remove("error-text");
    }
  }

  return {
    musicStartOffset: clampedStart,
    dropTimeInClip: clampedDrop,
    dropMax,
    startMax,
  };
}
