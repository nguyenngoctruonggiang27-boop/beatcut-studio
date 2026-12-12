import { describe, expect, it } from "vitest";
import { parseCubeLut } from "../gpu/cubeParser";
import { COLOR_PRESETS } from "../gpu/colorShader";
import { buildGopDecodeRanges, resolveTargetFps } from "../engine/demuxer";
import {
  classifyBadFrameRGBA,
  invertBadToKeepSegments,
  mergeBadHits,
  validateKeepSegments,
} from "../engine/bannerDetector";
import { buildAacAudioSpecificConfig, stripAdtsHeaderIfPresent } from "../engine/aacUtils";
import {
  computeGameAudioTrimWindow,
  estimateAVOffsetFromSignals,
  mixStereoAudioPCM,
  sanitizeSample,
  scanMusicPCM,
} from "../engine/audioEngine";

describe("BeatCut Hardware Edition Core Engine", () => {
  it("puts IG Hồng Mận Mờ (Chuẩn mẫu) first with default 85%", () => {
    expect(COLOR_PRESETS[0].id).toBe("ig_plum_rose_matte");
    expect(COLOR_PRESETS[0].defaultIntensity).toBe(85);
  });

  it("parses valid .cube 3D LUT and rejects corrupted LUTs", () => {
    const sampleCube = [
      'TITLE "Test Plum"',
      "LUT_3D_SIZE 2",
      "DOMAIN_MIN 0.0 0.0 0.0",
      "DOMAIN_MAX 1.0 1.0 1.0",
      "0.135 0.072 0.122",
      "1.0 0.0 0.0",
      "0.0 1.0 0.0",
      "1.0 1.0 0.0",
      "0.0 0.0 1.0",
      "1.0 0.0 1.0",
      "0.0 1.0 1.0",
      "0.96 0.935 0.942",
    ].join("\n");

    const parsed = parseCubeLut(sampleCube);
    expect(parsed.title).toBe("Test Plum");
    expect(parsed.size).toBe(2);
    expect(parsed.data.length).toBe(2 * 2 * 2 * 4);
    expect(parsed.data[0]).toBe(Math.round(0.135 * 255));
    expect(parsed.data[1]).toBe(Math.round(0.072 * 255));
    expect(parsed.data[2]).toBe(Math.round(0.122 * 255));

    expect(() => parseCubeLut("LUT_3D_SIZE 4\n0 0 0")).toThrow();
  });

  it("detects yellow DIỆT LIÊN HOÀN banner, black screen, and builds monotonic keep_segments", () => {
    const w = 80;
    const h = 45;
    const black = new Uint8ClampedArray(w * h * 4).fill(0);
    for (let i = 3; i < black.length; i += 4) black[i] = 255;
    expect(classifyBadFrameRGBA(black, w, h)).toBe("black_screen");

    // Bright gold/yellow banner frame (RGB ~ 255, 210, 20)
    const gold = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      gold[i * 4] = 255;
      gold[i * 4 + 1] = 210;
      gold[i * 4 + 2] = 20;
      gold[i * 4 + 3] = 255;
    }
    expect(classifyBadFrameRGBA(gold, w, h)).toBe("yellow_banner");

    const bad = mergeBadHits(
      [
        { start: 2.5, end: 3.1, label: "yellow_banner" },
        { start: 3.2, end: 3.5, label: "yellow_banner" },
      ],
      0.35,
      0.15
    );
    expect(bad.length).toBe(1);

    const keep = invertBadToKeepSegments(bad, 8.0, 0.25);
    expect(keep.length).toBe(2);
    expect(keep[0].end).toBeLessThanOrEqual(2.5);
    expect(keep[1].start).toBeGreaterThanOrEqual(3.5);
    expect(() => validateKeepSegments(keep, 8.0)).not.toThrow();

    expect(() =>
      validateKeepSegments(
        [
          { start: 0, end: 3, label: "clean" },
          { start: 2.5, end: 5, label: "clean" },
        ],
        8.0
      )
    ).toThrow();
  });

  it("computes exact negative and positive game audio offset windows", () => {
    // Delayed audio (-400ms): must shift sourceStartSec FORWARD by +0.4s
    const neg = computeGameAudioTrimWindow(2.0, 3.0, -400, 10.0);
    expect(neg.sourceStartSec).toBeCloseTo(2.4, 4);
    expect(neg.targetDelaySec).toBe(0);
    expect(neg.copyDurationSec).toBeCloseTo(3.0, 4);

    // Early audio (+300ms) at segStart=0: insert 0.3s lead silence
    const pos0 = computeGameAudioTrimWindow(0.0, 2.0, 300, 10.0);
    expect(pos0.sourceStartSec).toBe(0);
    expect(pos0.targetDelaySec).toBeCloseTo(0.3, 4);
    expect(pos0.copyDurationSec).toBeCloseTo(1.7, 4);

    // Early audio (+300ms) at segStart=2.0: shift sourceStartSec backward to 1.7s
    const pos2 = computeGameAudioTrimWindow(2.0, 2.0, 300, 10.0);
    expect(pos2.sourceStartSec).toBeCloseTo(1.7, 4);
    expect(pos2.targetDelaySec).toBe(0);
  });

  it("detects leading silence, hype drop, and 350ms A/V sync offset accurately", () => {
    const sr = 16000;
    const dur = 16;
    const pcm = new Float32Array(sr * dur);
    for (let i = Math.floor(3.0 * sr); i < Math.floor(10.0 * sr); i++) {
      pcm[i] = 0.08 * Math.sin((2 * Math.PI * 300 * i) / sr);
    }
    for (let i = Math.floor(10.0 * sr); i < pcm.length; i++) {
      pcm[i] = 0.75 * Math.sin((2 * Math.PI * 80 * i) / sr);
    }
    const scan = scanMusicPCM(pcm, sr, 4.0);
    expect(scan.silenceEndSec).toBeGreaterThanOrEqual(2.7);
    expect(scan.silenceEndSec).toBeLessThanOrEqual(3.3);
    expect(scan.waveformPeaks.length).toBe(600);

    // Cross-correlation: audio spikes lag visual spikes by +350ms (35 bins at 100Hz)
    const vSig = new Float32Array(800);
    const aSig = new Float32Array(800);
    for (const idx of [120, 280, 450, 620]) {
      vSig[idx] = 1.0;
      aSig[idx + 35] = 1.0;
    }
    const est = estimateAVOffsetFromSignals(aSig, vSig, 600, 10);
    expect(est.reliable).toBe(true);
    expect(Math.abs(est.recommendedOffsetMs - -350)).toBeLessThanOrEqual(20);
  });

  it("preserves adaptive FPS and builds minimal GOP ranges", () => {
    expect(resolveTargetFps(30)).toBe(30);
    expect(resolveTargetFps(35)).toBe(30);
    expect(resolveTargetFps(50)).toBe(60);
    expect(resolveTargetFps(60)).toBe(60);

    const dummy = new Uint8Array(1);
    const samples = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({
      data: dummy,
      timestampUs: i * 500_000,
      durationUs: 500_000,
      isKeyframe: i === 0 || i === 4,
    }));
    const ranges = buildGopDecodeRanges(samples, [{ start: 2.4, end: 3.1, label: "clean" }]);
    // Timestamp 2.5s..3.0s -> indices 5..6 -> nearest keyframe is index 4
    expect(ranges).toEqual([{ startIdx: 4, endIdx: 6 }]);
  });

  it("keeps full 20s highlight duration and preserves game audio when 6s music is NOT looped", () => {
    const sr = 48000;
    const gameLen = 20 * sr;
    const gameL = new Float32Array(gameLen);
    for (let i = 0; i < gameLen; i++) {
      gameL[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sr);
    }
    // Inject a NaN sample to prove sanitizer prevents NaN propagation
    gameL[1234] = Number.NaN;

    const musicLen = 6 * sr;
    const musicL = new Float32Array(musicLen);
    for (let i = 0; i < musicLen; i++) {
      musicL[i] = 0.5 * Math.sin((2 * Math.PI * 90 * i) / sr);
    }

    const mixed = mixStereoAudioPCM({
      keepSegments: [{ start: 0, end: 20, label: "clean" }],
      gamePCM: { left: gameL, right: gameL, sampleRate: sr },
      musicPCM: { left: musicL, right: musicL, sampleRate: sr },
      musicStartSec: 4.5, // scanner chose late point on short 6s clip -> pulls back safely to 0
      gameVolume: 0.8,
      musicVolume: 0.9,
      gameAudioOffsetMs: 0,
      loopShortMusic: false,
      targetSampleRate: sr,
    });

    expect(mixed).not.toBeNull();
    expect(mixed!.left.length).toBe(20 * sr);
    expect(mixed!.durationSec).toBeCloseTo(20.0, 2);

    let nonFinite = 0;
    for (let i = 0; i < mixed!.left.length; i++) {
      if (!Number.isFinite(mixed!.left[i]) || !Number.isFinite(mixed!.right[i])) {
        nonFinite++;
      }
    }
    expect(nonFinite).toBe(0);

    const rms = (arr: Float32Array, s0: number, s1: number) => {
      let sq = 0;
      for (let i = s0 * sr; i < s1 * sr; i++) sq += arr[i] * arr[i];
      return Math.sqrt(sq / ((s1 - s0) * sr));
    };

    const headRms = rms(mixed!.left, 0, 5); // game + music
    const tailRms = rms(mixed!.left, 10, 19); // game continues after 6s music ends
    expect(headRms).toBeGreaterThan(tailRms);
    expect(tailRms).toBeGreaterThan(0.1);
  });

  it("smoothly loops 6s music across entire 20s highlight when loopShortMusic is enabled", () => {
    const sr = 48000;
    const musicLen = 6 * sr;
    const musicL = new Float32Array(musicLen);
    for (let i = 0; i < musicLen; i++) {
      musicL[i] = 0.45 * Math.sin((2 * Math.PI * 110 * i) / sr);
    }

    const mixed = mixStereoAudioPCM({
      keepSegments: [{ start: 0, end: 20, label: "clean" }],
      gamePCM: null,
      musicPCM: { left: musicL, right: musicL, sampleRate: sr },
      musicStartSec: 2.0,
      gameVolume: 0.35,
      musicVolume: 1.0,
      gameAudioOffsetMs: 0,
      loopShortMusic: true,
      targetSampleRate: sr,
    });

    expect(mixed).not.toBeNull();
    expect(mixed!.left.length).toBe(20 * sr);
    let nonFinite = 0;
    for (let sec = 0; sec < 19; sec += 2) {
      let sq = 0;
      const start = sec * sr;
      const end = (sec + 2) * sr;
      for (let i = start; i < end; i++) {
        if (!Number.isFinite(mixed!.left[i]) || !Number.isFinite(mixed!.right[i])) nonFinite++;
        sq += mixed!.left[i] * mixed!.left[i];
      }
      const winRms = Math.sqrt(sq / (end - start));
      expect(winRms).toBeGreaterThan(0.1);
    }
    expect(nonFinite).toBe(0);
    expect(sanitizeSample(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("synthesizes 2-byte AAC-LC AudioSpecificConfig and strips ADTS headers cleanly", () => {
    expect(Array.from(buildAacAudioSpecificConfig(48000, 2))).toEqual([0x11, 0x90]);
    expect(Array.from(buildAacAudioSpecificConfig(44100, 2))).toEqual([0x12, 0x10]);

    const rawAac = new Uint8Array([0x21, 0x10, 0x05, 0x80]);
    expect(Array.from(stripAdtsHeaderIfPresent(rawAac))).toEqual([0x21, 0x10, 0x05, 0x80]);

    // 7-byte ADTS header (protection_absent=1 -> 0xFF 0xF1 ...)
    const withAdts7 = new Uint8Array([0xff, 0xf1, 0x4c, 0x80, 0x02, 0x00, 0xfc, 0x21, 0x10, 0x05]);
    expect(Array.from(stripAdtsHeaderIfPresent(withAdts7))).toEqual([0x21, 0x10, 0x05]);

    // 9-byte ADTS header with CRC (protection_absent=0 -> 0xFF 0xF0 ...)
    const withAdts9 = new Uint8Array([0xff, 0xf0, 0x4c, 0x80, 0x02, 0x00, 0xfc, 0xaa, 0xbb, 0x21, 0x99]);
    expect(Array.from(stripAdtsHeaderIfPresent(withAdts9))).toEqual([0x21, 0x99]);
  });
});
