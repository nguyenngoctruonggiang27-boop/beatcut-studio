import { describe, expect, it } from "vitest";
import {
  formatManualLockLabel,
  lockManualMusicStart,
  resetMusicStartToAuto,
  resolveLockedMusicStart,
} from "../ui/musicStartLock";
import { generateTemplatesForMusic } from "../engine/templateGenerator";
import { StudioTimelineStore } from "../engine/studioTimelineStore";
import { mixStereoAudioPCM } from "../engine/audioEngine";
import type { FullTrackDualAnalysis, MusicTelemetry } from "../engine/types";

describe("Manual Music Trim Lock", () => {
  it("keeps manual 24.5s lock immutable across template switches, timeline rebuilds, and auto candidates", () => {
    const trackDur = 120.0;
    const locked = lockManualMusicStart(24.5, trackDur);
    expect(locked.mode).toBe("manual");
    expect(locked.startSec).toBe(24.5);
    expect(formatManualLockLabel(locked.startSec)).toBe("Thủ công (0:24.5)");

    // Conflicting auto-detect candidate (5.2s) MUST NOT overwrite manual lock
    const afterAuto = resolveLockedMusicStart(locked, 5.2, trackDur);
    expect(afterAuto.mode).toBe("manual");
    expect(afterAuto.startSec).toBe(24.5);

    const analysis: FullTrackDualAnalysis = {
      trackDurationSec: trackDur,
      clipDurationSec: 20.0,
      musicStartOffset: afterAuto.startSec,
      dropTime: 6.0,
      bpm: 126,
      beatTimes: [1, 1.5, 2, 2.5, 6.0],
      photo1KeyTimes: [0, 1, 2, 3, 4, 5, 6],
      photo2BeatTimes: [6, 6.5, 7, 7.5],
      motionGridTimes: [0, 1, 2, 3, 4, 5, 6],
      kickTimes: [6, 6.5, 7, 7.5, 8],
      allKickTimes: [],
      allBeatTimes: [],
      dropCandidates: [
        { globalDropTime: 11.2, musicStartOffset: 5.2, dropTime: 6.0, leadInSec: 6.0, score: 1, label: "Drop #1" },
      ],
      activeCandidateIndex: 0,
    };
    const tel: MusicTelemetry = {
      bpm: 126,
      introDuration: 6.0,
      dropTime: 6.0,
      clipDurationSec: 20.0,
      dropContrastDb: 8.0,
      hasStrongDrop: true,
      hasStutterIntro: false,
      stutterTimes: [],
      kickCoverageRatio: 0.85,
      energyTimeline: [],
      preDropEnergy: 0.25,
      postDropEnergy: 0.85,
    };

    const generated = generateTemplatesForMusic(tel, analysis, 2, [], {
      name: "test.wav",
      waveformPeaks: [],
      volume: 1,
      loopShortMusic: true,
    });
    expect(generated.length).toBeGreaterThanOrEqual(3);

    const store = new StudioTimelineStore(generated[0].project);
    for (let i = 0; i < 3; i++) {
      store.setProject(generated[i].project, false);
      expect(store.getProject().audioTrack.musicStartOffset).toBe(24.5);
    }

    // Only explicit "Tự động lại" unlocks back to auto candidate
    const unlocked = resetMusicStartToAuto(5.2, trackDur);
    expect(unlocked.mode).toBe("auto");
    expect(unlocked.startSec).toBe(5.2);
  });

  it("ignores AI / drop-candidate updates while locked manual, and unlocks cleanly on explicit mode/drop switch", () => {
    const trackDur = 90.0;
    const manualState = lockManualMusicStart(31.2, trackDur);
    const afterAiSuggestion = resolveLockedMusicStart(manualState, 12.4, trackDur);
    expect(afterAiSuggestion.mode).toBe("manual");
    expect(afterAiSuggestion.startSec).toBe(31.2);

    const afterTemplateSwitch = resolveLockedMusicStart(afterAiSuggestion, 4.0, trackDur);
    expect(afterTemplateSwitch.mode).toBe("manual");
    expect(afterTemplateSwitch.startSec).toBe(31.2);

    const afterNextDrop = resetMusicStartToAuto(42.0, trackDur);
    expect(afterNextDrop.mode).toBe("auto");
    expect(afterNextDrop.startSec).toBe(42.0);
  });

  it("slices exact 1200 Hz segment at 18.0s when mixing PCM with respectExactMusicStart=true", () => {
    const sr = 16000;
    const totalLen = sr * 30;
    const left = new Float32Array(totalLen);
    const right = new Float32Array(totalLen);
    for (let i = 0; i < sr * 15; i++) {
      const s = 0.8 * Math.sin((2 * Math.PI * 300 * i) / sr);
      left[i] = s;
      right[i] = s;
    }
    for (let i = sr * 15; i < totalLen; i++) {
      const s = 0.6 * Math.sin((2 * Math.PI * 1200 * i) / sr);
      left[i] = s;
      right[i] = s;
    }

    const mixed = mixStereoAudioPCM({
      keepSegments: [{ start: 0, end: 4.0, label: "clean" }],
      gamePCM: null,
      musicPCM: { left, right, sampleRate: sr },
      musicStartSec: 18.0,
      respectExactMusicStart: true,
      gameVolume: 0,
      musicVolume: 1.0,
      gameAudioOffsetMs: 0,
      loopShortMusic: true,
      targetSampleRate: sr,
      fadeInSec: 0,
      fadeOutSec: 0,
    });
    expect(mixed).not.toBeNull();
    // Estimate frequency by zero-crossing rate over steady 1.0s slice [0.5s..1.5s]
    const s0 = Math.floor(0.5 * sr);
    const s1 = Math.floor(1.5 * sr);
    let zc = 0;
    for (let i = s0 + 1; i < s1; i++) {
      if ((mixed!.left[i - 1] <= 0 && mixed!.left[i] > 0) || (mixed!.left[i - 1] >= 0 && mixed!.left[i] < 0)) {
        zc++;
      }
    }
    const estHz = zc / 2.0;
    expect(Math.abs(estHz - 1200)).toBeLessThan(30);
  });
});
