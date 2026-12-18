import { describe, expect, it } from "vitest";
import { mixSfxCuesIntoStereoPcm, synthesizeSfxPcm } from "../engine/sfxSynth";
import { generateTemplatesForMusic } from "../engine/templateGenerator";
import {
  deleteUserTemplate,
  extractUserTemplateFromProject,
  loadUserTemplates,
  saveUserTemplate,
} from "../engine/userTemplates";
import type { FullTrackDualAnalysis, MusicTelemetry } from "../engine/types";

function makeAnalysis(overrides: Partial<FullTrackDualAnalysis> = {}): FullTrackDualAnalysis {
  return {
    trackDurationSec: 20,
    clipDurationSec: 20,
    musicStartOffset: 0,
    dropTime: 6.0,
    bpm: 128,
    beatTimes: [0, 0.47, 0.94, 1.41, 1.88, 6.0, 6.47, 6.94],
    photo1KeyTimes: [0, 0.94, 1.88, 2.82, 3.76, 4.7, 6.0],
    photo2BeatTimes: [6.0, 6.47, 6.94, 7.41, 7.88],
    motionGridTimes: [0, 0.94, 1.88, 2.82, 3.76, 4.7, 6.0],
    kickTimes: [6.0, 6.47, 6.94, 7.41, 7.88, 8.35],
    allKickTimes: [],
    allBeatTimes: [],
    dropCandidates: [
      {
        globalDropTime: 6.0,
        musicStartOffset: 0,
        dropTime: 6.0,
        leadInSec: 6.0,
        score: 1.0,
        label: "Cao trào #1",
      },
    ],
    activeCandidateIndex: 0,
    ...overrides,
  };
}

describe("Dynamic Template Engine & Custom User Templates", () => {
  it("ranks 'Cháy Phim Nhẹ Nhàng' #1 (Hợp nhất) for soft/low-kick tracks", () => {
    const softTel: MusicTelemetry = {
      bpm: 96,
      introDuration: 5.5,
      dropTime: 5.5,
      clipDurationSec: 20,
      dropContrastDb: 2.2,
      hasStrongDrop: false,
      hasStutterIntro: false,
      stutterTimes: [],
      kickCoverageRatio: 0.2,
      energyTimeline: [],
      preDropEnergy: 0.22,
      postDropEnergy: 0.34,
    };
    const templates = generateTemplatesForMusic(softTel, makeAnalysis({ dropTime: 5.5, bpm: 96 }), 2);
    expect(templates.length).toBeGreaterThanOrEqual(8);
    expect(templates[0].isBestMatch).toBe(true);
    expect(templates[0].badge).toBe("Hợp nhất");
    expect(templates[0].blueprint.name).toBe("Cháy Phim Nhẹ Nhàng");
  });

  it("ranks 'Lột Màu Đen Trắng' or 'Nháy Đúp Bass Căng' #1 for clear intro + strong drop tracks", () => {
    const dropTel: MusicTelemetry = {
      bpm: 130,
      introDuration: 5.8,
      dropTime: 5.8,
      clipDurationSec: 20,
      dropContrastDb: 9.2,
      hasStrongDrop: true,
      hasStutterIntro: false,
      stutterTimes: [],
      kickCoverageRatio: 0.82,
      energyTimeline: [],
      preDropEnergy: 0.25,
      postDropEnergy: 0.88,
    };
    const templates = generateTemplatesForMusic(dropTel, makeAnalysis({ dropTime: 5.8, bpm: 130 }), 2);
    expect(templates[0].isBestMatch).toBe(true);
    expect(["Lột Màu Đen Trắng", "Nháy Đúp Bass Căng"]).toContain(templates[0].blueprint.name);
  });

  it("saves user template from edited project and dynamically adapts to a completely different song", () => {
    const dropTelA: MusicTelemetry = {
      bpm: 128,
      introDuration: 6.0,
      dropTime: 6.0,
      clipDurationSec: 20,
      dropContrastDb: 8.0,
      hasStrongDrop: true,
      hasStutterIntro: false,
      stutterTimes: [],
      kickCoverageRatio: 0.78,
      energyTimeline: [],
      preDropEnergy: 0.28,
      postDropEnergy: 0.82,
    };
    const listA = generateTemplatesForMusic(dropTelA, makeAnalysis(), 2);
    const editedProject = listA[0].project;
    editedProject.effectBlocks.push({
      id: "fx_custom_burn",
      type: "film_burn",
      label: "Cháy phim cam",
      startSec: 0,
      endSec: 4,
      strength: 0.9,
      beatFlashAmount: 1.0,
    });

    const userBp = extractUserTemplateFromProject(editedProject, "Mẫu Test Tự Động");
    saveUserTemplate(userBp);
    expect(loadUserTemplates().some((x) => x.id === userBp.id)).toBe(true);

    // Apply saved template to a brand-new 14s track with drop at 3.8s
    const newSongTel: MusicTelemetry = {
      bpm: 140,
      introDuration: 3.8,
      dropTime: 3.8,
      clipDurationSec: 14,
      dropContrastDb: 7.4,
      hasStrongDrop: true,
      hasStutterIntro: false,
      stutterTimes: [],
      kickCoverageRatio: 0.8,
      energyTimeline: [],
      preDropEnergy: 0.3,
      postDropEnergy: 0.85,
    };
    const newAnalysis = makeAnalysis({
      trackDurationSec: 14,
      clipDurationSec: 14,
      dropTime: 3.8,
      bpm: 140,
      kickTimes: [3.8, 4.23, 4.66, 5.09],
    });
    const listB = generateTemplatesForMusic(newSongTel, newAnalysis, 2, loadUserTemplates());
    const adaptedUser = listB.find((item) => item.blueprint.id === userBp.id);
    expect(adaptedUser).toBeDefined();
    expect(adaptedUser!.project.durationSec).toBe(14);
    expect(adaptedUser!.project.audioTrack.dropTime).toBeCloseTo(3.8, 2);
    expect(adaptedUser!.project.mediaClips[0].endSec).toBeCloseTo(3.8, 2);
    expect(adaptedUser!.project.mediaClips[1].startSec).toBeCloseTo(3.8, 2);

    deleteUserTemplate(userBp.id);
  });

  it("synthesizes finite stereo SFX PCM and mixes into main stereo buffer cleanly", () => {
    const boom = synthesizeSfxPcm("boom", 48000);
    expect(boom.left.length).toBeGreaterThan(1000);
    let maxAbs = 0;
    for (let i = 0; i < boom.left.length; i++) {
      expect(Number.isFinite(boom.left[i])).toBe(true);
      maxAbs = Math.max(maxAbs, Math.abs(boom.left[i]));
    }
    expect(maxAbs).toBeGreaterThan(0.1);

    const base = {
      left: new Float32Array(48000 * 3),
      right: new Float32Array(48000 * 3),
      sampleRate: 48000,
    };
    mixSfxCuesIntoStereoPcm(base, [{ sfxId: "boom", startSec: 1.0, volume: 0.8 }]);
    expect(Math.abs(base.left[48000 + 200])).toBeGreaterThan(0.05);
  });
});
