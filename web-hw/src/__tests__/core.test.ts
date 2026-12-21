import { describe, expect, it } from "vitest";
import { parseCubeLut } from "../gpu/cubeParser";
import { COLOR_PRESETS } from "../gpu/colorShader";
import { buildGopDecodeRanges, resolveTargetFps } from "../engine/demuxer";
import {
  EXPORT_FULL_HEIGHT,
  EXPORT_FULL_WIDTH,
  PREVIEW_MAX_DPR,
  PREVIEW_PROXY_HEIGHT,
  PREVIEW_PROXY_WIDTH,
  VIBE_CATALOG,
  resolveLiveFilterState,
} from "../engine/colorPipelineGuard";
import { loadAndPrepareVideoTrack } from "../engine/videoDecoderFallback";
import type { DemuxedVideoTrack } from "../engine/types";
import {
  classifyBadFrameRGBA,
  invertBadToKeepSegments,
  mergeBadHits,
  validateKeepSegments,
} from "../engine/bannerDetector";
import { buildAacAudioSpecificConfig, stripAdtsHeaderIfPresent } from "../engine/aacUtils";
import { encodeMonoWavBase64 } from "../engine/aiMusicDirector";
import { analyzeMusicTelemetry } from "../engine/musicTelemetry";
import { buildArchetypeRecipe, chooseAutoEditRecipe } from "../engine/autoDirector";
import { buildCaptionCues } from "../engine/captionEngine";
import { directEditRecipe, sanitizeRecipe } from "../engine/deepseekDirector";
import {
  analyzeBeatsAndDrop,
  analyzeFullTrackForDualPhoto,
  buildQuantizedKickGrid,
  buildTimelineSegments,
  computeCutTimestamps,
  detectPureKickTimes,
  formatMinSec,
  nudgeSegmentEdge,
  pickMusicKeyframes,
  resolveSmartDualDuration,
  sliceDualWindow,
  splitKeepAndBad,
  toggleSegmentKeep,
} from "../engine/beatChoreographer";
import {
  buildDualPhotoTimeline,
  evaluateDoubleFlashTransition,
  evaluateDualPhotoFrame,
} from "../engine/keyframeTimeline";
import { DEFAULT_USER_SETTINGS, loadUserSettings, saveUserSettings } from "../engine/storage";
import {
  computeGameAudioTrimWindow,
  computeStereoRmsAndPeakDb,
  estimateAVOffsetFromSignals,
  mixStereoAudioPCM,
  sanitizeSample,
  scanMusicPCM,
  stitchAudioChunksToStereo48kPCM,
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

  it("analyzes beats + drop in 25%-70% window and drives Blur-Pulse & Drop choreography", () => {
    const sr = 16000;
    const dur = 12;
    const pcm = new Float32Array(sr * dur);
    // Steady quiet kicks at 1s, 2s, 3s, 4s
    for (const sec of [1.0, 2.0, 3.0, 4.0]) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.15 * sr); k++) {
        pcm[i0 + k] = 0.22 * Math.sin((2 * Math.PI * 85 * k) / sr) * Math.exp(-k / 1200);
      }
    }
    // Huge bass drop starting at 6.0s (50% of 12s -> well within 25%..70%)
    for (let sec = 6.0; sec < 11.5; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.25 * sr) && i0 + k < pcm.length; k++) {
        pcm[i0 + k] = 0.92 * Math.sin((2 * Math.PI * 70 * k) / sr) * Math.exp(-k / 2400);
      }
    }

    const res = analyzeBeatsAndDrop(pcm, sr, 12);
    expect(res.durationSec).toBe(12);
    expect(res.beatTimes.length).toBeGreaterThanOrEqual(4);
    expect(res.dropTime).toBeGreaterThanOrEqual(12 * 0.25);
    expect(res.dropTime).toBeLessThanOrEqual(12 * 0.70 + 0.15);

    // Tight keyframe picker: NO 1.5x-2x grouping in Photo 1 + anti-half-tempo check
    const grid128 = pickMusicKeyframes(res.beatTimes, 6.0, 12);
    expect(grid128.bpm).toBeGreaterThanOrEqual(105);
    expect(grid128.bpm).toBeLessThanOrEqual(168);
    expect(grid128.photo2BeatTimes[0]).toBe(6.0);
    for (let i = 1; i < grid128.photo2BeatTimes.length; i++) {
      const gap = grid128.photo2BeatTimes[i] - grid128.photo2BeatTimes[i - 1];
      expect(gap).toBeLessThanOrEqual(0.60);
      expect(gap).toBeGreaterThanOrEqual(0.30);
    }
    for (let i = 1; i < grid128.photo1KeyTimes.length - 1; i++) {
      const step = grid128.photo1KeyTimes[i + 1] - grid128.photo1KeyTimes[i];
      expect(step).toBeGreaterThanOrEqual(0.30);
      expect(step).toBeLessThanOrEqual(0.60);
    }

    // Anti-half-tempo test: 75 BPM / 0.80s raw pulses must be halved into 0.36s-0.56s (avg 0.35s-0.58s)
    const slowBeats = Array.from({ length: 18 }, (_, i) => Number((0.4 + i * 0.80).toFixed(3)));
    const slowGrid = pickMusicKeyframes(slowBeats, 5.2, 15.0, undefined, 0.02, 0, "1x");
    const allKf = Array.from(new Set([...slowGrid.photo1KeyTimes, ...slowGrid.photo2BeatTimes])).sort((a, b) => a - b);
    const avgKfGap = (allKf[allKf.length - 1] - allKf[0]) / Math.max(1, allKf.length - 1);
    expect(avgKfGap).toBeGreaterThanOrEqual(0.35);
    expect(avgKfGap).toBeLessThanOrEqual(0.58);
    const denseGrid = pickMusicKeyframes(slowBeats, 5.2, 15.0, undefined, 0.02, 0, "2x");
    const sparseGrid = pickMusicKeyframes(slowBeats, 5.2, 15.0, undefined, 0.02, 0, "0.5x");
    expect(denseGrid.beatTimes.length).toBeGreaterThan(slowGrid.beatTimes.length);
    expect(sparseGrid.beatTimes.length).toBeLessThan(slowGrid.beatTimes.length);

    // Explicit v2 CapCut Keyframe Engine checks:
    // 1) applyPhoto1Filter=true before dropTime, false from dropTime onward
    // 2) Photo 2 rotation: 0 deg at dropTime, peak ~2.8 deg at dropTime + 0.5*T2, 0 deg at clipDuration
    // 3) Photo 2 Y-lift: 0 at every kfPhoto2[i], +liftY midway between keyframes, offsetX==0
    // 4) Drop burst: blurAmount >= 0.02 & rgbSplit >= 0.005 at dropTime, 0 after +0.40s
    // 5) Subtle repeating blackFlashAlpha in 0.08..0.20
    const p1Manual = [0, 0.45, 0.90, 1.35, 1.80, 2.25, 2.70, 3.15, 3.60];
    const p2Manual = [3.60, 4.05, 4.50, 4.95, 5.40, 5.85, 6.30, 6.75, 7.20, 7.65, 8.10, 8.55, 9.00, 9.45, 9.90, 10.35, 10.80, 11.25, 11.70];
    const tlMed = buildDualPhotoTimeline({
      durationSec: 12,
      dropTime: 3.60,
      beatTimes: [],
      photo1KeyTimes: p1Manual,
      photo2BeatTimes: p2Manual,
      pulseStrength: "medium",
      flashIntensity: 1.0,
      photo2KeepOriginalColor: true,
      photo2SmoothTilt: true,
    });
    const tlLight = buildDualPhotoTimeline({
      durationSec: 12,
      dropTime: 3.60,
      beatTimes: [],
      photo1KeyTimes: p1Manual,
      photo2BeatTimes: p2Manual,
      pulseStrength: "light",
    });
    const tlStrong = buildDualPhotoTimeline({
      durationSec: 12,
      dropTime: 3.60,
      beatTimes: [],
      photo1KeyTimes: p1Manual,
      photo2BeatTimes: p2Manual,
      pulseStrength: "strong",
    });
    const tlNoFlash = buildDualPhotoTimeline({
      durationSec: 12,
      dropTime: 3.60,
      beatTimes: [],
      photo1KeyTimes: p1Manual,
      photo2BeatTimes: p2Manual,
      flashIntensity: 0.0,
    });
    const tlFilteredP2 = buildDualPhotoTimeline({
      durationSec: 12,
      dropTime: 3.60,
      beatTimes: [],
      photo1KeyTimes: p1Manual,
      photo2BeatTimes: p2Manual,
      photo2KeepOriginalColor: false,
      photo2SmoothTilt: false,
      vignetteEnabled: false,
    });

    const stIntro0 = evaluateDualPhotoFrame(tlMed, 0.0);
    expect(stIntro0.activePhoto).toBe(1);
    expect(stIntro0.applyPhoto1Filter).toBe(true);
    expect(stIntro0.vignetteEnabled).toBe(true);
    expect(stIntro0.fadeAlpha).toBe(0);
    expect(stIntro0.blurAmount).toBeCloseTo(0.018, 3);
    const stIntroMid = evaluateDualPhotoFrame(tlMed, 0.33);
    expect(stIntroMid.fadeAlpha).toBeGreaterThan(0.75);
    expect(stIntroMid.fadeAlpha).toBeLessThan(1.0);
    const stIntroDone = evaluateDualPhotoFrame(tlMed, 0.65);
    expect(stIntroDone.fadeAlpha).toBe(1);
    expect(stIntroDone.blurAmount).toBeCloseTo(0, 4);

    // 1) Calm Photo 1 Bezier Ease-Out + subtle (+) drift (0.014 / 0.0118) + Optical Exposure Dip (~18.7%)
    const stP1U25 = evaluateDualPhotoFrame(tlMed, 0.45 + 0.25 * 0.45);
    const movedRatio = Math.abs((stP1U25.offsetX - (-0.014)) / 0.014);
    expect(movedRatio).toBeGreaterThan(0.45);

    expect(evaluateDualPhotoFrame(tlMed, 0.45).offsetX).toBeCloseTo(-0.014, 4);
    expect(evaluateDualPhotoFrame(tlMed, 0.46).blackFlashAlpha).toBe(0); // intro fade-in (<0.55s) suppressed
    expect(evaluateDualPhotoFrame(tlMed, 0.90 + 0.01 * 0.45).blackFlashAlpha).toBeGreaterThanOrEqual(0.175);
    expect(evaluateDualPhotoFrame(tlMed, 0.90 + 0.01 * 0.45).blackFlashAlpha).toBeLessThanOrEqual(0.195);
    expect(evaluateDualPhotoFrame(tlMed, 0.90 + 0.50 * 0.45).blackFlashAlpha).toBeGreaterThan(0.05);
    expect(evaluateDualPhotoFrame(tlMed, 0.90 + 0.99 * 0.45).blackFlashAlpha).toBeLessThan(0.01);
    expect(evaluateDualPhotoFrame(tlMed, 0.90).offsetX).toBeCloseTo(0, 4);
    expect(evaluateDualPhotoFrame(tlMed, 1.35).offsetX).toBeCloseTo(0.014, 4);
    expect(evaluateDualPhotoFrame(tlMed, 2.25).offsetY).toBeCloseTo(0.0118, 4);
    expect(evaluateDualPhotoFrame(tlMed, 3.15).offsetY).toBeCloseTo(-0.0118, 4);
    expect(evaluateDualPhotoFrame(tlMed, 3.60 - 0.18).darkDip).toBeGreaterThanOrEqual(0.45);
    expect(evaluateDualPhotoFrame(tlMed, 3.55).rgbSplit).toBeGreaterThan(0.0008);
    expect(evaluateDualPhotoFrame(tlMed, 3.59).bloomGain).toBeGreaterThan(0.14);

    // 2) Drop transition & Photo 2 unfiltered color switch + Global Vignette stays active on BOTH photos
    const stCut = evaluateDualPhotoFrame(tlMed, 3.60);
    expect(stCut.activePhoto).toBe(2);
    expect(stCut.applyPhoto1Filter).toBe(false);
    expect(stCut.vignetteEnabled).toBe(true);
    expect(evaluateDualPhotoFrame(tlFilteredP2, 3.60).applyPhoto1Filter).toBe(true);
    expect(evaluateDualPhotoFrame(tlFilteredP2, 3.60).vignetteEnabled).toBe(false);
    expect(stCut.blurAmount).toBeGreaterThanOrEqual(0.02);
    expect(stCut.rgbSplit).toBeGreaterThanOrEqual(0.003);
    expect(stCut.rgbSplit).toBeLessThanOrEqual(0.0045);
    expect(stCut.visualZoom).toBeCloseTo(1.10, 3);
    expect((stCut.rotationRad * 180) / Math.PI).toBeCloseTo(2.0, 1);
    const stSettled = evaluateDualPhotoFrame(tlMed, 4.00);
    expect(stSettled.blurAmount).toBe(0);
    expect(stSettled.rgbSplit).toBe(0);

    // 3) Photo 2 Zoom 110% -> 105% -> 100% + Tilt +2 -> 0 -> -2 deg; safeBaseScale >= 1.07
    const T2 = 12 - 3.60;
    const stHalf = evaluateDualPhotoFrame(tlMed, 3.60 + 0.5 * T2);
    const stEnd = evaluateDualPhotoFrame(tlMed, 12.0);
    const stBefore = evaluateDualPhotoFrame(tlMed, 4.499);
    const stAfter = evaluateDualPhotoFrame(tlMed, 4.501);
    expect(stHalf.visualZoom).toBeCloseTo(1.05, 3);
    expect(Math.abs((stHalf.rotationRad * 180) / Math.PI)).toBeLessThan(0.05);
    expect(stEnd.visualZoom).toBeCloseTo(1.00, 3);
    expect((stEnd.rotationRad * 180) / Math.PI).toBeCloseTo(-2.0, 1);
    expect(stEnd.scale).toBeGreaterThanOrEqual(1.07);
    expect(Math.abs(stAfter.rotationRad - stBefore.rotationRad)).toBeLessThan(0.002);
    expect(evaluateDualPhotoFrame(tlFilteredP2, 7.8).rotationRad).toBe(0);

    // 4) Mid-keyframe Y-lift: 0 at kfPhoto2[i], +0.0052 (Y=5) at midpoint (kf[i]+kf[i+1])/2, offsetX == 0
    for (const kf of p2Manual) {
      expect(evaluateDualPhotoFrame(tlMed, kf).offsetY).toBeCloseTo(0, 5);
    }
    const midBeat = (p2Manual[2] + p2Manual[3]) / 2; // 4.725s
    const stMidL = evaluateDualPhotoFrame(tlLight, midBeat);
    const stMidM = evaluateDualPhotoFrame(tlMed, midBeat);
    const stMidS = evaluateDualPhotoFrame(tlStrong, midBeat);
    expect(stMidM.offsetX).toBe(0);
    expect(stMidM.offsetY).toBeCloseTo(0.0052, 4);
    expect(stMidL.offsetY).toBeLessThan(stMidM.offsetY);
    expect(stMidM.offsetY).toBeLessThan(stMidS.offsetY);

    // 5) Photo 2 Full-Interval Optical Exposure Dip (default 19% start, >5% mid, ~0% end), 0 when flashIntensity=0
    const b0 = p2Manual[2];
    const bSpan = p2Manual[3] - p2Manual[2];
    expect(evaluateDualPhotoFrame(tlMed, b0 + 0.01 * bSpan).blackFlashAlpha).toBeGreaterThanOrEqual(0.175);
    expect(evaluateDualPhotoFrame(tlMed, b0 + 0.01 * bSpan).blackFlashAlpha).toBeLessThanOrEqual(0.195);
    expect(evaluateDualPhotoFrame(tlMed, b0 + 0.50 * bSpan).blackFlashAlpha).toBeGreaterThan(0.05);
    expect(evaluateDualPhotoFrame(tlMed, b0 + 0.99 * bSpan).blackFlashAlpha).toBeLessThan(0.01);
    expect(evaluateDualPhotoFrame(tlNoFlash, b0).blackFlashAlpha).toBe(0);

    // Outro 0.55s blur + fade
    const stOutro = evaluateDualPhotoFrame(tlMed, 11.95);
    expect(stOutro.fadeAlpha).toBeLessThan(0.45);
    expect(stOutro.blurAmount).toBeGreaterThan(0.01);

    // Ambient steady vocal tone without bass kicks should not spam false beat pulses
    const ambient = new Float32Array(sr * 6);
    for (let i = 0; i < ambient.length; i++) {
      ambient[i] = 0.25 * Math.sin((2 * Math.PI * 520 * i) / sr);
    }
    const resAmb = analyzeBeatsAndDrop(ambient, sr, 6);
    expect(resAmb.beatTimes.length).toBeLessThanOrEqual(1);
  });

  it("toggles Keep/Cut segments, nudges edges safely, and computes cut transition timestamps", () => {
    const timeline = buildTimelineSegments(
      [
        { start: 0, end: 3.0, label: "clean" },
        { start: 4.5, end: 8.0, label: "clean" },
      ],
      [{ start: 3.0, end: 4.5, label: "banner" }],
      8.0
    );
    expect(timeline.length).toBe(3);
    expect(timeline.map((s) => s.keep)).toEqual([true, false, true]);

    const toggled = toggleSegmentKeep(timeline, 1);
    expect(toggled[1].keep).toBe(true);
    const split = splitKeepAndBad(toggled);
    expect(split.keepSegments.length).toBe(3);
    expect(split.badSegments.length).toBe(0);

    const nudged = nudgeSegmentEdge(timeline, 0, "end", 0.4, 8.0);
    expect(nudged[0].end).toBeCloseTo(3.4, 2);
    expect(nudged[1].start).toBeCloseTo(3.4, 2);

    const cuts = computeCutTimestamps([
      { start: 0, end: 3.0, label: "clean" },
      { start: 4.5, end: 8.0, label: "clean" },
    ]);
    expect(cuts).toEqual([3.0]);
  });

  it("loads and persists user settings safely without localStorage failures", () => {
    const mem = new Map<string, string>();
    const fakeStore = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
    };
    const init = loadUserSettings(fakeStore);
    expect(init.colorFilter).toBe(DEFAULT_USER_SETTINGS.colorFilter);
    expect(init.dualColorFilter).toBe("film_vintage_sharp");
    expect(init.dualPulseStrength).toBe("medium");
    expect(init.dualFlashPercent).toBe(19);
    expect(init.dualVignetteEnabled).toBe(true);
    expect(init.dualTransitionStyle).toBe("double_flash");
    expect(init.dualPhoto1Motion).toBe("medium");

    const updated = saveUserSettings(
      { colorFilter: "ig_mist_pink", impactMode: "zoom_punch", colorIntensity: 120, dualPulseStrength: "strong" },
      fakeStore
    );
    expect(updated.colorFilter).toBe("ig_mist_pink");
    expect(updated.impactMode).toBe("zoom_punch");
    expect(updated.colorIntensity).toBe(100);
    expect(loadUserSettings(fakeStore).impactMode).toBe("zoom_punch");
    expect(loadUserSettings(fakeStore).dualPulseStrength).toBe("strong");
    expect(init.dualMusicStartMode).toBe("auto_drop");

    // Legacy storage (dualFlashPercent: 15 without dualVignetteEnabled) migrates cleanly to 19
    const legacyMap = new Map<string, string>([
      [
        "beatcut_hw_settings_v1",
        JSON.stringify({ dualFlashPercent: 15, colorFilter: "ig_mist_pink" }),
      ],
    ]);
    const migrated = loadUserSettings({ getItem: (k) => legacyMap.get(k) ?? null });
    expect(migrated.dualFlashPercent).toBe(19);
    expect(migrated.dualVignetteEnabled).toBe(true);
    expect(migrated.colorFilter).toBe("ig_mist_pink");

    // Explicit v3 storage (with dualVignetteEnabled set, and v3 default 24 without photo1MotionStrength) migrates 24 -> 19 while explicit 15% is preserved
    const v3DefaultMap = new Map<string, string>([
      [
        "beatcut_hw_settings_v1",
        JSON.stringify({ dualFlashPercent: 24, dualVignetteEnabled: true }),
      ],
    ]);
    expect(loadUserSettings({ getItem: (k) => v3DefaultMap.get(k) ?? null }).dualFlashPercent).toBe(19);

    // Explicit v3 storage (with dualVignetteEnabled set) preserves 15% if user chose it
    const v3Map = new Map<string, string>([
      [
        "beatcut_hw_settings_v1",
        JSON.stringify({ dualFlashPercent: 15, dualVignetteEnabled: true }),
      ],
    ]);
    expect(loadUserSettings({ getItem: (k) => v3Map.get(k) ?? null }).dualFlashPercent).toBe(15);
  });

  it("scans full 60s track to auto-select build-up + drop at 35s and keeps 15s short track at 0s", () => {
    const sr = 16000;

    // 1) 60s track: 0-30s quiet ambient, 30-35s build-up kicks, 35.0-54s sustained strong drop
    const longPcm = new Float32Array(sr * 60);
    for (let i = 0; i < longPcm.length; i++) {
      longPcm[i] = 0.06 * Math.sin((2 * Math.PI * 330 * i) / sr);
    }
    for (let sec = 30.0; sec < 34.4; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.14 * sr); k++) {
        longPcm[i0 + k] += 0.24 * Math.sin((2 * Math.PI * 82 * k) / sr) * Math.exp(-k / 1100);
      }
    }
    for (let sec = 35.0; sec < 55.0; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.24 * sr) && i0 + k < longPcm.length; k++) {
        longPcm[i0 + k] += 0.90 * Math.sin((2 * Math.PI * 68 * k) / sr) * Math.exp(-k / 2300);
      }
    }

    const resLong = analyzeFullTrackForDualPhoto(longPcm, sr, 15);
    expect(resLong.musicStartOffset).toBeGreaterThanOrEqual(28.5);
    expect(resLong.musicStartOffset).toBeLessThanOrEqual(31.5);
    expect(Math.abs(resLong.dropTime - (35.0 - resLong.musicStartOffset))).toBeLessThan(0.15);
    expect(resLong.beatTimes.length).toBeGreaterThanOrEqual(6);
    expect(resLong.beatTimes.every((b) => b > 0 && b < 15)).toBe(true);
    expect(formatMinSec(resLong.musicStartOffset)).toMatch(/^\d+:\d\d\.\d$/);

    // Slicing manually at 29.0s shifts beats & relative dropTime cleanly without re-decoding
    const sliced = sliceDualWindow(resLong, 29.0, resLong.dropCandidates[0].globalDropTime);
    expect(sliced.musicStartOffset).toBe(29.0);
    expect(Math.abs(sliced.dropTime - (resLong.dropCandidates[0].globalDropTime - 29.0))).toBeLessThan(0.05);

    // 2) Short 15s track with Drop at 4.5s keeps musicStartOffset === 0
    const shortPcm = new Float32Array(sr * 15);
    for (let sec = 1.0; sec < 4.0; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.14 * sr); k++) {
        shortPcm[i0 + k] += 0.20 * Math.sin((2 * Math.PI * 82 * k) / sr) * Math.exp(-k / 1100);
      }
    }
    for (let sec = 4.5; sec < 13.5; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.24 * sr) && i0 + k < shortPcm.length; k++) {
        shortPcm[i0 + k] += 0.90 * Math.sin((2 * Math.PI * 68 * k) / sr) * Math.exp(-k / 2300);
      }
    }
    const resShort = analyzeFullTrackForDualPhoto(shortPcm, sr, 15);
    expect(resShort.musicStartOffset).toBe(0);
    expect(Math.abs(resShort.dropTime - 4.5)).toBeLessThan(0.25);

    // 3) mixStereoAudioPCM with respectExactMusicStart + click-free 0.08s fadeIn & 0.50s fadeOut
    const mSr = 48000;
    const mLen = 10 * mSr;
    const mL = new Float32Array(mLen);
    for (let i = 0; i < mLen; i++) {
      // Silence 0..4s, loud tone 4..10s
      mL[i] = i >= 4 * mSr ? 0.6 * Math.sin((2 * Math.PI * 100 * i) / mSr) : 0;
    }
    const mixedExact = mixStereoAudioPCM({
      keepSegments: [{ start: 0, end: 8, label: "clean" }],
      gamePCM: null,
      musicPCM: { left: mL, right: mL, sampleRate: mSr },
      musicStartSec: 4.0, // 6s remaining < 8s clip: MUST NOT pull backward into silence!
      gameVolume: 0,
      musicVolume: 1.0,
      gameAudioOffsetMs: 0,
      loopShortMusic: true,
      respectExactMusicStart: true,
      fadeInSec: 0.08,
      fadeOutSec: 0.5,
      targetSampleRate: mSr,
    });
    expect(mixedExact).not.toBeNull();
    expect(mixedExact!.left[0]).toBe(0); // click-free fade-in start
    let sqFirstSec = 0;
    for (let i = Math.floor(0.1 * mSr); i < mSr; i++) sqFirstSec += mixedExact!.left[i] ** 2;
    expect(Math.sqrt(sqFirstSec / (0.9 * mSr))).toBeGreaterThan(0.2);
  });

  it("evaluates CapCut Double-Flash Drop transition curve across all 6 phases", () => {
    const dropT = 5.0;

    // 1) Opening dark blink at dt = -0.18s
    const stDip = evaluateDoubleFlashTransition(dropT - 0.18, dropT, "double_flash");
    expect(stDip.darkDip).toBeGreaterThanOrEqual(0.45);
    expect(stDip.photoMix).toBe(0);

    // 2) Peak 1 at dt = 0.00s (mid dissolve, strong blur + bloom + subtle <= 0.0042 rgbSplit)
    const stPeak1 = evaluateDoubleFlashTransition(dropT, dropT, "double_flash");
    expect(stPeak1.blurAmount).toBeGreaterThanOrEqual(0.025);
    expect(stPeak1.bloomGain).toBeGreaterThanOrEqual(0.25);
    expect(stPeak1.rgbSplit).toBeGreaterThanOrEqual(0.003);
    expect(stPeak1.rgbSplit).toBeLessThanOrEqual(0.0045);
    expect(stPeak1.photoMix).toBeCloseTo(0.5, 2);

    // 3) Focus Lock 1 valley at dt = +0.11s
    const stValley = evaluateDoubleFlashTransition(dropT + 0.11, dropT, "double_flash");
    expect(stValley.blurAmount).toBeLessThan(0.011);
    expect(stValley.bloomGain).toBeLessThan(0.08);
    expect(stValley.photoMix).toBe(1);

    // 4) Peak 2 Double Flash bounce at dt = +0.18s (>= 1.8x valley!)
    const stPeak2 = evaluateDoubleFlashTransition(dropT + 0.18, dropT, "double_flash");
    expect(stPeak2.blurAmount).toBeGreaterThanOrEqual(0.015);
    expect(stPeak2.bloomGain).toBeGreaterThanOrEqual(0.14);
    expect(stPeak2.blurAmount).toBeGreaterThanOrEqual(stValley.blurAmount * 1.8);
    expect(stPeak2.bloomGain).toBeGreaterThanOrEqual(stValley.bloomGain * 1.8);

    // 5) Settled cleanly at dt >= +0.36s
    const stEnd = evaluateDoubleFlashTransition(dropT + 0.36, dropT, "double_flash");
    expect(stEnd.blurAmount).toBe(0);
    expect(stEnd.bloomGain).toBe(0);
    expect(stEnd.rgbSplit).toBe(0);
    expect(stEnd.darkDip).toBe(0);
    expect(stEnd.zoomPulse).toBe(0);
    expect(stEnd.photoMix).toBe(1);

    // Soft blur & none modes
    const stSoft = evaluateDoubleFlashTransition(dropT, dropT, "soft_blur");
    expect(stSoft.blurAmount).toBeGreaterThan(0.01);
    expect(stSoft.bloomGain).toBeLessThan(0.12);
    const stNone = evaluateDoubleFlashTransition(dropT, dropT, "none");
    expect(stNone.blurAmount).toBe(0);
    expect(stNone.bloomGain).toBe(0);
    expect(stNone.photoMix).toBe(1);
  });

  it("detectPureKickTimes ignores vocal/clap intro & drumless breakdown, zeroes flash & Y-lift there, and rotates +2->0->-2 deg", () => {
    const sr = 16000;
    const dur = 12.0;
    const pcm = new Float32Array(sr * dur);

    // 0.0 - 3.5s: vocal/synth (500-1500Hz) + sharp 2000Hz claps every 0.5s (ZERO < 120Hz kick)
    for (let i = 0; i < Math.floor(3.5 * sr); i++) {
      const t = i / sr;
      pcm[i] =
        0.22 * Math.sin(2 * Math.PI * 580 * t) +
        0.16 * Math.sin(2 * Math.PI * 1120 * t);
    }
    for (let sec = 0.5; sec < 3.4; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.06 * sr); k++) {
        pcm[i0 + k] += 0.65 * Math.sin((2 * Math.PI * 2000 * k) / sr) * Math.exp(-k / 180);
      }
    }

    // 3.5 - 8.0s: true 60Hz kicks every 0.50s (3.5, 4.0, ..., 7.5)
    const kickGroup1 = [3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5];
    for (const sec of kickGroup1) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.18 * sr) && i0 + k < pcm.length; k++) {
        pcm[i0 + k] += 0.85 * Math.sin((2 * Math.PI * 60 * k) / sr) * Math.exp(-k / 1400);
      }
    }

    // 8.0 - 10.0s: drumless vocal breakdown (800Hz only)
    for (let i = Math.floor(8.0 * sr); i < Math.floor(10.0 * sr); i++) {
      pcm[i] += 0.25 * Math.sin((2 * Math.PI * 800 * i) / sr);
    }

    // 10.0 - 12.0s: true 60Hz kicks resumed every 0.50s (10.0, 10.5, 11.0, 11.5)
    const kickGroup2 = [10.0, 10.5, 11.0, 11.5];
    for (const sec of kickGroup2) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.18 * sr) && i0 + k < pcm.length; k++) {
        pcm[i0 + k] += 0.85 * Math.sin((2 * Math.PI * 60 * k) / sr) * Math.exp(-k / 1400);
      }
    }

    const detected = detectPureKickTimes(pcm, sr);
    // Zero false kicks in intro [0.0, 3.3] and breakdown [8.2, 9.8]
    expect(detected.filter((k) => k >= 0.0 && k <= 3.3)).toEqual([]);
    expect(detected.filter((k) => k >= 8.2 && k <= 9.8)).toEqual([]);

    // Every true kick in [3.5..7.5] and [10.0..11.5] detected within < 0.04s
    for (const target of [...kickGroup1, ...kickGroup2]) {
      const hit = detected.some((d) => Math.abs(d - target) < 0.04);
      expect(hit).toBe(true);
    }

    // Build timeline separating motionGridTimes (for Photo 1 +) from pure kickTimes
    const tl = buildDualPhotoTimeline({
      durationSec: 12.0,
      dropTime: 3.5,
      beatTimes: [],
      motionGridTimes: [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5],
      kickTimes: detected,
      bpm: 120,
      pulseStrength: "medium",
      flashIntensity: 1.0,
    });

    // Intro 0.5..3.0s MUST have zero blackFlashAlpha (while Photo 1 + still moves!)
    for (let t = 0.5; t <= 3.0; t += 0.25) {
      expect(evaluateDualPhotoFrame(tl, t).blackFlashAlpha).toBe(0);
    }
    expect(evaluateDualPhotoFrame(tl, 0.5).offsetX).toBeCloseTo(-0.014, 3);

    // Drumless breakdown 8.6..9.8s MUST have zero blackFlashAlpha and zero Y-lift
    for (let t = 8.6; t <= 9.8; t += 0.2) {
      const stGap = evaluateDualPhotoFrame(tl, t);
      expect(stGap.blackFlashAlpha).toBe(0);
      expect(stGap.offsetY).toBe(0);
    }

    // Photo 2 rotation +2 -> 0 -> -2 deg and zoom 1.10 -> 1.05 -> 1.00
    const T2 = 12.0 - 3.5;
    const p0 = evaluateDualPhotoFrame(tl, 3.5);
    const pHalf = evaluateDualPhotoFrame(tl, 3.5 + 0.5 * T2);
    const pEnd = evaluateDualPhotoFrame(tl, 12.0);
    expect((p0.rotationRad * 180) / Math.PI).toBeCloseTo(2.0, 2);
    expect(p0.visualZoom).toBeCloseTo(1.10, 3);
    expect((pHalf.rotationRad * 180) / Math.PI).toBeCloseTo(0.0, 2);
    expect(pHalf.visualZoom).toBeCloseTo(1.05, 3);
    expect((pEnd.rotationRad * 180) / Math.PI).toBeCloseTo(-2.0, 2);
    expect(pEnd.visualZoom).toBeCloseTo(1.00, 3);
  });

  it("buildQuantizedKickGrid locks regular 4/4 pulse (std < 25ms), bridges 1 weak kick, and suppresses drumless sections", () => {
    const sr = 16000;
    const dur = 12.0;
    const pcm = new Float32Array(sr * dur);

    // 0.0 - 3.5s: vocal + clap intro (NO kicks)
    for (let i = 0; i < Math.floor(3.5 * sr); i++) {
      const t = i / sr;
      pcm[i] = 0.20 * Math.sin(2 * Math.PI * 540 * t);
    }
    for (let sec = 0.5; sec < 3.4; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.05 * sr); k++) {
        pcm[i0 + k] += 0.60 * Math.sin((2 * Math.PI * 1900 * k) / sr) * Math.exp(-k / 160);
      }
    }

    // 3.5 - 8.0s: 120 BPM kicks every 0.50s EXCEPT 5.5s muted (tests 4/4 gap bridging!)
    const hits = [3.5, 4.0, 4.5, 5.0, /* 5.5 muted */ 6.0, 6.5, 7.0, 7.5];
    for (const sec of hits) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.18 * sr) && i0 + k < pcm.length; k++) {
        pcm[i0 + k] += 0.90 * Math.sin((2 * Math.PI * 58 * k) / sr) * Math.exp(-k / 1400);
      }
    }

    // 8.0 - 10.0s: drumless vocal breakdown
    for (let i = Math.floor(8.0 * sr); i < Math.floor(10.0 * sr); i++) {
      pcm[i] += 0.25 * Math.sin((2 * Math.PI * 760 * i) / sr);
    }

    // 10.0 - 12.0s: kicks resume cleanly
    for (const sec of [10.0, 10.5, 11.0, 11.5]) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.18 * sr) && i0 + k < pcm.length; k++) {
        pcm[i0 + k] += 0.90 * Math.sin((2 * Math.PI * 58 * k) / sr) * Math.exp(-k / 1400);
      }
    }

    const q = buildQuantizedKickGrid(pcm, sr, {
      clipDurationSec: dur,
      dropTime: 3.5,
      beatDensity: "1x",
    });

    // Intro & breakdown strictly suppressed
    expect(q.kickTimes.filter((k) => k >= 0.0 && k <= 3.25)).toEqual([]);
    expect(q.kickTimes.filter((k) => k >= 8.25 && k <= 9.75)).toEqual([]);

    // 5.5s missing beat MUST be bridged seamlessly in [3.5..7.5]
    const firstRun = q.kickTimes.filter((k) => k >= 3.45 && k <= 7.55);
    expect(firstRun.some((k) => Math.abs(k - 5.5) < 0.04)).toBe(true);
    expect(firstRun.length).toBeGreaterThanOrEqual(8);

    // Inter-kick intervals inside active 4/4 run must have std < 25ms
    const ivs: number[] = [];
    for (let i = 1; i < firstRun.length; i++) ivs.push(firstRun[i] - firstRun[i - 1]);
    const meanIv = ivs.reduce((a, b) => a + b, 0) / ivs.length;
    const stdIv = Math.sqrt(ivs.reduce((a, b) => a + (b - meanIv) ** 2, 0) / ivs.length);
    expect(stdIv).toBeLessThan(0.025);

    // Calm Photo 1 drift strictly bounded <= 0.016 UV safety cap
    const tlCalm = buildDualPhotoTimeline({
      durationSec: dur,
      dropTime: 3.5,
      beatTimes: [],
      motionGridTimes: q.motionGridTimes,
      kickTimes: q.kickTimes,
      bpm: q.bpm,
      photo1MotionStrength: "medium",
    });
    for (let t = 0; t < 3.5; t += 0.05) {
      const st = evaluateDualPhotoFrame(tlCalm, t);
      expect(Math.hypot(st.offsetX, st.offsetY)).toBeLessThanOrEqual(0.016);
    }

    // Test AI audio helper WAV base64 output starts with RIFF ("UklGR")
    const wavB64 = encodeMonoWavBase64(pcm.subarray(0, sr * 2), sr, 2);
    expect(wavB64.startsWith("UklGR")).toBe(true);

    // Test full-track peak-impact Drop refinement lands near the real kick impact
    const dropTrack = new Float32Array(sr * 16);
    for (let i = 0; i < Math.floor(5.4 * sr); i++) {
      dropTrack[i] = 0.08 * Math.sin((2 * Math.PI * 440 * i) / sr);
    }
    for (let sec = 5.4; sec < 15.8; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.18 * sr) && i0 + k < dropTrack.length; k++) {
        dropTrack[i0 + k] += 0.92 * Math.sin((2 * Math.PI * 60 * k) / sr) * Math.exp(-k / 1400);
      }
    }
    const fullRes = analyzeFullTrackForDualPhoto(dropTrack, sr, 15);
    const absDrop = fullRes.musicStartOffset + fullRes.dropTime;
    expect(Math.abs(absDrop - 5.4)).toBeLessThan(0.12);
  });

  it("Auto-Director picks chill_intro for gentle no-drop tracks with lightLeak and zero tilt", () => {
    const gentleTelemetry = {
      bpm: 100,
      introDuration: 5.0,
      dropTime: 5.0,
      clipDurationSec: 15.0,
      dropContrastDb: 1.5,
      hasStrongDrop: false,
      hasStutterIntro: false,
      stutterTimes: [],
      kickCoverageRatio: 0.1,
      energyTimeline: Array(15).fill(0.35),
      preDropEnergy: 0.35,
      postDropEnergy: 0.38,
    };
    const recipe = chooseAutoEditRecipe(gentleTelemetry, 2, "auto");
    expect(recipe.archetypeId).toBe("chill_intro");
    expect(recipe.overlays.lightLeakIntro).toBe(true);
    expect(recipe.motionParams.photo2TiltStartDeg).toBe(0);
    expect(recipe.motionParams.photo2TiltEndDeg).toBe(0);

    const tl = buildDualPhotoTimeline({
      durationSec: 15,
      dropTime: 5.0,
      beatTimes: [],
      recipe,
      photoCount: 2,
    });
    const stEarly = evaluateDualPhotoFrame(tl, 0.4);
    expect(stEarly.lightLeak).toBeGreaterThan(0.3);
    const stAfter = evaluateDualPhotoFrame(tl, 6.0);
    expect(stAfter.rotationRad).toBe(0);
  });

  it("Auto-Director picks bw_drop_reveal or radial_rgb_drop on clean intro + strong drop and drops B&W at drop", () => {
    const tel = {
      bpm: 128,
      introDuration: 5.0,
      dropTime: 5.0,
      clipDurationSec: 15.0,
      dropContrastDb: 9.0,
      hasStrongDrop: true,
      hasStutterIntro: false,
      stutterTimes: [],
      kickCoverageRatio: 0.65,
      energyTimeline: [0.2, 0.2, 0.2, 0.2, 0.2, 0.9, 0.9, 0.9],
      preDropEnergy: 0.2,
      postDropEnergy: 0.9,
    };
    const picked = chooseAutoEditRecipe(tel, 2, "auto");
    expect(["bw_drop_reveal", "radial_rgb_drop"]).toContain(picked.archetypeId);

    const bwRecipe = buildArchetypeRecipe("bw_drop_reveal", tel);
    const tlBw = buildDualPhotoTimeline({
      durationSec: 15,
      dropTime: 5.0,
      beatTimes: [],
      recipe: bwRecipe,
      photoCount: 2,
    });
    expect(evaluateDualPhotoFrame(tlBw, 4.0).bwAmount).toBe(1);
    expect(evaluateDualPhotoFrame(tlBw, 5.3).bwAmount).toBeLessThan(0.05);
  });

  it("Auto-Director detects stutter intro clicks and selects stutter_bass", () => {
    const stutterTel = {
      bpm: 132,
      introDuration: 3.6,
      dropTime: 3.6,
      clipDurationSec: 12.0,
      dropContrastDb: 9.5,
      hasStrongDrop: true,
      hasStutterIntro: true,
      stutterTimes: [2.9, 3.06, 3.22, 3.38],
      kickCoverageRatio: 0.7,
      energyTimeline: [0.15, 0.15, 0.4, 0.85, 0.9],
      preDropEnergy: 0.3,
      postDropEnergy: 0.88,
    };
    expect(chooseAutoEditRecipe(stutterTel, 2, "auto").archetypeId).toBe("stutter_bass");

    const sr = 16000;
    const pcm = new Float32Array(sr * 12);
    for (let i = 0; i < Math.floor(2.6 * sr); i++) {
      pcm[i] = 0.08 * Math.sin((2 * Math.PI * 330 * i) / sr);
    }
    for (const sec of [2.9, 3.06, 3.22, 3.38]) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.04 * sr) && i0 + k < pcm.length; k++) {
        pcm[i0 + k] += 0.65 * Math.sin((2 * Math.PI * 1800 * k) / sr) * Math.exp(-k / 150);
      }
    }
    for (let sec = 3.6; sec < 11.8; sec += 0.46) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.18 * sr) && i0 + k < pcm.length; k++) {
        pcm[i0 + k] += 0.9 * Math.sin((2 * Math.PI * 58 * k) / sr) * Math.exp(-k / 1400);
      }
    }
    const analysis = analyzeFullTrackForDualPhoto(pcm, sr, 12);
    const measured = analyzeMusicTelemetry(pcm, sr, analysis);
    expect(measured.hasStutterIntro || measured.stutterTimes.length >= 3).toBe(true);
  });

  it("captionEngine parses LRC timestamps and formats stacked 2-line ~ tilde captions", () => {
    const lrcCues = buildCaptionCues("[00:01.00]Đến bên anh em mong\n[00:03.50]được che chở anh à!", {
      clipStartSec: 0,
      clipDur: 15,
      anchorTimes: [],
      caseMode: "upper_no_accent",
    });
    expect(lrcCues.length).toBe(1);
    expect(lrcCues[0].start).toBe(1.0);
    expect(lrcCues[0].line1).toBe("DEN BEN ANH EM MONG");
    expect(lrcCues[0].line2).toBe("~ DUOC CHE CHO ANH A! ~");

    const plainCues = buildCaptionCues("Line one\nLine two\nLine three\nLine four", {
      clipStartSec: 0,
      clipDur: 15,
      anchorTimes: [],
      caseMode: "keep",
    });
    expect(plainCues.length).toBe(2);
    plainCues.forEach((c) => {
      expect(c.start).toBeGreaterThanOrEqual(0.4);
      expect(c.end).toBeLessThanOrEqual(14.7);
    });
  });

  it("deepseekDirector sanitizes JSON/drifts safely and falls back cleanly offline", async () => {
    const telemetry = {
      bpm: 124,
      introDuration: 5.0,
      dropTime: 5.0,
      clipDurationSec: 15.0,
      dropContrastDb: 8.0,
      hasStrongDrop: true,
      hasStutterIntro: false,
      stutterTimes: [],
      kickCoverageRatio: 0.6,
      energyTimeline: [0.2, 0.2, 0.8, 0.8],
      preDropEnergy: 0.2,
      postDropEnergy: 0.8,
    };
    const fallback = chooseAutoEditRecipe(telemetry, 2, "auto");

    let called = 0;
    const spyFetch: typeof fetch = async () => {
      called++;
      return new Response("{}");
    };
    const noKeyRes = await directEditRecipe({
      cfg: { apiKey: "", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
      telemetry,
      photoCount: 2,
      offlineRecipe: fallback,
      clipDur: 15,
      caseMode: "upper_no_accent",
      fetchImpl: spyFetch,
    });
    expect(noKeyRes.source).toBe("offline");
    expect(called).toBe(0);

    const badJsonFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "not json" } }] }), { status: 200 });
    const badRes = await directEditRecipe({
      cfg: { apiKey: "sk-dummy", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
      telemetry,
      photoCount: 2,
      offlineRecipe: fallback,
      clipDur: 15,
      caseMode: "upper_no_accent",
      fetchImpl: badJsonFetch,
    });
    expect(badRes.source).toBe("offline");
    expect(badRes.error).toBeTruthy();

    const goodFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  archetypeId: "chill_intro",
                  motionParams: { photo1DriftAmp: 0.5 },
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    const okRes = await directEditRecipe({
      cfg: { apiKey: "sk-dummy", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
      telemetry,
      photoCount: 2,
      offlineRecipe: fallback,
      clipDur: 15,
      caseMode: "upper_no_accent",
      fetchImpl: goodFetch,
    });
    expect(okRes.source).toBe("deepseek");
    expect(okRes.recipe.archetypeId).toBe("chill_intro");
    expect(okRes.recipe.motionParams.photo1DriftAmp).toBe(0.016);

    const sanitizedBadArch = sanitizeRecipe({ archetypeId: "nonexistent_mode" }, fallback, telemetry);
    expect(sanitizedBadArch.archetypeId).toBe(fallback.archetypeId);
  });

  it("4-tier MSI/Android MP4 video decode fallback covers Tier 1 -> Tier 2 software -> Tier 3 HTMLVideo -> Tier 4 FFmpeg.wasm & diagnostics", async () => {
    const dummyFile = new File([new Uint8Array([0, 1, 2])], "msi_replay.mp4", { type: "video/mp4" });
    const normFile = new File([new Uint8Array([0, 1, 2, 3])], "msi_replay_h264.mp4", { type: "video/mp4" });
    const makeTrack = (file: File, codec: string): DemuxedVideoTrack => ({
      file,
      codec,
      width: 1280,
      height: 720,
      durationSec: 4.0,
      fps: 60,
      hasAudio: true,
      samples: [{ data: new Uint8Array([1]), timestampUs: 0, durationUs: 16667, isKeyframe: true }],
    });

    // Tier 1 succeeds
    const r1 = await loadAndPrepareVideoTrack(dummyFile, undefined, {
      demux: async (f) => makeTrack(f, "avc1.64001f"),
      probeWebCodecs: async () => ({ ok: true }),
      probeHtmlVideo: async () => ({ ok: false, width: 0, height: 0, durationSec: 0 }),
      normalizeFfmpeg: async () => normFile,
    });
    expect(r1.decoderTier).toBe(1);
    expect(r1.decodeMode).toBe("webcodecs");

    // Tier 1 fails -> Tier 2 software succeeds
    const r2 = await loadAndPrepareVideoTrack(dummyFile, undefined, {
      demux: async (f) => makeTrack(f, "avc1.64002a"),
      probeWebCodecs: async (_t, accel) =>
        accel === "prefer-software" ? { ok: true } : { ok: false, error: "HW blocked" },
      probeHtmlVideo: async () => ({ ok: false, width: 0, height: 0, durationSec: 0 }),
      normalizeFfmpeg: async () => normFile,
    });
    expect(r2.decoderTier).toBe(2);
    expect(r2.preferredHardwareAcceleration).toBe("prefer-software");

    // Tier 1 + 2 fail -> Tier 3 HTMLVideo succeeds
    const r3 = await loadAndPrepareVideoTrack(dummyFile, undefined, {
      demux: async () => {
        throw new Error("moov at end of VFR MP4");
      },
      probeWebCodecs: async () => ({ ok: false, error: "no samples" }),
      probeHtmlVideo: async () => ({ ok: true, width: 720, height: 1280, durationSec: 5.5 }),
      normalizeFfmpeg: async () => normFile,
    });
    expect(r3.decoderTier).toBe(3);
    expect(r3.decodeMode).toBe("html_video");
    expect(r3.width).toBe(720);
    expect(r3.durationSec).toBe(5.5);

    // Tier 1 + 2 + 3 fail on mp4v.20.9 -> Tier 4 FFmpeg.wasm normalizes to H.264
    let normCalledWithCodec = "";
    const r4 = await loadAndPrepareVideoTrack(dummyFile, undefined, {
      demux: async (f) => makeTrack(f, f === normFile ? "avc1.42E01E" : "mp4v.20.9"),
      probeWebCodecs: async (t) =>
        t.codec.startsWith("avc1") ? { ok: true } : { ok: false, error: "Unsupported mp4v" },
      probeHtmlVideo: async () => ({ ok: false, width: 0, height: 0, durationSec: 0, error: "MediaError code=4" }),
      normalizeFfmpeg: async (_f, codec) => {
        normCalledWithCodec = codec;
        return normFile;
      },
    });
    expect(normCalledWithCodec).toBe("mp4v.20.9");
    expect(r4.decoderTier).toBe(4);
    expect(r4.file).toBe(normFile);
    expect(r4.normalizedFromCodec).toBe("mp4v.20.9");
    expect(r4.codec).toBe("avc1.42E01E");

    // All 4 tiers fail -> throws diagnostic naming original codec & each tier reason
    await expect(
      loadAndPrepareVideoTrack(dummyFile, undefined, {
        demux: async (f) => makeTrack(f, "hvc1.1.6.L93.B0"),
        probeWebCodecs: async () => ({ ok: false, error: "HEVC unsupported" }),
        probeHtmlVideo: async () => ({ ok: false, width: 0, height: 0, durationSec: 0, error: "SRC_NOT_SUPPORTED" }),
        normalizeFfmpeg: async () => {
          throw new Error("WASM load blocked");
        },
      })
    ).rejects.toThrow(/hvc1\.1\.6\.L93\.B0.*HEVC unsupported.*SRC_NOT_SUPPORTED.*WASM load blocked/);
  });

  it("applies smart duration rule: 21.5s track uses 100% from 0:00, 180s track defaults to 20s with build-up + drop offset", () => {
    // Direct decision checks
    expect(resolveSmartDualDuration(21.5)).toEqual({
      mode: "full",
      clipDurationSec: 21.5,
      forceStartZero: true,
    });
    expect(resolveSmartDualDuration(180)).toEqual({
      mode: "20",
      clipDurationSec: 20,
      forceStartZero: false,
    });

    const sr = 8000;
    const addKick = (buf: Float32Array, sec: number, amp: number) => {
      const i0 = Math.floor(sec * sr);
      const len = Math.floor(0.14 * sr);
      for (let i = 0; i < len && i0 + i < buf.length; i++) {
        buf[i0 + i] += amp * Math.sin(2 * Math.PI * 62 * (i / sr)) * Math.exp(-i / 350);
      }
    };

    // 1) 21.5s audio (<30s): clipDuration === 21.5 & musicStartOffset === 0
    const pcm21 = new Float32Array(Math.round(21.5 * sr));
    for (let t = 0.5; t < 21.0; t += 0.5) {
      addKick(pcm21, t, t >= 5.5 ? 0.9 : 0.22);
    }
    const resShort = analyzeFullTrackForDualPhoto(pcm21, sr);
    expect(resShort.clipDurationSec).toBe(21.5);
    expect(resShort.musicStartOffset).toBe(0);

    // 2) 180s audio (>=30s) with strongest build-up -> drop at 60.0s: clipDuration === 20 & musicStartOffset > 0
    const pcm180 = new Float32Array(180 * sr);
    for (let t = 54.0; t < 60.0; t += 0.5) {
      addKick(pcm180, t, 0.24);
    }
    for (let t = 60.0; t < 85.0; t += 0.5) {
      addKick(pcm180, t, 0.95);
    }
    const resLong = analyzeFullTrackForDualPhoto(pcm180, sr);
    expect(resLong.clipDurationSec).toBe(20);
    expect(resLong.musicStartOffset).toBeGreaterThan(0);
    expect(resLong.musicStartOffset + resLong.clipDurationSec).toBeLessThanOrEqual(180);
    expect(resLong.dropTime).toBeGreaterThanOrEqual(4.5);
    expect(resLong.dropTime).toBeLessThanOrEqual(6.8);

    // Quick-select overrides recalculate beatTimes & kickTimes cleanly
    for (const overrideDur of [15, 25, 30, 12.5]) {
      const ov = analyzeFullTrackForDualPhoto(pcm180, sr, overrideDur);
      expect(ov.clipDurationSec).toBe(overrideDur);
      expect(ov.beatTimes.length).toBeGreaterThan(0);
      expect(ov.kickTimes.every((k) => k <= overrideDur)).toBe(true);
    }
  }, 15000);

  it("enforces Single-Pass Grading Invariant across live Video Gốc, Dual Canvas, Hold-to-Compare, and baked Preview MP4", () => {
    // 1) Raw source preview ("Video Gốc") allows live filter (CSS/WebGL)
    const rawLive = resolveLiveFilterState({
      isBakedPreview: false,
      bypassColor: false,
      preset: "ig_dark_pink",
      intensity01: 0.75,
    });
    expect(rawLive.applyLiveFilter).toBe(true);
    expect(rawLive.cssFilterAllowed).toBe(true);
    expect(rawLive.shaderFilterAllowed).toBe(true);
    expect(rawLive.effectiveIntensity).toBeCloseTo(0.75, 5);

    // 2) Baked Preview MP4 MUST bypass 100% of live CSS and shader filters
    const baked = resolveLiveFilterState({
      isBakedPreview: true,
      bypassColor: false,
      preset: "ig_dark_pink",
      intensity01: 0.75,
    });
    expect(baked.applyLiveFilter).toBe(false);
    expect(baked.isBakedPreview).toBe(true);
    expect(baked.cssFilterAllowed).toBe(false);
    expect(baked.shaderFilterAllowed).toBe(false);
    expect(baked.effectiveIntensity).toBe(0);

    // 3) Tab 2 Live WebGL2 canvas applies shader once and disables CSS overlay on top
    const dualLive = resolveLiveFilterState({
      isBakedPreview: false,
      bypassColor: false,
      preset: "film_vintage_sharp",
      intensity01: 0.85,
      isDualCanvasLive: true,
    });
    expect(dualLive.applyLiveFilter).toBe(true);
    expect(dualLive.cssFilterAllowed).toBe(false);
    expect(dualLive.shaderFilterAllowed).toBe(true);
    expect(dualLive.effectiveIntensity).toBeCloseTo(0.85, 5);

    // 4) Hold-to-Compare disables both CSS and shader filters cleanly
    const cmp = resolveLiveFilterState({
      isBakedPreview: false,
      bypassColor: true,
      preset: "ig_plum_rose_matte",
      intensity01: 0.85,
    });
    expect(cmp.applyLiveFilter).toBe(false);
    expect(cmp.effectiveIntensity).toBe(0);
  });

  it("atomically resets Vibe effect channels across all 5 Vibes and enforces 540x960 proxy vs 1080x1920 export constants", () => {
    expect(PREVIEW_PROXY_WIDTH).toBe(540);
    expect(PREVIEW_PROXY_HEIGHT).toBe(960);
    expect(PREVIEW_MAX_DPR).toBe(1.0);
    expect(EXPORT_FULL_WIDTH).toBe(1080);
    expect(EXPORT_FULL_HEIGHT).toBe(1920);
    expect(VIBE_CATALOG.map((v) => v.id)).toEqual([
      "chill_intro",
      "bw_drop_reveal",
      "stutter_bass",
      "radial_rgb_drop",
      "multi_glitch_grid",
    ]);

    const tel = {
      bpm: 128,
      introDuration: 5.0,
      dropTime: 5.0,
      clipDurationSec: 15.0,
      dropContrastDb: 8.5,
      hasStrongDrop: true,
      hasStutterIntro: true,
      stutterTimes: [4.4, 4.55, 4.7, 4.85],
      kickCoverageRatio: 0.85,
      energyTimeline: [0.3, 0.4, 0.8],
      preDropEnergy: 0.35,
      postDropEnergy: 0.82,
    };

    const evalForVibe = (id: (typeof VIBE_CATALOG)[number]["id"], t: number) => {
      const recipe = buildArchetypeRecipe(id, tel);
      const tl = buildDualPhotoTimeline({
        durationSec: 15,
        dropTime: 5.0,
        beatTimes: [0.5, 1.0, 5.0, 5.5, 6.0],
        recipe,
        photoCount: 4,
        stutterTimes: tel.stutterTimes,
      });
      return evaluateDualPhotoFrame(tl, t);
    };

    // Switch through all 5 Vibes and back to chill_intro: verify zero uniform leakage
    const sBw = evalForVibe("bw_drop_reveal", 3.0);
    expect(sBw.bwAmount).toBe(1);
    expect(sBw.gridMode).toBe(0);

    const sGrid = evalForVibe("multi_glitch_grid", 5.6);
    expect(sGrid.gridMode).toBeGreaterThan(0.5);
    expect(sGrid.bwAmount).toBe(0);
    expect(sGrid.stutterFlash).toBe(0);

    const sStutter = evalForVibe("stutter_bass", 4.42);
    expect(sStutter.stutterFlash).not.toBe(0);
    expect(sStutter.gridMode).toBe(0);

    const sRgb = evalForVibe("radial_rgb_drop", 5.02);
    expect(sRgb.bwAmount).toBe(0);
    expect(sRgb.gridMode).toBe(0);
    expect(sRgb.stutterFlash).toBe(0);

    const sChill = evalForVibe("chill_intro", 0.3);
    expect(sChill.bwAmount).toBe(0);
    expect(sChill.gridMode).toBe(0);
    expect(sChill.glitchAmount).toBe(0);
    expect(sChill.stutterFlash).toBe(0);
    expect(sChill.lightLeak).toBeGreaterThan(0);
  });

  it("Sprint 1: OBS silence thresholds (-60dB max / -75dB mean) and negative-CTS trimming at 48kHz", () => {
    const silentL = new Float32Array(4800); // all zeros
    const silentR = new Float32Array(4800);
    const quietL = new Float32Array(4800).fill(0.00015); // ~ -76 dBFS
    const quietR = new Float32Array(4800).fill(0.00015);
    const loudL = new Float32Array(4800);
    const loudR = new Float32Array(4800);
    for (let i = 0; i < 4800; i++) {
      const v = 0.25 * Math.sin((2 * Math.PI * 100 * i) / 48000);
      loudL[i] = v;
      loudR[i] = v;
    }
    expect(computeStereoRmsAndPeakDb(silentL, silentR).isSilent).toBe(true);
    expect(computeStereoRmsAndPeakDb(quietL, quietR).isSilent).toBe(true);
    const loudStats = computeStereoRmsAndPeakDb(loudL, loudR);
    expect(loudStats.isSilent).toBe(false);
    expect(loudStats.meanVolumeDb).toBeGreaterThan(-40);

    // Negative CTS chunks (timestampSec = -0.25, duration = 0.5 at 48kHz) should trim leading 0.25s cleanly
    const negChunkL = new Float32Array(24000).fill(0.5);
    const negChunkR = new Float32Array(24000).fill(0.5);
    negChunkL.fill(0.0, 0, 12000); // pre-roll zeros
    negChunkR.fill(0.0, 0, 12000);
    const stitched = stitchAudioChunksToStereo48kPCM([
      { left: negChunkL, right: negChunkR, sampleRate: 48000, timestampSec: -0.25, durationSec: 0.5 },
    ]);
    expect(stitched.sampleRate).toBe(48000);
    expect(stitched.left.length).toBe(12000);
    expect(stitched.left[0]).toBeCloseTo(0.5, 2);
  });
});
