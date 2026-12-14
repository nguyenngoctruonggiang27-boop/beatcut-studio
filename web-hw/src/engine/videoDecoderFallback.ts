import { demuxMp4File } from "./demuxer";
import type { DemuxedVideoTrack } from "./types";

export interface ProbeResult {
  ok: boolean;
  error?: string;
}

export interface HtmlVideoProbeResult {
  ok: boolean;
  width: number;
  height: number;
  durationSec: number;
  error?: string;
}

export interface VideoFallbackDeps {
  demux: (file: File, onProgress?: (pct: number, msg: string) => void) => Promise<DemuxedVideoTrack>;
  probeWebCodecs: (track: DemuxedVideoTrack, accel: HardwareAcceleration) => Promise<ProbeResult>;
  probeHtmlVideo: (file: File) => Promise<HtmlVideoProbeResult>;
  normalizeFfmpeg: (
    file: File,
    detectedCodec: string,
    onProgress?: (pct: number, msg: string) => void
  ) => Promise<File>;
}

/**
 * Select best supported VideoDecoder config for a DemuxedVideoTrack.
 * Honors explicit tier choice if already probed (`preferredHardwareAcceleration`),
 * otherwise tries `no-preference` (Tier 1) then `prefer-software` (Tier 2).
 */
export async function selectVideoDecoderConfig(
  track: DemuxedVideoTrack
): Promise<{ config: VideoDecoderConfig; tier: 1 | 2 } | null> {
  if (typeof VideoDecoder === "undefined") return null;

  const base: Omit<VideoDecoderConfig, "hardwareAcceleration"> = {
    codec: track.codec,
    codedWidth: track.width,
    codedHeight: track.height,
    description: track.description,
  };

  const candidates: { accel: HardwareAcceleration; tier: 1 | 2 }[] =
    track.preferredHardwareAcceleration === "prefer-software"
      ? [
          { accel: "prefer-software", tier: 2 },
          { accel: "no-preference", tier: 1 },
        ]
      : [
          { accel: "no-preference", tier: 1 },
          { accel: "prefer-software", tier: 2 },
        ];

  for (const c of candidates) {
    const cfg: VideoDecoderConfig = { ...base, hardwareAcceleration: c.accel };
    try {
      const sup = await VideoDecoder.isConfigSupported(cfg);
      if (sup.supported) {
        return { config: cfg, tier: c.tier };
      }
    } catch {
      // Try next tier
    }
  }
  return null;
}

/**
 * Actually test-decode 1 keyframe via WebCodecs to catch driver/emulator quirks
 * where `isConfigSupported` returns true but `decode()` / `flush()` throws.
 */
export async function probeWebCodecsDecode(
  track: DemuxedVideoTrack,
  hardwareAcceleration: HardwareAcceleration
): Promise<ProbeResult> {
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
    return { ok: false, error: "Trình duyệt không có WebCodecs VideoDecoder" };
  }
  if (!track.samples.length) {
    return { ok: false, error: "Không có sample video để giải mã thử" };
  }

  const config: VideoDecoderConfig = {
    codec: track.codec,
    codedWidth: track.width,
    codedHeight: track.height,
    description: track.description,
    hardwareAcceleration,
  };

  try {
    const sup = await VideoDecoder.isConfigSupported(config);
    if (!sup.supported) {
      return {
        ok: false,
        error: `isConfigSupported(${track.codec}, ${hardwareAcceleration}) = false`,
      };
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }

  const keySample = track.samples.find((s) => s.isKeyframe) ?? track.samples[0];
  let decodedFrames = 0;
  let decodeErrorMsg = "";
  let decoder: VideoDecoder | null = null;

  try {
    decoder = new VideoDecoder({
      output(frame: VideoFrame) {
        decodedFrames++;
        frame.close();
      },
      error(err: DOMException) {
        decodeErrorMsg = err.message || "VideoDecoder callback error";
      },
    });
    decoder.configure(config);
    decoder.decode(
      new EncodedVideoChunk({
        type: keySample.isKeyframe ? "key" : "delta",
        timestamp: keySample.timestampUs,
        duration: keySample.durationUs,
        data: keySample.data,
      })
    );
    await Promise.race([
      decoder.flush(),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("WebCodecs probe timeout (3000ms)")), 3000)
      ),
    ]);
    if (decodeErrorMsg) {
      return { ok: false, error: decodeErrorMsg };
    }
    if (decodedFrames < 1) {
      return { ok: false, error: "VideoDecoder flush xong nhưng không xuất ra frame nào" };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: decodeErrorMsg || (err as Error).message };
  } finally {
    if (decoder && decoder.state !== "closed") {
      try {
        decoder.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * Tier 3 fallback probe: verify browser <video> element can load metadata & draw a pixel frame.
 */
export async function probeHtmlVideoPlayable(file: File): Promise<HtmlVideoProbeResult> {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    return { ok: false, width: 0, height: 0, durationSec: 0, error: "Không có DOM HTMLVideoElement" };
  }

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const objUrl = URL.createObjectURL(file);

  try {
    const loaded = await new Promise<HtmlVideoProbeResult>((resolve) => {
      let settled = false;
      const done = (res: HtmlVideoProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.onloadeddata = null;
        video.onerror = null;
        resolve(res);
      };

      const timer = window.setTimeout(() => {
        done({ ok: false, width: 0, height: 0, durationSec: 0, error: "HTMLVideoElement timeout (4500ms)" });
      }, 4500);

      video.onloadeddata = () => {
        const w = video.videoWidth || 0;
        const h = video.videoHeight || 0;
        const d = Number.isFinite(video.duration) ? video.duration : 0;
        if (w <= 0 || h <= 0 || d <= 0) {
          done({
            ok: false,
            width: w,
            height: h,
            durationSec: d,
            error: `HTMLVideo metadata không hợp lệ (${w}x${h}, ${d}s)`,
          });
          return;
        }
        try {
          const cvs = document.createElement("canvas");
          cvs.width = 64;
          cvs.height = 36;
          const ctx = cvs.getContext("2d");
          ctx?.drawImage(video, 0, 0, 64, 36);
          done({ ok: true, width: w, height: h, durationSec: d });
        } catch (err) {
          done({ ok: false, width: w, height: h, durationSec: d, error: (err as Error).message });
        }
      };

      video.onerror = () => {
        const code = video.error?.code;
        const msg = video.error?.message || `MediaError code=${code ?? "?"}`;
        done({ ok: false, width: 0, height: 0, durationSec: 0, error: msg });
      };

      video.src = objUrl;
      video.load();
    });
    return loaded;
  } finally {
    video.removeAttribute("src");
    try {
      video.load();
    } catch {
      // ignore
    }
    URL.revokeObjectURL(objUrl);
  }
}

/**
 * Shared helper to run a frame-seeking callback over a detached <video> element
 * for Tier 3 (`html_video`) fallback in banner scan, Auto-Sync, and exporter.
 */
export async function withDetachedHtmlVideo<T>(
  file: File,
  fn: (video: HTMLVideoElement) => Promise<T>
): Promise<T> {
  if (typeof document === "undefined") {
    throw new Error("Không có DOM HTMLVideoElement để giải mã dự phòng.");
  }
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  const objUrl = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Quá thời gian nạp HTMLVideoElement"));
      }, 6000);
      video.onloadeddata = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      video.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(video.error?.message || "Lỗi tải video trên HTMLVideoElement"));
      };
      video.src = objUrl;
      video.load();
    });
    return await fn(video);
  } finally {
    video.onloadeddata = null;
    video.onerror = null;
    video.onseeked = null;
    video.removeAttribute("src");
    try {
      video.load();
    } catch {
      // ignore
    }
    URL.revokeObjectURL(objUrl);
  }
}

export async function seekHtmlVideo(video: HTMLVideoElement, targetSec: number): Promise<void> {
  const clamped = Math.max(0, Math.min(Math.max(0, (video.duration || 0) - 0.005), targetSec));
  if (Math.abs(video.currentTime - clamped) < 0.002 && video.readyState >= 2) {
    return;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener("seeked", finish);
      resolve();
    };
    const timer = window.setTimeout(finish, 400);
    video.addEventListener("seeked", finish, { once: true });
    video.currentTime = clamped;
  });
}

type FFmpegInstance = import("@ffmpeg/ffmpeg").FFmpeg;
let _ffmpegSingleton: FFmpegInstance | null = null;
let _ffmpegLoadPromise: Promise<FFmpegInstance> | null = null;

async function getLoadedFfmpeg(): Promise<FFmpegInstance> {
  if (_ffmpegSingleton?.loaded) return _ffmpegSingleton;
  if (_ffmpegLoadPromise) return _ffmpegLoadPromise;

  _ffmpegLoadPromise = (async () => {
    const { FFmpeg } = await import("@ffmpeg/ffmpeg");
    const ffmpeg = new FFmpeg();
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    const coreURL = origin ? `${origin}/ffmpeg/ffmpeg-core.js` : "/ffmpeg/ffmpeg-core.js";
    const wasmURL = origin ? `${origin}/ffmpeg/ffmpeg-core.wasm` : "/ffmpeg/ffmpeg-core.wasm";

    const ok = await ffmpeg.load({ coreURL, wasmURL });
    if (!ok && !ffmpeg.loaded) {
      throw new Error("Không tải được FFmpeg.wasm core.");
    }
    _ffmpegSingleton = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await _ffmpegLoadPromise;
  } catch (err) {
    _ffmpegLoadPromise = null;
    throw err;
  }
}

/**
 * Tier 4 fallback: Lazy-load FFmpeg.wasm (single-thread) to transcode incompatible
 * emulator MP4 (mp4v / HEVC / broken moov) into clean H.264 + AAC + faststart.
 */
export async function normalizeVideoWithFfmpegWasm(
  file: File,
  detectedCodec: string,
  onProgress?: (pct: number, msg: string) => void
): Promise<File> {
  const bannerMsg = `Phát hiện video từ giả lập không tương thích trình duyệt (${detectedCodec || "unknown"}) — đang tự chuẩn hóa sang H.264...`;
  onProgress?.(12, bannerMsg);

  const ffmpeg = await getLoadedFfmpeg();
  const uid = Math.random().toString(36).slice(2, 8);
  const inName = `msi_in_${uid}.mp4`;
  const outName = `msi_out_${uid}.mp4`;

  const progressHandler = ({ progress }: { progress: number }) => {
    const p = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
    const pct = 20 + p * 72;
    onProgress?.(pct, `${bannerMsg} (${Math.round(p * 100)}%)`);
  };
  const logLines: string[] = [];
  const logHandler = ({ message }: { message: string }) => {
    if (message) {
      logLines.push(message);
      if (logLines.length > 30) logLines.shift();
    }
  };

  ffmpeg.on("progress", progressHandler);
  ffmpeg.on("log", logHandler);

  try {
    onProgress?.(16, `${bannerMsg} (đang nạp dữ liệu)`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    await ffmpeg.writeFile(inName, bytes);

    const commonVideoArgs = [
      "-i",
      inName,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
    ];
    let rc = await ffmpeg.exec([
      ...commonVideoArgs,
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      outName,
    ]);

    // Retry without audio if the emulator MP4 audio track is broken or silent/unsupported
    if (rc !== 0) {
      rc = await ffmpeg.exec([
        ...commonVideoArgs,
        "-an",
        "-movflags",
        "+faststart",
        outName,
      ]);
    }

    if (rc !== 0) {
      const tail = logLines.slice(-6).join(" | ");
      throw new Error(`FFmpeg.wasm chuẩn hóa thất bại (code=${rc}): ${tail || "không rõ nguyên nhân"}`);
    }

    const outRaw = await ffmpeg.readFile(outName);
    const outBytes = outRaw instanceof Uint8Array ? outRaw : new TextEncoder().encode(String(outRaw));
    if (outBytes.byteLength < 512) {
      throw new Error("File H.264 sau chuẩn hóa bị rỗng.");
    }

    const baseName = file.name.replace(/\.[^.]+$/, "") || "normalized";
    onProgress?.(94, "Đã chuẩn hóa sang H.264 xong — đang nạp lại vào trình chỉnh sửa...");
    return new File([outBytes.slice().buffer], `${baseName}_h264.mp4`, {
      type: "video/mp4",
      lastModified: Date.now(),
    });
  } finally {
    ffmpeg.off("progress", progressHandler);
    ffmpeg.off("log", logHandler);
    await ffmpeg.deleteFile(inName).catch(() => {});
    await ffmpeg.deleteFile(outName).catch(() => {});
  }
}

/**
 * Fallback audio extraction to PCM WAV via FFmpeg.wasm when Web Audio `decodeAudioData`
 * fails on quirky emulator audio tracks.
 */
export async function extractAudioWavWithFfmpegWasm(file: File): Promise<ArrayBuffer | null> {
  try {
    const ffmpeg = await getLoadedFfmpeg();
    const uid = Math.random().toString(36).slice(2, 8);
    const inName = `aud_in_${uid}.mp4`;
    const outName = `aud_out_${uid}.wav`;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await ffmpeg.writeFile(inName, bytes);
      const rc = await ffmpeg.exec([
        "-i",
        inName,
        "-vn",
        "-acodec",
        "pcm_s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        outName,
      ]);
      if (rc !== 0) return null;
      const outRaw = await ffmpeg.readFile(outName);
      const outBytes = outRaw instanceof Uint8Array ? outRaw : null;
      if (!outBytes || outBytes.byteLength <= 44) return null;
      return outBytes.slice().buffer;
    } finally {
      await ffmpeg.deleteFile(inName).catch(() => {});
      await ffmpeg.deleteFile(outName).catch(() => {});
    }
  } catch {
    return null;
  }
}

function createDefaultDeps(): VideoFallbackDeps {
  return {
    demux: demuxMp4File,
    probeWebCodecs: probeWebCodecsDecode,
    probeHtmlVideo: probeHtmlVideoPlayable,
    normalizeFfmpeg: normalizeVideoWithFfmpegWasm,
  };
}

/**
 * Orchestrates 4-tier smart video decode fallback:
 *  Tier 1: WebCodecs VideoDecoder (`no-preference`)
 *  Tier 2: WebCodecs VideoDecoder (`prefer-software`)
 *  Tier 3: HTMLVideoElement + Canvas seek decode (handles odd VFR / late moov if browser plays it)
 *  Tier 4: Lazy FFmpeg.wasm H.264 auto-normalization (handles mp4v / HEVC / emulator MP4)
 */
export async function loadAndPrepareVideoTrack(
  file: File,
  onProgress?: (pct: number, msg: string) => void,
  overrideDeps?: Partial<VideoFallbackDeps>
): Promise<DemuxedVideoTrack> {
  const deps: VideoFallbackDeps = { ...createDefaultDeps(), ...overrideDeps };

  let demuxTrack: DemuxedVideoTrack | null = null;
  let demuxErrMsg = "";
  try {
    demuxTrack = await deps.demux(file, (pct, msg) => onProgress?.(Math.min(12, pct * 0.12), msg));
  } catch (err) {
    demuxErrMsg = (err as Error).message || "MP4Box không đọc được container";
  }

  const detectedCodec = demuxTrack?.codec || "không xác định";

  // Tier 1: Default WebCodecs (`no-preference`)
  let tier1Err = demuxErrMsg || "Không hỗ trợ";
  if (demuxTrack) {
    const t1 = await deps.probeWebCodecs(demuxTrack, "no-preference");
    if (t1.ok) {
      return {
        ...demuxTrack,
        decodeMode: "webcodecs",
        decoderTier: 1,
        preferredHardwareAcceleration: "no-preference",
      };
    }
    tier1Err = t1.error || "WebCodecs mặc định thất bại";
  }

  // Tier 2: Software WebCodecs (`prefer-software`)
  let tier2Err = demuxErrMsg || "Không hỗ trợ";
  if (demuxTrack) {
    onProgress?.(14, `Codec ${detectedCodec} không chạy được phần cứng — thử giải mã phần mềm...`);
    const t2 = await deps.probeWebCodecs(demuxTrack, "prefer-software");
    if (t2.ok) {
      return {
        ...demuxTrack,
        decodeMode: "webcodecs",
        decoderTier: 2,
        preferredHardwareAcceleration: "prefer-software",
        normalizationNote: "Giải mã phần mềm (Software Decode)",
      };
    }
    tier2Err = t2.error || "WebCodecs software thất bại";
  }

  // Tier 3: HTMLVideoElement + Canvas seek fallback
  onProgress?.(16, `Thử giải mã dự phòng bằng trình phát trình duyệt (${detectedCodec})...`);
  const t3 = await deps.probeHtmlVideo(file);
  if (t3.ok) {
    return {
      file,
      codec: detectedCodec,
      description: demuxTrack?.description,
      width: demuxTrack?.width || t3.width,
      height: demuxTrack?.height || t3.height,
      durationSec: demuxTrack?.durationSec || t3.durationSec,
      fps: demuxTrack?.fps || 30,
      hasAudio: demuxTrack?.hasAudio ?? true,
      samples: demuxTrack?.samples ?? [],
      decodeMode: "html_video",
      decoderTier: 3,
      normalizationNote: "Giải mã dự phòng HTMLVideoElement",
    };
  }
  const tier3Err = t3.error || "HTMLVideoElement không phát được";

  // Tier 4: Lazy FFmpeg.wasm transcode to H.264 + AAC + faststart
  let tier4Err = "";
  try {
    const normalizedFile = await deps.normalizeFfmpeg(file, detectedCodec, onProgress);
    const normTrack = await deps.demux(normalizedFile, (pct, msg) =>
      onProgress?.(94 + pct * 0.05, msg)
    );

    const n1 = await deps.probeWebCodecs(normTrack, "no-preference");
    if (n1.ok) {
      return {
        ...normTrack,
        decodeMode: "webcodecs",
        decoderTier: 4,
        preferredHardwareAcceleration: "no-preference",
        normalizedFromCodec: detectedCodec,
        normalizationNote: `Đã tự chuẩn hóa từ ${detectedCodec} sang H.264`,
      };
    }

    const n2 = await deps.probeWebCodecs(normTrack, "prefer-software");
    if (n2.ok) {
      return {
        ...normTrack,
        decodeMode: "webcodecs",
        decoderTier: 4,
        preferredHardwareAcceleration: "prefer-software",
        normalizedFromCodec: detectedCodec,
        normalizationNote: `Đã tự chuẩn hóa từ ${detectedCodec} sang H.264 (Software)`,
      };
    }

    const n3 = await deps.probeHtmlVideo(normalizedFile);
    if (n3.ok) {
      return {
        ...normTrack,
        decodeMode: "html_video",
        decoderTier: 4,
        normalizedFromCodec: detectedCodec,
        normalizationNote: `Đã tự chuẩn hóa từ ${detectedCodec} sang H.264`,
      };
    }
    tier4Err = `Video sau chuẩn hóa H.264 vẫn không giải mã được (${n1.error || n2.error || n3.error})`;
  } catch (err) {
    tier4Err = (err as Error).message || "FFmpeg.wasm lỗi";
  }

  throw new Error(
    `Không giải mã được video (codec gốc: ${detectedCodec}). ` +
      `Chi tiết 4 tầng — [1] WebCodecs mặc định: ${tier1Err} | ` +
      `[2] WebCodecs Software: ${tier2Err} | ` +
      `[3] HTMLVideo: ${tier3Err} | ` +
      `[4] FFmpeg.wasm chuẩn hóa H.264: ${tier4Err}`
  );
}
