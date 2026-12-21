import { formatMinSec } from "../engine/beatChoreographer";

export type MusicStartLockMode = "auto" | "manual";

export interface MusicStartLockState {
  mode: MusicStartLockMode;
  startSec: number;
}

/** Clamp music start offset safely within `[0, max(0, trackDurationSec - 1.0)]`. */
export function clampMusicStartSec(sec: number, trackDurationSec: number): number {
  const safe = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  if (trackDurationSec > 1.0) {
    return Number(Math.min(Math.max(0, trackDurationSec - 1.0), safe).toFixed(2));
  }
  return Number(safe.toFixed(2));
}

/** Lock user's manually chosen music start offset — immune to all auto-detect / template switches. */
export function lockManualMusicStart(sec: number, trackDurationSec: number): MusicStartLockState {
  return {
    mode: "manual",
    startSec: clampMusicStartSec(sec, trackDurationSec),
  };
}

/** Explicitly unlock back to automatic detection (only on new music load or user clicking "Tự động lại"). */
export function resetMusicStartToAuto(autoSec: number, trackDurationSec: number): MusicStartLockState {
  return {
    mode: "auto",
    startSec: clampMusicStartSec(autoSec, trackDurationSec),
  };
}

/**
 * Supreme lock resolver: when `current.mode === "manual"`, NEVER allow `autoCandidateSec`
 * to overwrite the user's chosen `current.startSec`.
 */
export function resolveLockedMusicStart(
  current: MusicStartLockState,
  autoCandidateSec: number,
  trackDurationSec: number
): MusicStartLockState {
  if (current.mode === "manual") {
    return {
      mode: "manual",
      startSec: clampMusicStartSec(current.startSec, trackDurationSec),
    };
  }
  return {
    mode: "auto",
    startSec: clampMusicStartSec(autoCandidateSec, trackDurationSec),
  };
}

export function formatManualLockLabel(startSec: number): string {
  return `Thủ công (${formatMinSec(Math.max(0, startSec))})`;
}
