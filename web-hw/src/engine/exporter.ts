import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import { parseCubeLut } from "../gpu/cubeParser";
import { CaptionRenderer } from "../gpu/captionRenderer";
import { WebGL2ColorProcessor } from "../gpu/colorShader";
import { PhotoMotionRenderer } from "../gpu/photoMotionShader";
import { encodePcmToAacLC, ensureMediabunnyAacReady, type AacEncodeOutput } from "./aacUtils";
import { buildGopDecodeRanges, resolveTargetFps } from "./demuxer";
import {
  audioBufferToStereoPCM,
  computeStereoPcmPeak,
  mixStereoAudioPCM,
  renderMixedAudioPCM,
} from "./audioEngine";
import { computeCutTimestamps } from "./beatChoreographer";
import { buildDualPhotoTimeline, evaluateDualPhotoFrame } from "./keyframeTimeline";
import { mixSfxCuesIntoStereoPcm } from "./sfxSynth";
import { evaluateProjectAt } from "./studioTimelineStore";
import {
  seekHtmlVideo,
  selectVideoDecoderConfig,
  withDetachedHtmlVideo,
} from "./videoDecoderFallback";
import type {
  AspectMode,
  DualPhotoExportOptions,
  ExportOptions,
  ExportProgress,
  ExportResult,
  QualityPreset,
} from "./types";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createGpuCanvas(w: number, h: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(w, h);
  }
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function computeOutputDims(
  srcW: number,
  srcH: number,
  aspectMode: AspectMode,
  quality: QualityPreset
): { width: number; height: number } {
  if (aspectMode === "9_16_tiktok" || aspectMode === "9_16_blur_bg") {
    return quality === "1080p_original" ? { width: 1080, height: 1920 } : { width: 720, height: 1280 };
  }
  if (quality === "1080p_original") {
    return { width: Math.max(2, srcW & ~1), height: Math.max(2, srcH & ~1) };
  }
  const maxSide = 720;
  if (srcW >= srcH) {
    if (srcH <= maxSide) return { width: Math.max(2, srcW & ~1), height: Math.max(2, srcH & ~1) };
    const h = maxSide & ~1;
    const w = Math.max(2, Math.round((srcW * h) / srcH) & ~1);
    return { width: w, height: h };
  }
  if (srcW <= maxSide) return { width: Math.max(2, srcW & ~1), height: Math.max(2, srcH & ~1) };
  const w = maxSide & ~1;
  const h = Math.max(2, Math.round((srcH * w) / srcW) & ~1);
  return { width: w, height: h };
}

async function selectVideoEncoderConfig(
  width: number,
  height: number,
  fps: number,
  bitrate: number
): Promise<{ config: VideoEncoderConfig; codecLabel: string }> {
  const codecs = [
    "avc1.64002a",
    "avc1.4d002a",
    "avc1.4d0032",
    "avc1.640028",
    "avc1.4d0029",
    "avc1.42001f",
  ];
  const accelModes: HardwareAcceleration[] = ["prefer-hardware", "no-preference"];

  for (const hardwareAcceleration of accelModes) {
    for (const codec of codecs) {
      const cfg: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration,
        avc: { format: "avc" },
      };
      try {
        const res = await VideoEncoder.isConfigSupported(cfg);
        if (res.supported) {
          return { config: res.config || cfg, codecLabel: `${codec} (${hardwareAcceleration})` };
        }
      } catch {
        continue;
      }
    }
  }
  throw new Error("Trình duyệt không hỗ trợ VideoEncoder H.264 (hãy dùng Safari 16+ hoặc Chrome).");
}

function finalizeMuxedMp4Result(opts: {
  muxer: Muxer<ArrayBufferTarget>;
  aacOut: AacEncodeOutput | null;
  totalOutDurSec: number;
  outW: number;
  outH: number;
  targetFps: number;
  codecLabel: string;
  wallStart: number;
  onProgress?: (p: ExportProgress) => void;
}): ExportResult {
  const { muxer, aacOut, totalOutDurSec, outW, outH, targetFps, codecLabel, wallStart, onProgress } = opts;

  if (aacOut && aacOut.packets.length > 0) {
    onProgress?.({ percent: 90, speedX: 0, message: `Đang đóng gói ${aacOut.engineLabel}...` });
    const firstMeta: EncodedAudioChunkMetadata = {
      decoderConfig: {
        codec: "mp4a.40.2",
        sampleRate: aacOut.sampleRate,
        numberOfChannels: aacOut.numberOfChannels,
        description: aacOut.description,
      },
    };
    for (let i = 0; i < aacOut.packets.length; i++) {
      const pkt = aacOut.packets[i];
      muxer.addAudioChunkRaw(
        pkt.data,
        "key",
        pkt.timestampUs,
        pkt.durationUs,
        i === 0 ? firstMeta : undefined
      );
    }
  }

  onProgress?.({ percent: 97, speedX: 0, message: "Đang đóng gói MP4 (FastStart)..." });
  muxer.finalize();
  const { buffer } = muxer.target;
  const blob = new Blob([buffer], { type: "video/mp4" });
  const elapsedSec = Math.max(0.05, (performance.now() - wallStart) / 1000);
  onProgress?.({
    percent: 100,
    speedX: Number((totalOutDurSec / elapsedSec).toFixed(2)),
    message: "Xuất MP4 phần cứng hoàn tất!",
  });

  return {
    blob,
    durationSec: totalOutDurSec,
    width: outW,
    height: outH,
    fps: targetFps,
    videoCodec: codecLabel,
    audioCodec: aacOut ? "aac" : "none",
    audioEngineLabel: aacOut ? aacOut.engineLabel : "Không có tiếng",
    audioPacketCount: aacOut ? aacOut.packets.length : 0,
  };
}

function computeImpactProgressAt(outSec: number, cutTimestamps: number[]): number {
  const win = 0.15;
  for (let i = cutTimestamps.length - 1; i >= 0; i--) {
    const dt = outSec - cutTimestamps[i];
    if (dt >= 0 && dt <= win) {
      return dt / win;
    }
  }
  return 0;
}

export function canUseWebCodecsGpuExport(): boolean {
  if (
    typeof VideoDecoder === "undefined" ||
    typeof VideoEncoder === "undefined" ||
    typeof VideoFrame === "undefined"
  ) {
    return false;
  }
  try {
    if (typeof OffscreenCanvas !== "undefined") {
      const c = new OffscreenCanvas(4, 4);
      if (c.getContext("webgl2")) return true;
    }
    if (typeof document !== "undefined") {
      const c = document.createElement("canvas");
      if (c.getContext("webgl2")) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function exportHardwareMp4(opts: ExportOptions): Promise<ExportResult> {
  const { track, keepSegments, signal, onProgress } = opts;
  if (
    typeof VideoDecoder === "undefined" ||
    typeof VideoEncoder === "undefined" ||
    typeof VideoFrame === "undefined"
  ) {
    throw new Error("Trình duyệt không hỗ trợ WebCodecs. Vui lòng mở bằng Safari hoặc Chrome.");
  }
  if (!keepSegments.length) {
    throw new Error("Không có đoạn gameplay sạch nào để xuất.");
  }

  const wallStart = performance.now();
  const targetFps = resolveTargetFps(track.fps);
  const frameStepUs = Math.round(1_000_000 / targetFps);
  const { width: outW, height: outH } = computeOutputDims(
    track.width,
    track.height,
    opts.aspectMode,
    opts.quality
  );
  const bitrate = opts.quality === "1080p_original" ? 8_000_000 : 4_200_000;

  if (opts.expectMusicAudio && opts.musicVolume > 0.001 && !opts.musicAudio) {
    throw new Error(
      "Nhạc nền chưa giải mã xong hoặc bị lỗi. Vui lòng chọn lại file nhạc trước khi lưu video!"
    );
  }
  const hasAnyAudio = Boolean(
    (opts.gameAudio && opts.gameVolume > 0.001) || (opts.musicAudio && opts.musicVolume > 0.001)
  );
  const { config: vEncConfig, codecLabel } = await selectVideoEncoderConfig(outW, outH, targetFps, bitrate);

  let aacOut: AacEncodeOutput | null = null;
  if (hasAnyAudio) {
    onProgress?.({ percent: 2, speedX: 0, message: "Đang trộn PCM 48kHz chống NaN..." });
    await ensureMediabunnyAacReady(Boolean(opts.forceFallbackAudio));
    const inputMusicPeak =
      opts.musicAudio && opts.musicVolume > 0.001
        ? computeStereoPcmPeak(audioBufferToStereoPCM(opts.musicAudio))
        : 0;
    const mixedPcm = await renderMixedAudioPCM({
      keepSegments,
      gameAudio: opts.gameAudio,
      musicAudio: opts.musicAudio,
      musicStartSec: opts.musicStartSec,
      respectExactMusicStart: opts.respectExactMusicStart ?? opts.musicStartMode === "manual",
      gameVolume: opts.gameVolume,
      musicVolume: opts.musicVolume,
      gameAudioOffsetMs: opts.gameAudioOffsetMs,
      loopShortMusic: opts.loopShortMusic ?? true,
      targetSampleRate: 48000,
    });
    if (signal?.aborted) throw new Error("Đã hủy xuất video.");
    if (inputMusicPeak > 1e-4 && (!mixedPcm || computeStereoPcmPeak(mixedPcm) <= 1e-4)) {
      throw new Error(
        "Lỗi trộn âm thanh: tín hiệu nhạc đầu ra bị câm (0 dB). Vui lòng kiểm tra đoạn vào nhạc hoặc chọn lại file nhạc."
      );
    }
    if (mixedPcm && mixedPcm.left.length > 0) {
      onProgress?.({ percent: 4, speedX: 0, message: "Đang nén âm thanh AAC-LC (Safari/Android/PC)..." });
      aacOut = await encodePcmToAacLC(mixedPcm, signal, {
        forceFallbackAudio: opts.forceFallbackAudio,
      });
    }
    if (!aacOut || aacOut.packets.length === 0) {
      throw new Error("Lỗi mã hóa âm thanh: Track AAC tạo ra 0 gói audio. Hủy xuất để chống mất tiếng!");
    }
  }

  if (signal?.aborted) throw new Error("Đã hủy xuất video.");

  const segTargetStartUs: number[] = [];
  let accumUs = 0;
  for (const s of keepSegments) {
    segTargetStartUs.push(accumUs);
    accumUs += Math.max(frameStepUs, Math.round((s.end - s.start) * 1_000_000));
  }
  const totalOutDurSec = accumUs / 1_000_000;
  const cutTimestamps = opts.cutTimestamps ?? computeCutTimestamps(keepSegments);
  const impactMode = opts.impactMode ?? "none";

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: "avc", width: outW, height: outH, frameRate: targetFps },
    audio: aacOut
      ? {
          codec: "aac",
          numberOfChannels: aacOut.numberOfChannels,
          sampleRate: aacOut.sampleRate,
        }
      : undefined,
    fastStart: "in-memory",
    firstTimestampBehavior: "offset",
  });

  const gpuCanvas = createGpuCanvas(outW, outH);
  const gpu = new WebGL2ColorProcessor(gpuCanvas);
  gpu.resize(outW, outH);
  if (opts.colorFilter === "custom_cube" && opts.customLutContent) {
    gpu.setCustomCubeLut(parseCubeLut(opts.customLutContent));
  }

  let encError: Error | null = null;
  const videoEncoder = new VideoEncoder({
    output(chunk, meta) {
      muxer.addVideoChunk(chunk, meta);
    },
    error(err) {
      encError = new Error(`Lỗi VideoEncoder phần cứng: ${err.message}`);
    },
  });
  videoEncoder.configure(vEncConfig);

  let segIdx = 0;
  let lastEncodedTsUs = -frameStepUs;
  let lastGridUs = -frameStepUs;
  let frameCount = 0;
  const downsampleActive = track.fps > targetFps * 1.15;

  const decSel =
    track.decodeMode === "html_video" || track.samples.length === 0
      ? null
      : await selectVideoDecoderConfig(track);

  let videoDecoder: VideoDecoder | null = null;
  try {
    if (!decSel) {
      // Tier 3 HTMLVideoElement fallback decode + WebGL2 + VideoEncoder
      let outTsUs = 0;
      const stepSec = 1 / targetFps;
      const totalOutSteps = keepSegments.reduce(
        (acc, seg) => acc + Math.max(1, Math.round(Math.max(0.05, seg.end - seg.start) * targetFps)),
        0
      );
      let doneSteps = 0;

      await withDetachedHtmlVideo(track.file, async (video) => {
        for (const seg of keepSegments) {
          const segDur = Math.max(0.05, seg.end - seg.start);
          const steps = Math.max(1, Math.round(segDur * targetFps));
          for (let f = 0; f < steps; f++) {
            if (signal?.aborted) throw new Error("Đã hủy xuất video.");
            if (encError) throw encError;
            while (videoEncoder.encodeQueueSize > 4) {
              if (signal?.aborted) throw new Error("Đã hủy xuất video.");
              if (encError) throw encError;
              await sleep(5);
            }

            const srcTime = Math.min(seg.end - 0.004, seg.start + f * stepSec);
            await seekHtmlVideo(video, srcTime);

            const impProg =
              impactMode !== "none" ? computeImpactProgressAt(outTsUs / 1_000_000, cutTimestamps) : 0;

            gpu.render(video, track.width, track.height, {
              preset: opts.colorFilter,
              intensity: opts.colorIntensity,
              aspectMode: opts.aspectMode,
              flipSourceY: true,
              impactMode,
              impactProgress: impProg,
              panX: opts.panX ?? 0,
            });

            const outFrame = new VideoFrame(gpuCanvas, {
              timestamp: outTsUs,
              duration: frameStepUs,
            });
            try {
              const keyFrame = frameCount % (targetFps * 2) === 0;
              videoEncoder.encode(outFrame, { keyFrame });
              frameCount++;
            } finally {
              outFrame.close();
            }

            outTsUs += frameStepUs;
            doneSteps++;
            if (onProgress && doneSteps % 10 === 0) {
              const pct = 5 + Math.min(80, (doneSteps / Math.max(1, totalOutSteps)) * 80);
              const elapsedSec = Math.max(0.05, (performance.now() - wallStart) / 1000);
              const outSecDone = outTsUs / 1_000_000;
              onProgress({
                percent: pct,
                speedX: Number((outSecDone / elapsedSec).toFixed(2)),
                message: `Đang render GPU (HTMLVideo ${pct.toFixed(0)}%)...`,
              });
            }
          }
        }
      });

      await videoEncoder.flush();
      if (encError) throw encError;

      return finalizeMuxedMp4Result({
        muxer,
        aacOut,
        totalOutDurSec,
        outW,
        outH,
        targetFps,
        codecLabel,
        wallStart,
        onProgress,
      });
    }

    videoDecoder = new VideoDecoder({
      output(frame: VideoFrame) {
        try {
          if (signal?.aborted || encError) return;
          const tsUs = frame.timestamp ?? 0;
          while (segIdx < keepSegments.length && tsUs > keepSegments[segIdx].end * 1_000_000 + 8_000) {
            segIdx++;
          }
          if (segIdx >= keepSegments.length) return;

          const seg = keepSegments[segIdx];
          const segStartUs = seg.start * 1_000_000;
          if (tsUs < segStartUs - 8_000) return;

          const localUs = Math.max(0, tsUs - segStartUs);
          let outTsUs = segTargetStartUs[segIdx] + Math.round(localUs);
          if (downsampleActive && outTsUs < lastGridUs + frameStepUs * 0.75) {
            return;
          }
          lastGridUs = outTsUs;
          outTsUs = Math.max(lastEncodedTsUs + 1000, outTsUs);
          lastEncodedTsUs = outTsUs;

          const impProg =
            impactMode !== "none" ? computeImpactProgressAt(outTsUs / 1_000_000, cutTimestamps) : 0;

          gpu.render(frame, track.width, track.height, {
            preset: opts.colorFilter,
            intensity: opts.colorIntensity,
            aspectMode: opts.aspectMode,
            flipSourceY: true,
            impactMode,
            impactProgress: impProg,
            panX: opts.panX ?? 0,
          });

          const outFrame = new VideoFrame(gpuCanvas, {
            timestamp: outTsUs,
            duration: frameStepUs,
          });
          try {
            const keyFrame = frameCount % (targetFps * 2) === 0;
            videoEncoder.encode(outFrame, { keyFrame });
            frameCount++;
          } finally {
            outFrame.close();
          }
        } catch (err) {
          encError =
            err instanceof Error
              ? err
              : new Error(`Lỗi xử lý khung hình WebGL2: ${String(err)}`);
        } finally {
          frame.close();
        }
      },
      error(err) {
        encError = new Error(`Lỗi VideoDecoder phần cứng: ${err.message}`);
      },
    });
    videoDecoder.configure(decSel.config);

    const gopRanges = buildGopDecodeRanges(track.samples, keepSegments);
    const totalSamplesToFeed = gopRanges.reduce((a, r) => a + (r.endIdx - r.startIdx + 1), 0);
    let fed = 0;

    for (const range of gopRanges) {
      for (let i = range.startIdx; i <= range.endIdx; i++) {
        if (signal?.aborted) throw new Error("Đã hủy xuất video.");
        if (encError) throw encError;

        while (videoEncoder.encodeQueueSize > 4 || videoDecoder.decodeQueueSize > 6) {
          if (signal?.aborted) throw new Error("Đã hủy xuất video.");
          if (encError) throw encError;
          await sleep(5);
        }

        const s = track.samples[i];
        videoDecoder.decode(
          new EncodedVideoChunk({
            type: s.isKeyframe ? "key" : "delta",
            timestamp: s.timestampUs,
            duration: s.durationUs,
            data: s.data,
          })
        );
        fed++;
        if (onProgress && fed % 20 === 0) {
          const pct = 5 + Math.min(80, (fed / Math.max(1, totalSamplesToFeed)) * 80);
          const elapsedSec = Math.max(0.05, (performance.now() - wallStart) / 1000);
          const outSecDone = Math.max(0, lastEncodedTsUs / 1_000_000);
          onProgress({
            percent: pct,
            speedX: Number((outSecDone / elapsedSec).toFixed(2)),
            message: `Đang render GPU (${pct.toFixed(0)}%)...`,
          });
        }
      }
    }

    await videoDecoder.flush();
    await videoEncoder.flush();
    if (encError) throw encError;

    return finalizeMuxedMp4Result({
      muxer,
      aacOut,
      totalOutDurSec,
      outW,
      outH,
      targetFps,
      codecLabel,
      wallStart,
      onProgress,
    });
  } finally {
    if (videoDecoder && videoDecoder.state !== "closed") videoDecoder.close();
    if (videoEncoder.state !== "closed") videoEncoder.close();
    gpu.dispose();
  }
}

export async function exportDualPhotoVideo(opts: DualPhotoExportOptions): Promise<ExportResult> {
  if (typeof VideoEncoder === "undefined") {
    throw new Error("Trình duyệt không hỗ trợ VideoEncoder WebCodecs.");
  }
  const { signal, onProgress } = opts;
  const wallStart = performance.now();
  const is1080 = opts.quality === "1080p60";
  const outW = is1080 ? 1080 : 720;
  const outH = is1080 ? 1920 : 1280;
  const targetFps = is1080 ? 60 : 30;
  const bitrate = is1080 ? 9_500_000 : 4_500_000;
  const frameStepUs = Math.round(1_000_000 / targetFps);
  const durationSec = Math.min(60, Math.max(1.0, opts.durationSec));
  const totalFrames = Math.max(targetFps, Math.round(durationSec * targetFps));

  const { config: vEncConfig, codecLabel } = await selectVideoEncoderConfig(outW, outH, targetFps, bitrate);

  if (opts.expectMusicAudio && opts.musicVolume > 0.001 && !opts.musicAudio) {
    throw new Error(
      "Nhạc nền chưa giải mã xong hoặc bị lỗi. Vui lòng chọn lại file nhạc trước khi lưu video!"
    );
  }
  let aacOut: AacEncodeOutput | null = null;
  const hasMusicAudio = Boolean(opts.musicAudio && opts.musicVolume > 0.001);
  if (hasMusicAudio && opts.musicAudio) {
    onProgress?.({ percent: 3, speedX: 0, message: "Đang trộn nhạc nền 48kHz..." });
    await ensureMediabunnyAacReady(Boolean(opts.forceFallbackAudio));
    const musicPCM = audioBufferToStereoPCM(opts.musicAudio);
    const inputMusicPeak = computeStereoPcmPeak(musicPCM);
    const mixed = mixStereoAudioPCM({
      keepSegments: [{ start: 0, end: durationSec, label: "clean" }],
      gamePCM: null,
      musicPCM,
      musicStartSec: opts.musicStartSec,
      gameVolume: 0,
      musicVolume: opts.musicVolume,
      gameAudioOffsetMs: 0,
      loopShortMusic: opts.loopShortMusic,
      respectExactMusicStart: true,
      fadeInSec: 0.08,
      fadeOutSec: 0.50,
      targetSampleRate: 48000,
    });
    if (inputMusicPeak > 1e-4 && (!mixed || computeStereoPcmPeak(mixed) <= 1e-4)) {
      throw new Error(
        "Lỗi trộn âm thanh: tín hiệu nhạc đầu ra bị câm (0 dB). Vui lòng kiểm tra đoạn vào nhạc hoặc chọn lại file nhạc."
      );
    }
    if (mixed && opts.studioProject && opts.studioProject.sfxBlocks.length > 0) {
      mixSfxCuesIntoStereoPcm(
        mixed,
        opts.studioProject.sfxBlocks.map((b) => ({
          sfxId: b.sfxId,
          startSec: b.startSec,
          volume: b.volume,
        }))
      );
    }
    if (signal?.aborted) throw new Error("Đã hủy xuất video.");
    if (mixed && mixed.left.length > 0) {
      onProgress?.({ percent: 6, speedX: 0, message: "Đang nén âm thanh AAC-LC..." });
      aacOut = await encodePcmToAacLC(mixed, signal, {
        forceFallbackAudio: opts.forceFallbackAudio,
      });
    }
    if (!aacOut || aacOut.packets.length === 0) {
      throw new Error("Lỗi mã hóa âm thanh: Track AAC tạo ra 0 gói audio. Hủy xuất để chống mất tiếng!");
    }
  }
  if (signal?.aborted) throw new Error("Đã hủy xuất video.");

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: "avc", width: outW, height: outH, frameRate: targetFps },
    audio: aacOut
      ? {
          codec: "aac",
          numberOfChannels: aacOut.numberOfChannels,
          sampleRate: aacOut.sampleRate,
        }
      : undefined,
    fastStart: "in-memory",
    firstTimestampBehavior: "offset",
  });

  const gpuCanvas = createGpuCanvas(outW, outH);
  const gpu = new PhotoMotionRenderer(gpuCanvas);
  gpu.resize(outW, outH);
  const allPhotos = [opts.topImage, opts.bottomImage, ...(opts.extraImages ?? []).slice(0, 3)];
  allPhotos.forEach((bmp, i) => gpu.setPhotoImage(i, bmp, bmp.width, bmp.height));
  if (opts.colorFilter === "custom_cube" && opts.customLutContent) {
    gpu.setCustomCubeLut(parseCubeLut(opts.customLutContent));
  }

  const capEnabled = Boolean(opts.captions && opts.captions.length > 0 && opts.fxToggles?.caption !== false);
  const capRenderer = capEnabled ? new CaptionRenderer(outW, outH) : null;
  if (!capRenderer) {
    gpu.setCaptionCanvas(null);
  }

  const timeline = buildDualPhotoTimeline({
    durationSec,
    dropTime: opts.dropTime,
    beatTimes: opts.beatTimes,
    photo1KeyTimes: opts.photo1KeyTimes,
    photo2BeatTimes: opts.photo2BeatTimes,
    motionGridTimes: opts.motionGridTimes,
    kickTimes: opts.kickTimes,
    bpm: opts.bpm,
    pulseStrength: opts.pulseStrength ?? "medium",
    flashIntensity: opts.flashIntensity ?? 1.0,
    photo2KeepOriginalColor: opts.photo2KeepOriginalColor ?? true,
    photo2SmoothTilt: opts.photo2SmoothTilt ?? true,
    vignetteEnabled: opts.vignetteEnabled ?? true,
    transitionStyle: opts.transitionStyle ?? "double_flash",
    photo1MotionStrength: opts.photo1MotionStrength ?? "medium",
    recipe: opts.recipe,
    photoCount: opts.photoCount,
    stutterTimes: opts.stutterTimes,
    fxToggles: opts.fxToggles,
  });

  let encError: Error | null = null;
  const videoEncoder = new VideoEncoder({
    output(chunk, meta) {
      muxer.addVideoChunk(chunk, meta);
    },
    error(err) {
      encError = new Error(`Lỗi VideoEncoder 2 Ảnh: ${err.message}`);
    },
  });
  videoEncoder.configure(vEncConfig);

  try {
    for (let f = 0; f < totalFrames; f++) {
      if (signal?.aborted) throw new Error("Đã hủy xuất video.");
      if (encError) throw encError;

      while (videoEncoder.encodeQueueSize > 4) {
        if (signal?.aborted) throw new Error("Đã hủy xuất video.");
        if (encError) throw encError;
        await sleep(5);
      }

      const tSec = f / targetFps;
      const evaluated = opts.studioProject ? evaluateProjectAt(opts.studioProject, tSec) : null;
      const frameState = evaluated ? evaluated.frameState : evaluateDualPhotoFrame(timeline, tSec);
      const activeCaptions =
        evaluated && evaluated.captions.length > 0 ? evaluated.captions : opts.captions;
      if (capRenderer && activeCaptions) {
        if (capRenderer.draw(activeCaptions, tSec, true)) {
          gpu.setCaptionCanvas(capRenderer.canvas);
        }
      }
      gpu.renderFrame({
        topTransform: opts.topTransform,
        bottomTransform: opts.bottomTransform,
        frameState,
        preset: evaluated ? evaluated.colorFilter : opts.colorFilter,
        intensity: evaluated ? evaluated.colorIntensity : opts.colorIntensity,
      });

      const tsUs = Math.round(tSec * 1_000_000);
      const outFrame = new VideoFrame(gpuCanvas, {
        timestamp: tsUs,
        duration: frameStepUs,
      });
      try {
        videoEncoder.encode(outFrame, { keyFrame: f % (targetFps * 2) === 0 });
      } finally {
        outFrame.close();
      }

      if (onProgress && f % 12 === 0) {
        const pct = 8 + Math.min(80, ((f + 1) / totalFrames) * 80);
        const elapsedSec = Math.max(0.05, (performance.now() - wallStart) / 1000);
        onProgress({
          percent: pct,
          speedX: Number((tSec / elapsedSec).toFixed(2)),
          message: `Đang render 2 Ảnh Theo Nhịp (${pct.toFixed(0)}%)...`,
        });
      }
    }

    await videoEncoder.flush();
    if (encError) throw encError;

    return finalizeMuxedMp4Result({
      muxer,
      aacOut,
      totalOutDurSec: durationSec,
      outW,
      outH,
      targetFps,
      codecLabel,
      wallStart,
      onProgress,
    });
  } finally {
    if (videoEncoder.state !== "closed") videoEncoder.close();
    gpu.dispose();
  }
}
