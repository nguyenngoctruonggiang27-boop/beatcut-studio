import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import {
  audioBufferToMono,
  audioBufferToStereoPCM,
  computeStereoRmsAndPeakDb,
  decodeAudioFromFile,
  extractAudioFromMediaFile,
  mixStereoAudioPCM,
} from "./engine/audioEngine";
import { analyzeMusicWithGemini } from "./engine/aiMusicDirector";
import {
  ARCHETYPE_LABELS,
  buildArchetypeRecipe,
  chooseAutoEditRecipe,
  describeTelemetry,
} from "./engine/autoDirector";
import { analyzeMusicTelemetry } from "./engine/musicTelemetry";
import { buildCaptionCues } from "./engine/captionEngine";
import {
  AI_MODEL_PRESETS,
  compressImagesForVision,
  directEditRecipeWithAi,
  extractCleanJson,
  requestAiCaptions,
  testAiConnection,
} from "./engine/aiDirector";
import {
  directEditRecipe,
  requestDeepSeekCaptions,
  testDeepSeekConnection,
} from "./engine/deepseekDirector";
import {
  EXPORT_FULL_HEIGHT,
  EXPORT_FULL_WIDTH,
  PREVIEW_MAX_DPR,
  PREVIEW_PROXY_HEIGHT,
  PREVIEW_PROXY_WIDTH,
  VIBE_CATALOG,
  resolveLiveFilterState,
} from "./engine/colorPipelineGuard";
import {
  analyzeBeatsAndDrop,
  analyzeFullTrackForDualPhoto,
  buildBpmBeatGrid,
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
} from "./engine/beatChoreographer";
import {
  buildDualPhotoTimeline,
  evaluateDoubleFlashTransition,
  evaluateDualPhotoFrame,
} from "./engine/keyframeTimeline";
import { SFX_CATALOG, mixSfxCuesIntoStereoPcm, playSfxPreview, synthesizeSfxPcm } from "./engine/sfxSynth";
import {
  StudioTimelineStore,
  buildProjectFromTemplate,
  evaluateProjectAt,
  type EditProject,
} from "./engine/studioTimelineStore";
import { BUILTIN_TEMPLATES } from "./engine/templateLibrary";
import { generateTemplatesForMusic } from "./engine/templateGenerator";
import {
  deleteUserTemplate,
  extractUserTemplateFromProject,
  loadUserTemplates,
  persistUserTemplatesToPc,
  saveUserTemplate,
  syncUserTemplatesFromPc,
} from "./engine/userTemplates";
import { tryNativeWebCodecsAac, type AacEncodeOutput } from "./engine/nativeAac";
import {
  MAX_FAVORITE_TRACKS,
  deleteFavoriteTrack,
  getFavoriteTrack,
  listFavoriteTracks,
  saveFavoriteTrack,
} from "./engine/storage";
import type {
  CaptionCue,
  ColorFilterId,
  DualPhotoQuality,
  EditRecipe,
  ExportProgress,
  ExportResult,
  FxToggles,
  Photo1MotionStrength,
  PhotoTransform,
  PulseStrength,
  TransitionStyle,
} from "./engine/types";
import { CaptionRenderer } from "./gpu/captionRenderer";
import { parseCubeLut } from "./gpu/cubeParser";
import { COLOR_PRESETS, WebGL2ColorProcessor, type RenderColorOptions } from "./gpu/colorShader";
import { PhotoMotionRenderer } from "./gpu/photoMotionShader";

export interface LiveColorGlPreview {
  readonly canvas: HTMLCanvasElement;
  resize(width: number, height: number): void;
  setCustomCubeLut(cubeText: string): void;
  render(source: TexImageSource, srcW: number, srcH: number, opts: RenderColorOptions): void;
  dispose(): void;
}

function createLiveColorGlPreview(canvas: HTMLCanvasElement): LiveColorGlPreview | null {
  try {
    const proc = new WebGL2ColorProcessor(canvas);
    return {
      canvas,
      resize: (width, height) => proc.resize(width, height),
      setCustomCubeLut: (cubeText) => proc.setCustomCubeLut(parseCubeLut(cubeText)),
      render: (source, srcW, srcH, opts) => proc.render(source, srcW, srcH, opts),
      dispose: () => proc.dispose(),
    };
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface PcDualExportRequest {
  topImage: ImageBitmap;
  bottomImage: ImageBitmap;
  topTransform: PhotoTransform;
  bottomTransform: PhotoTransform;
  musicAudio: AudioBuffer | null;
  musicStartSec: number;
  musicVolume: number;
  loopShortMusic: boolean;
  durationSec: number;
  beatTimes: number[];
  photo1KeyTimes?: number[];
  photo2BeatTimes?: number[];
  motionGridTimes?: number[];
  kickTimes?: number[];
  bpm?: number;
  dropTime: number;
  pulseStrength?: PulseStrength;
  flashIntensity?: number;
  photo2KeepOriginalColor?: boolean;
  photo2SmoothTilt?: boolean;
  vignetteEnabled?: boolean;
  transitionStyle?: TransitionStyle;
  photo1MotionStrength?: Photo1MotionStrength;
  quality: DualPhotoQuality;
  colorFilter: ColorFilterId;
  colorIntensity: number;
  customLutContent?: string | null;
  extraImages?: ImageBitmap[];
  photoCount?: number;
  recipe?: EditRecipe;
  captions?: CaptionCue[];
  stutterTimes?: number[];
  fxToggles?: FxToggles;
  studioProject?: EditProject;
  signal?: AbortSignal;
  onProgress?: (p: ExportProgress) => void;
}

class WebCodecsUnsupportedError extends Error {
  code = "WEBCODECS_UNSUPPORTED";
  constructor(msg: string) {
    super(msg);
  }
}

async function selectPcVideoEncoderConfig(
  width: number,
  height: number,
  fps: number,
  bitrate: number
): Promise<{ config: VideoEncoderConfig; codecLabel: string }> {
  if (typeof VideoEncoder === "undefined") {
    throw new WebCodecsUnsupportedError("Trình duyệt không hỗ trợ VideoEncoder WebCodecs.");
  }
  const codecs = [
    "avc1.64002a",
    "avc1.4d002a",
    "avc1.4d0032",
    "avc1.640028",
    "avc1.4d0029",
    "avc1.42001f",
  ];
  for (const hardwareAcceleration of ["prefer-hardware", "no-preference"] as HardwareAcceleration[]) {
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
        const sup = await VideoEncoder.isConfigSupported(cfg);
        if (sup.supported) {
          return { config: sup.config || cfg, codecLabel: `${codec} (${hardwareAcceleration})` };
        }
      } catch {
        continue;
      }
    }
  }
  throw new WebCodecsUnsupportedError("WebCodecs VideoEncoder không hỗ trợ H.264 trên GPU này.");
}

async function exportDualPhotoWebCodecs(opts: PcDualExportRequest): Promise<ExportResult> {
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

  const { config: vEncConfig, codecLabel } = await selectPcVideoEncoderConfig(outW, outH, targetFps, bitrate);

  let aacOut: AacEncodeOutput | null = null;
  if (opts.musicAudio && opts.musicVolume > 0.001) {
    onProgress?.({ percent: 4, speedX: 0, message: "Đang trộn nhạc & kiểm tra AudioEncoder..." });
    const musicPCM = audioBufferToStereoPCM(opts.musicAudio);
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
    if (mixed && mixed.left.length > 0) {
      try {
        aacOut = await tryNativeWebCodecsAac(mixed, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new WebCodecsUnsupportedError(
          `AudioEncoder WebCodecs không khả dụng (${(err as Error).message})`
        );
      }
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

  const canvas =
    typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(outW, outH)
      : Object.assign(document.createElement("canvas"), { width: outW, height: outH });
  const gpu = new PhotoMotionRenderer(canvas);
  gpu.resize(outW, outH);
  const allPhotos = [opts.topImage, opts.bottomImage, ...(opts.extraImages ?? []).slice(0, 3)];
  allPhotos.forEach((bmp, i) => gpu.setPhotoImage(i, bmp, bmp.width, bmp.height));
  if (opts.colorFilter === "custom_cube" && opts.customLutContent) {
    gpu.setCustomCubeLut(parseCubeLut(opts.customLutContent));
  }

  const capEnabled = Boolean(opts.captions && opts.captions.length > 0 && opts.fxToggles?.caption !== false);
  const capRenderer = capEnabled ? new CaptionRenderer(outW, outH) : null;
  if (!capRenderer) gpu.setCaptionCanvas(null);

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
      encError = new WebCodecsUnsupportedError(`VideoEncoder lỗi: ${err.message}`);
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

      const outFrame = new VideoFrame(canvas, {
        timestamp: Math.round(tSec * 1_000_000),
        duration: frameStepUs,
      });
      try {
        videoEncoder.encode(outFrame, { keyFrame: f % (targetFps * 2) === 0 });
      } finally {
        outFrame.close();
      }

      if (onProgress && f % 12 === 0) {
        const pct = 8 + Math.min(82, ((f + 1) / totalFrames) * 82);
        const elapsed = Math.max(0.05, (performance.now() - wallStart) / 1000);
        onProgress({
          percent: pct,
          speedX: Number((tSec / elapsed).toFixed(2)),
          message: `Đang render WebGL2 + WebCodecs (${pct.toFixed(0)}%)...`,
        });
      }
    }

    await videoEncoder.flush();
    if (encError) throw encError;

    if (aacOut && aacOut.packets.length > 0) {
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

    muxer.finalize();
    const { buffer } = muxer.target;
    const blob = new Blob([buffer], { type: "video/mp4" });
    onProgress?.({ percent: 96, speedX: 0, message: "Đang lưu file MP4 vào thư mục PC..." });
    return {
      blob,
      durationSec,
      width: outW,
      height: outH,
      fps: targetFps,
      videoCodec: codecLabel,
      audioCodec: aacOut ? "aac" : "none",
      audioEngineLabel: aacOut ? aacOut.engineLabel : "Không có tiếng",
      audioPacketCount: aacOut ? aacOut.packets.length : 0,
    };
  } finally {
    if (videoEncoder.state !== "closed") videoEncoder.close();
    gpu.dispose();
  }
}

export {
  AI_MODEL_PRESETS,
  ARCHETYPE_LABELS,
  BUILTIN_TEMPLATES,
  COLOR_PRESETS,
  CaptionRenderer,
  MAX_FAVORITE_TRACKS,
  PhotoMotionRenderer,
  SFX_CATALOG,
  StudioTimelineStore,
  WebGL2ColorProcessor,
  analyzeBeatsAndDrop,
  analyzeFullTrackForDualPhoto,
  analyzeMusicTelemetry,
  analyzeMusicWithGemini,
  audioBufferToMono,
  buildArchetypeRecipe,
  buildBpmBeatGrid,
  buildCaptionCues,
  buildDualPhotoTimeline,
  buildProjectFromTemplate,
  buildQuantizedKickGrid,
  buildTimelineSegments,
  chooseAutoEditRecipe,
  compressImagesForVision,
  computeCutTimestamps,
  computeStereoRmsAndPeakDb,
  createLiveColorGlPreview,
  decodeAudioFromFile,
  deleteFavoriteTrack,
  deleteUserTemplate,
  describeTelemetry,
  detectPureKickTimes,
  directEditRecipe,
  directEditRecipeWithAi,
  evaluateDoubleFlashTransition,
  evaluateDualPhotoFrame,
  evaluateProjectAt,
  exportDualPhotoWebCodecs,
  extractAudioFromMediaFile,
  extractCleanJson,
  extractUserTemplateFromProject,
  formatMinSec,
  generateTemplatesForMusic,
  getFavoriteTrack,
  listFavoriteTracks,
  loadUserTemplates,
  mixSfxCuesIntoStereoPcm,
  nudgeSegmentEdge,
  parseCubeLut,
  persistUserTemplatesToPc,
  pickMusicKeyframes,
  playSfxPreview,
  requestAiCaptions,
  requestDeepSeekCaptions,
  EXPORT_FULL_HEIGHT,
  EXPORT_FULL_WIDTH,
  PREVIEW_MAX_DPR,
  PREVIEW_PROXY_HEIGHT,
  PREVIEW_PROXY_WIDTH,
  VIBE_CATALOG,
  resolveLiveFilterState,
  resolveSmartDualDuration,
  saveFavoriteTrack,
  saveUserTemplate,
  sliceDualWindow,
  splitKeepAndBad,
  syncUserTemplatesFromPc,
  synthesizeSfxPcm,
  testAiConnection,
  testDeepSeekConnection,
  toggleSegmentKeep,
};
