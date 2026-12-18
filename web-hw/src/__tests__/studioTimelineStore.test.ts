import { describe, expect, it } from "vitest";
import { StudioTimelineStore, evaluateProjectAt } from "../engine/studioTimelineStore";
import { generateTemplatesForMusic } from "../engine/templateGenerator";
import type { FullTrackDualAnalysis, MusicTelemetry } from "../engine/types";

describe("StudioTimelineStore & Unified EditProject Evaluation", () => {
  const telemetry: MusicTelemetry = {
    bpm: 125,
    introDuration: 5.0,
    dropTime: 5.0,
    clipDurationSec: 16,
    dropContrastDb: 7.5,
    hasStrongDrop: true,
    hasStutterIntro: false,
    stutterTimes: [],
    kickCoverageRatio: 0.75,
    energyTimeline: [],
    preDropEnergy: 0.28,
    postDropEnergy: 0.82,
  };
  const analysis: FullTrackDualAnalysis = {
    trackDurationSec: 16,
    clipDurationSec: 16,
    musicStartOffset: 0,
    dropTime: 5.0,
    bpm: 125,
    beatTimes: [0, 0.48, 0.96, 5.0, 5.48, 5.96],
    photo1KeyTimes: [0, 0.96, 1.92, 2.88, 3.84, 5.0],
    photo2BeatTimes: [5.0, 5.48, 5.96, 6.44, 6.92],
    motionGridTimes: [0, 0.96, 1.92, 2.88, 3.84, 5.0],
    kickTimes: [5.0, 5.48, 5.96, 6.44, 6.92, 7.4],
    allKickTimes: [],
    allBeatTimes: [],
    dropCandidates: [],
    activeCandidateIndex: 0,
  };

  it("loads template project, splits clip, adds ◆ keyframes with easing, undoes & evaluates cleanly", () => {
    const generated = generateTemplatesForMusic(telemetry, analysis, 2);
    const store = new StudioTimelineStore(generated[0].project);
    expect(store.getProject().mediaClips.length).toBe(2);

    // Split second clip around 7.4s (snapped to kickTime)
    const snapped = store.snapTime(7.37);
    expect(snapped).toBe(7.4);

    const okSplit = store.splitClipAt(7.4, store.getProject().mediaClips[1].id);
    expect(okSplit).toBe(true);
    expect(store.getProject().mediaClips.length).toBe(3);

    // Add two ◆ motion keyframes (Lướt mượt -> Lướt đều) and evaluate interpolation
    const clipId = store.getProject().mediaClips[0].id;
    store.toggleMotionKeyframe(clipId, 0.5, { zoom: 1.05, panX: 0, rotationDeg: 0, easing: "smooth" });
    store.toggleMotionKeyframe(clipId, 2.5, { zoom: 1.25, panX: 0.1, rotationDeg: 4, easing: "linear" });

    const midFrame = evaluateProjectAt(store.getProject(), 1.5);
    expect(midFrame.frameState.scale).toBeGreaterThan(1.05);
    expect(midFrame.frameState.scale).toBeLessThanOrEqual(1.25);

    // Undo restores clip count back down after removing keyframes
    expect(store.undo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(store.getProject().mediaClips.length).toBe(2);
    expect(store.redo()).toBe(true);
    expect(store.getProject().mediaClips.length).toBe(3);
  });

  it("caps undo history cleanly at 50 steps", () => {
    const generated = generateTemplatesForMusic(telemetry, analysis, 2);
    const store = new StudioTimelineStore(generated[0].project);
    const cId = store.getProject().mediaClips[0].id;
    for (let i = 0; i < 65; i++) {
      store.updateClip(cId, { opacity: 0.5 + (i % 40) * 0.01 }, true);
    }
    let undoSteps = 0;
    while (store.undo()) undoSteps++;
    expect(undoSteps).toBe(50);
  });
});
