import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import { parseCubeLut } from "../gpu/cubeParser";
import { WebGL2ColorProcessor } from "../gpu/colorShader";
import { buildGopDecodeRanges, resolveTargetFps } from "./demuxer";
import { renderMixedAudioPCM, sanitizeSample } from "./audioEngine";
import type { AspectMode, ExportOptions, ExportResult, QualityPreset } from "./types";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeOutputDims(
  srcW: number,
  srcH: number,
  aspectMode: AspectMode,
  quality: QualityPreset
): { width: number; height: number } {
  if (aspectMode === "9_16_tiktok") {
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
  const codecs = ["avc1.4d002a", "avc1.4d0029", "avc1.640028", "avc1.42001f"];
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

async function selectAudioEncoderConfig(hasAudioData: boolean): Promise<{
  muxerCodec: "aac" | "opus" | null;
  config: AudioEncoderConfig | null;
  warning?: string;
}> {
  if (!hasAudioData || typeof AudioEncoder === "undefined") {
    return {
      muxerCodec: null,
      config: null,
      warning: hasAudioData ? "Trình duyệt thiếu AudioEncoder WebCodecs, đã xuất bản không tiếng." : undefined,
    };
  }

  const aacCandidates: AudioEncoderConfig[] = [
    { codec: "mp4a.40.2", sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000 },
    { codec: "mp4a.40.2", sampleRate: 48000, numberOfChannels: 2, bitrate: 128_000 },
    { codec: "mp4a.40.2", sampleRate: 44100, numberOfChannels: 2, bitrate: 128_000 },
    { codec: "mp4a.40.2", sampleRate: 48000, numberOfChannels: 1, bitrate: 96_000 },
    { codec: "mp4a.40.2", sampleRate: 44100, numberOfChannels: 1, bitrate: 96_000 },
  ];
  for (const cfg of aacCandidates) {
    try {
      const res = await AudioEncoder.isConfigSupported(cfg);
      if (res.supported) return { muxerCodec: "aac", config: res.config || cfg };
    } catch {
      continue;
    }
  }

  const opusCfg: AudioEncoderConfig = {
    codec: "opus",
    sampleRate: 48000,
    numberOfChannels: 2,
    bitrate: 128_000,
  };
  try {
    const res = await AudioEncoder.isConfigSupported(opusCfg);
    if (res.supported) {
      return {
        muxerCodec: "opus",
        config: res.config || opusCfg,
        warning: "Trình duyệt không hỗ trợ encode AAC -> tự chuyển sang Opus tương thích MP4.",
      };
    }
  } catch {}

  throw new Error(
    "Trình duyệt không hỗ trợ mã hóa âm thanh AAC/Opus qua WebCodecs (hãy mở bằng Safari iOS 16+ hoặc Chrome)."
  );
}

export async function exportHardwareMp4(opts: ExportOptions): Promise<ExportResult> {
  const { track, keepSegments, signal, onProgress } = opts;
  if (typeof VideoDecoder === "undefined" || typeof VideoEncoder === "undefined") {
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

  const hasAnyAudio = Boolean(
    (opts.gameAudio && opts.gameVolume > 0.001) || (opts.musicAudio && opts.musicVolume > 0.001)
  );
  const { config: vEncConfig, codecLabel } = await selectVideoEncoderConfig(outW, outH, targetFps, bitrate);
  const aChoice = await selectAudioEncoderConfig(hasAnyAudio);
  const targetSr = aChoice.config?.sampleRate || 48000;

  onProgress?.({ percent: 2, speedX: 0, message: `Đang trộn âm thanh ${targetSr}Hz chống NaN...` });
  const mixedPcm = hasAnyAudio
    ? await renderMixedAudioPCM({
        keepSegments,
        gameAudio: opts.gameAudio,
        musicAudio: opts.musicAudio,
        musicStartSec: opts.musicStartSec,
        gameVolume: opts.gameVolume,
        musicVolume: opts.musicVolume,
        gameAudioOffsetMs: opts.gameAudioOffsetMs,
        loopShortMusic: opts.loopShortMusic ?? true,
        targetSampleRate: targetSr,
      })
    : null;

  if (signal?.aborted) throw new Error("Đã hủy xuất video.");

  // Precompute target start timestamps for continuous 1.0x linear cut
  const segTargetStartUs: number[] = [];
  let accumUs = 0;
  for (const s of keepSegments) {
    segTargetStartUs.push(accumUs);
    accumUs += Math.max(frameStepUs, Math.round((s.end - s.start) * 1_000_000));
  }
  const totalOutDurSec = accumUs / 1_000_000;

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: "avc", width: outW, height: outH, frameRate: targetFps },
    audio: aChoice.muxerCodec && aChoice.config
      ? {
          codec: aChoice.muxerCodec,
          numberOfChannels: aChoice.config.numberOfChannels,
          sampleRate: aChoice.config.sampleRate,
        }
      : undefined,
    fastStart: "in-memory",
    firstTimestampBehavior: "offset",
  });

  // GPU WebGL2 offscreen processor
  const gpuCanvas =
    typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(outW, outH)
      : (() => {
          const c = document.createElement("canvas");
          c.width = outW;
          c.height = outH;
          return c;
        })();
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

  let audioEncoder: AudioEncoder | null = null;
  let audioEncError: Error | null = null;
  let audioChunksOut = 0;
  if (aChoice.config && mixedPcm) {
    audioEncoder = new AudioEncoder({
      output(chunk, meta) {
        audioChunksOut++;
        muxer.addAudioChunk(chunk, meta);
      },
      error(err) {
        audioEncError = new Error(`Lỗi AudioEncoder (${aChoice.muxerCodec}): ${err.message}`);
      },
    });
    audioEncoder.configure(aChoice.config);
  }

  let segIdx = 0;
  let lastEncodedTsUs = -frameStepUs;
  let lastGridUs = -frameStepUs;
  let frameCount = 0;
  const downsampleActive = track.fps > targetFps * 1.15;

  const decBaseCfg: VideoDecoderConfig = {
    codec: track.codec,
    codedWidth: track.width,
    codedHeight: track.height,
    description: track.description,
    hardwareAcceleration: "prefer-hardware",
  };
  const decSup = await VideoDecoder.isConfigSupported(decBaseCfg).catch(() => ({ supported: false }));
  const decCfg = decSup.supported
    ? decBaseCfg
    : { ...decBaseCfg, hardwareAcceleration: "no-preference" as HardwareAcceleration };

  const videoDecoder = new VideoDecoder({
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

        gpu.render(frame, track.width, track.height, {
          preset: opts.colorFilter,
          intensity: opts.colorIntensity,
          aspectMode: opts.aspectMode,
          flipSourceY: true,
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
      } finally {
        frame.close();
      }
    },
    error(err) {
      encError = new Error(`Lỗi VideoDecoder phần cứng: ${err.message}`);
    },
  });
  videoDecoder.configure(decCfg);

  try {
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

    // Encode mixed audio track with strict finite PCM guard & non-decreasing microsecond timestamps
    if (mixedPcm && audioEncoder && aChoice.config) {
      onProgress?.({ percent: 88, speedX: 0, message: "Đang mã hóa âm thanh AAC..." });
      const chCount = aChoice.config.numberOfChannels === 1 ? 1 : 2;
      const totalSamples = mixedPcm.left.length;
      const chunkFrames = 1024;
      let lastAudioTsUs = -1;

      for (let off = 0; off < totalSamples; off += chunkFrames) {
        if (signal?.aborted) throw new Error("Đã hủy xuất video.");
        if (encError) throw encError;
        if (audioEncError) throw audioEncError;
        while (audioEncoder.encodeQueueSize > 8) {
          if (audioEncError) throw audioEncError;
          await sleep(5);
        }

        const count = Math.min(chunkFrames, totalSamples - off);
        if (count <= 0) break;

        const planar = new Float32Array(count * chCount);
        if (chCount === 2) {
          for (let i = 0; i < count; i++) {
            const idx = off + i;
            planar[i] = idx < totalSamples ? sanitizeSample(mixedPcm.left[idx]) : 0;
            planar[count + i] = idx < totalSamples ? sanitizeSample(mixedPcm.right[idx]) : 0;
          }
        } else {
          for (let i = 0; i < count; i++) {
            const idx = off + i;
            const m = idx < totalSamples ? 0.5 * (mixedPcm.left[idx] + mixedPcm.right[idx]) : 0;
            planar[i] = sanitizeSample(m);
          }
        }

        const tsUs = Math.max(lastAudioTsUs + 1, Math.round((off / targetSr) * 1_000_000));
        lastAudioTsUs = tsUs;

        const audioData = new AudioData({
          format: "f32-planar",
          sampleRate: targetSr,
          numberOfChannels: chCount,
          numberOfFrames: count,
          timestamp: tsUs,
          data: planar,
        });
        try {
          audioEncoder.encode(audioData);
        } finally {
          audioData.close();
        }
      }
      await audioEncoder.flush();
      if (encError) throw encError;
      if (audioEncError) throw audioEncError;
      if (totalSamples > 0 && audioChunksOut === 0) {
        throw new Error("AudioEncoder không sinh được chunk âm thanh nào sau flush() (nguy cơ mất tiếng).");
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
      audioCodec: aChoice.muxerCodec || "none",
      warning: aChoice.warning,
    };
  } finally {
    if (videoDecoder.state !== "closed") videoDecoder.close();
    if (videoEncoder.state !== "closed") videoEncoder.close();
    if (audioEncoder && audioEncoder.state !== "closed") audioEncoder.close();
    gpu.dispose();
  }
}
