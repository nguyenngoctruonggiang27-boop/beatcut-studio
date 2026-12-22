import type { TimeInterval } from "./types";

export interface HlKeepTimeResult {
  virtualTime: number;
  totalKeep: number;
  insideKeep: boolean;
  nextKeepStart: number | null;
}

/**
 * Returns `keepSegs` when non-empty; otherwise treats the whole `[0, videoDurationSec]`
 * video timeline as a single continuous keep segment so Live EDL playback & music still work
 * before banner scanning completes.
 */
export function resolveEffectiveKeepSegments(
  keepSegs: TimeInterval[],
  videoDurationSec: number
): TimeInterval[] {
  if (keepSegs.length > 0) {
    return keepSegs;
  }
  if (Number.isFinite(videoDurationSec) && videoDurationSec > 0) {
    return [{ start: 0, end: videoDurationSec, label: "clean" }];
  }
  return [];
}

/**
 * Maps a raw video timestamp onto the concatenated virtual keep-timeline.
 * Never returns `NaN` even when `keepSegs` is empty or timestamps are non-finite.
 */
export function computeHlKeepTime(
  keepSegs: TimeInterval[],
  rawSec: number,
  fallbackDurationSec = 0
): HlKeepTimeResult {
  const safeRaw = Number.isFinite(rawSec) ? Math.max(0, rawSec) : 0;
  const safeFallback = Number.isFinite(fallbackDurationSec) ? Math.max(0, fallbackDurationSec) : 0;

  if (!keepSegs.length) {
    return {
      virtualTime: safeRaw,
      totalKeep: safeFallback,
      insideKeep: true,
      nextKeepStart: null,
    };
  }

  let totalKeep = 0;
  for (const s of keepSegs) {
    const start = Number.isFinite(s.start) ? s.start : 0;
    const end = Number.isFinite(s.end) ? s.end : start;
    totalKeep += Math.max(0, end - start);
  }

  let acc = 0;
  for (const s of keepSegs) {
    const start = Number.isFinite(s.start) ? s.start : 0;
    const end = Number.isFinite(s.end) ? Math.max(start, s.end) : start;
    const segDur = Math.max(0, end - start);

    if (safeRaw < start - 0.02) {
      return {
        virtualTime: acc,
        totalKeep,
        insideKeep: false,
        nextKeepStart: start,
      };
    }
    if (safeRaw <= end - 0.015) {
      return {
        virtualTime: acc + Math.max(0, Math.min(segDur, safeRaw - start)),
        totalKeep,
        insideKeep: true,
        nextKeepStart: null,
      };
    }
    acc += segDur;
  }

  return {
    virtualTime: totalKeep,
    totalKeep,
    insideKeep: false,
    nextKeepStart: null,
  };
}

/**
 * Guards live `<audio>.currentTime` updates so `requestAnimationFrame` never spams seeks
 * during normal playback (which silences/freezes audio on iOS Safari).
 */
export function shouldResyncLiveAudio(
  audioCurrentTime: number,
  expectedTime: number,
  forceSeek: boolean,
  driftThresholdSec = 0.35
): boolean {
  if (!Number.isFinite(expectedTime)) {
    return false;
  }
  if (forceSeek === true) {
    return true;
  }
  if (!Number.isFinite(audioCurrentTime)) {
    return true;
  }
  const threshold = Number.isFinite(driftThresholdSec) && driftThresholdSec >= 0 ? driftThresholdSec : 0.35;
  return Math.abs(audioCurrentTime - expectedTime) > threshold;
}
