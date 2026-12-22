import { describe, expect, it } from "vitest";
import {
  computeHlKeepTime,
  resolveEffectiveKeepSegments,
  shouldResyncLiveAudio,
} from "../engine/hlLiveSync";

describe("Highlight Live EDL Audio Sync (mobile hotfix)", () => {
  it("treats empty keepSegments as full [0, videoDuration] with finite virtualKeepTime", () => {
    const eff = resolveEffectiveKeepSegments([], 12.0);
    expect(eff).toEqual([{ start: 0, end: 12.0, label: "clean" }]);

    const kt = computeHlKeepTime([], 4.2, 12.0);
    expect(Number.isFinite(kt.virtualTime)).toBe(true);
    expect(kt.virtualTime).toBeCloseTo(4.2, 5);
    expect(kt.totalKeep).toBeCloseTo(12.0, 5);
    expect(kt.insideKeep).toBe(true);
    expect(kt.nextKeepStart).toBeNull();

    const nanGuard = computeHlKeepTime([], Number.NaN, Number.NaN);
    expect(nanGuard.virtualTime).toBe(0);
    expect(nanGuard.totalKeep).toBe(0);
    expect(nanGuard.insideKeep).toBe(true);
  });

  it("does not spam audio.currentTime seeks when drift <= 0.35s", () => {
    expect(shouldResyncLiveAudio(10.12, 10.30, false)).toBe(false);
    expect(shouldResyncLiveAudio(10.12, 10.46, false)).toBe(false);
    expect(shouldResyncLiveAudio(10.12, 10.60, false)).toBe(true);
    expect(shouldResyncLiveAudio(10.12, 10.15, true)).toBe(true);
    expect(shouldResyncLiveAudio(Number.NaN, 5.0, false)).toBe(true);
    expect(shouldResyncLiveAudio(5.0, Number.NaN, true)).toBe(false);
  });

  it("maps virtual keep time accurately across cut gaps", () => {
    const segs = [
      { start: 0, end: 4, label: "clean" as const },
      { start: 6, end: 12, label: "clean" as const },
    ];
    expect(computeHlKeepTime(segs, 2.5)).toMatchObject({
      virtualTime: 2.5,
      totalKeep: 10,
      insideKeep: true,
      nextKeepStart: null,
    });
    expect(computeHlKeepTime(segs, 4.5)).toMatchObject({
      virtualTime: 4,
      totalKeep: 10,
      insideKeep: false,
      nextKeepStart: 6,
    });
    expect(computeHlKeepTime(segs, 8.0)).toMatchObject({
      virtualTime: 6,
      totalKeep: 10,
      insideKeep: true,
      nextKeepStart: null,
    });
  });
});
