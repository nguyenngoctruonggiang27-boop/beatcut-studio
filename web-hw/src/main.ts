import "./ui/styles.css";
import { parseCubeLut } from "./gpu/cubeParser";
import { COLOR_PRESETS, WebGL2ColorProcessor } from "./gpu/colorShader";
import { PhotoMotionRenderer } from "./gpu/photoMotionShader";
import { CaptionRenderer } from "./gpu/captionRenderer";
import {
  extractAudioWavWithFfmpegWasm,
  loadAndPrepareVideoTrack,
} from "./engine/videoDecoderFallback";
import { scanBannersHardware } from "./engine/bannerDetector";
import {
  audioBufferToMono,
  decodeAudioFromFile,
  estimateAutoSyncHardware,
  extractAudioFromMediaFile,
  playSyncTest5s,
  scanMusicPCM,
} from "./engine/audioEngine";
import { analyzeMusicWithGemini } from "./engine/aiMusicDirector";
import { analyzeMusicTelemetry } from "./engine/musicTelemetry";
import { chooseAutoEditRecipe, describeTelemetry } from "./engine/autoDirector";
import { buildArchetypeRecipe } from "./engine/autoDirector";
import { buildCaptionCues } from "./engine/captionEngine";
import {
  AI_MODEL_PRESETS,
  compressImagesForVision,
  directEditRecipeWithAi,
  requestAiCaptions,
  testAiConnection,
} from "./engine/aiDirector";
import {
  PREVIEW_PROXY_HEIGHT,
  PREVIEW_PROXY_WIDTH,
  resolveLiveFilterState,
} from "./engine/colorPipelineGuard";
import {
  analyzeFullTrackForDualPhoto,
  buildQuantizedKickGrid,
  buildTimelineSegments,
  computeCutTimestamps,
  formatMinSec,
  nudgeSegmentEdge,
  pickMusicKeyframes,
  resolveSmartDualDuration,
  sliceDualWindow,
  splitKeepAndBad,
  toggleSegmentKeep,
} from "./engine/beatChoreographer";
import { buildDualPhotoTimeline, evaluateDualPhotoFrame } from "./engine/keyframeTimeline";
import { exportDualPhotoVideo, exportHardwareMp4 } from "./engine/exporter";
import {
  deleteFavoriteTrack,
  getFavoriteTrack,
  listFavoriteTracks,
  loadAiConfig,
  loadUserSettings,
  saveAiConfig,
  saveFavoriteTrack,
  saveUserSettings,
} from "./engine/storage";
import type {
  ArchetypeChoice,
  AspectMode,
  BeatDensity,
  CaptionCaseMode,
  CaptionCue,
  ColorFilterId,
  CutSegment,
  DemuxedVideoTrack,
  DualMusicStartMode,
  DualPhotoDurationMode,
  DualPhotoQuality,
  EditRecipe,
  ExtractedAudioTrackMeta,
  FavoriteTrackMeta,
  FullTrackDualAnalysis,
  FxToggles,
  ImpactMode,
  MusicScanResult,
  MusicTelemetry,
  Photo1MotionStrength,
  PhotoTransform,
  PulseStrength,
  QualityPreset,
  TimeInterval,
  TransitionStyle,
} from "./engine/types";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

type AppMode = "highlight" | "dual";

interface DualPlaySession {
  rafId: number;
  ctx: AudioContext | null;
  source: AudioBufferSourceNode | null;
  startedAtPerf: number;
  startOffsetSec: number;
}

interface AppState {
  activeMode: AppMode;
  track: DemuxedVideoTrack | null;
  sourceUrl: string | null;
  exportedBlob: Blob | null;
  exportedUrl: string | null;
  exportedFilename: string;
  segments: CutSegment[];
  selectedSegmentIdx: number;
  keepSegments: TimeInterval[];
  badSegments: TimeInterval[];
  gameAudio: AudioBuffer | null;
  musicAudio: AudioBuffer | null;
  musicRawFile: { name: string; buffer: ArrayBuffer; mimeType: string } | null;
  musicSourceFile: File | null;
  musicTracks: ExtractedAudioTrackMeta[];
  musicAudibleIndices: number[];
  musicSelectedTrack: number | "mix";
  musicScan: MusicScanResult | null;
  musicStartSec: number;
  customLutContent: string | null;
  gpu: WebGL2ColorProcessor | null;
  splitGpu: PhotoMotionRenderer | null;
  bypassColor: boolean;
  isBakedPreview: boolean;
  exportAbort: AbortController | null;
  syncStopFn: (() => void) | null;
  musicAudioEl: HTMLAudioElement | null;
  deferredPrompt: (Event & { prompt?: () => Promise<void> }) | null;
  vaultTracks: FavoriteTrackMeta[];
  // Tab 2 state
  topBitmap: ImageBitmap | null;
  bottomBitmap: ImageBitmap | null;
  extraBitmaps: ImageBitmap[];
  topTransform: PhotoTransform;
  bottomTransform: PhotoTransform;
  dualBeatTimes: number[];
  dualPhoto1KeyTimes: number[];
  dualPhoto2BeatTimes: number[];
  dualKickTimes: number[];
  dualBpm: number;
  dualDropTime: number;
  dualDurationSec: number;
  dualDurationMode: DualPhotoDurationMode;
  dualCustomDurationSec: number;
  dualCurrentTimeSec: number;
  dualMusicStartOffset: number;
  dualBeatDensity: BeatDensity;
  dualFlashPercent: number;
  dualFullAnalysis: FullTrackDualAnalysis | null;
  dualTelemetry: MusicTelemetry | null;
  dualRecipe: EditRecipe | null;
  dualCaptions: CaptionCue[];
  captionRenderer: CaptionRenderer | null;
  dualActiveCandIdx: number;
  dualPlay: DualPlaySession | null;
}

const state: AppState = {
  activeMode: "dual",
  track: null,
  sourceUrl: null,
  exportedBlob: null,
  exportedUrl: null,
  exportedFilename: "BeatCut_HW.mp4",
  segments: [],
  selectedSegmentIdx: -1,
  keepSegments: [],
  badSegments: [],
  gameAudio: null,
  musicAudio: null,
  musicRawFile: null,
  musicSourceFile: null,
  musicTracks: [],
  musicAudibleIndices: [],
  musicSelectedTrack: 0,
  musicScan: null,
  musicStartSec: 0,
  customLutContent: null,
  gpu: null,
  splitGpu: null,
  bypassColor: false,
  isBakedPreview: false,
  exportAbort: null,
  syncStopFn: null,
  musicAudioEl: null,
  deferredPrompt: null,
  vaultTracks: [],
  topBitmap: null,
  bottomBitmap: null,
  extraBitmaps: [],
  topTransform: { panX: 0, panY: 0, zoom: 1.0 },
  bottomTransform: { panX: 0, panY: 0, zoom: 1.0 },
  dualBeatTimes: [],
  dualPhoto1KeyTimes: [],
  dualPhoto2BeatTimes: [],
  dualKickTimes: [],
  dualBpm: 124,
  dualDropTime: 6.0,
  dualDurationSec: 20.0,
  dualDurationMode: "20",
  dualCustomDurationSec: 20.0,
  dualCurrentTimeSec: 0,
  dualMusicStartOffset: 0,
  dualBeatDensity: "1x",
  dualFlashPercent: 19,
  dualFullAnalysis: null,
  dualTelemetry: null,
  dualRecipe: null,
  dualCaptions: [],
  captionRenderer: null,
  dualActiveCandIdx: 0,
  dualPlay: null,
};

const forceFallbackAudio =
  new URLSearchParams(window.location.search).get("forceFallbackAudio") === "1";

function showToast(msg: string, isError = false): void {
  const box = $("toast-box");
  const el = document.createElement("div");
  el.className = `toast${isError ? " error" : ""}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function setProgress(pct: number, msg: string, speedX = 0): void {
  const clamped = Math.max(0, Math.min(100, pct));
  const fill = document.getElementById("progress-fill");
  if (fill) fill.style.width = `${clamped}%`;
  const dualFill = document.getElementById("dual-btn-prog-fill");
  const hlFill = document.getElementById("hl-btn-prog-fill");
  const dualLbl = document.getElementById("dual-btn-label");
  const hlLbl = document.getElementById("hl-btn-label");
  if (state.exportAbort && clamped > 0 && clamped < 100) {
    if (dualFill) dualFill.style.width = `${clamped}%`;
    if (hlFill) hlFill.style.width = `${clamped}%`;
    if (dualLbl) dualLbl.textContent = `Đang xuất 1080p... ${Math.round(clamped)}%`;
    if (hlLbl) hlLbl.textContent = `Đang xuất 1080p... ${Math.round(clamped)}%`;
  } else {
    if (dualFill) dualFill.style.width = "0%";
    if (hlFill) hlFill.style.width = "0%";
    if (dualLbl) dualLbl.textContent = "Xuất MP4 1080p";
    if (hlLbl) hlLbl.textContent = "Xuất MP4 1080p";
  }
  $("progress-msg").textContent = msg;
  $("progress-stat").textContent =
    speedX > 0.1 ? `${Math.round(pct)}% · ${speedX.toFixed(1)}x` : `${Math.round(pct)}%`;
}

function formatShortMMSS(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${String(m).padStart(2, "0")}:${r < 10 ? "0" : ""}${r.toFixed(2)}`;
}

async function acquireWakeLock(): Promise<WakeLockSentinel | null> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinel> };
    };
    if (nav.wakeLock && typeof nav.wakeLock.request === "function") {
      return await nav.wakeLock.request("screen");
    }
  } catch {
    // Wake Lock denied or unsupported — safe no-op
  }
  return null;
}

function releaseWakeLock(sentinel: WakeLockSentinel | null): void {
  if (!sentinel) return;
  try {
    void sentinel.release().catch(() => {});
  } catch {
    // Safe no-op
  }
}

function playExportDoneChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    g.connect(ctx.destination);

    const osc1 = ctx.createOscillator();
    osc1.type = "sine";
    osc1.frequency.setValueAtTime(880, now);
    osc1.frequency.setValueAtTime(1174.66, now + 0.09);
    osc1.connect(g);
    osc1.start(now);
    osc1.stop(now + 0.36);
    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 500);
  } catch {
    // Audio playback blocked without gesture — harmless
  }
}

function setupEnvironmentAndPWA(): void {
  const ua = navigator.userAgent || "";
  const isInAppWebView = /Zalo|FBAN|FBAV|Messenger|Instagram|Line|TikTok/i.test(ua);
  const missingWebCodecs =
    typeof VideoDecoder === "undefined" || typeof VideoEncoder === "undefined";

  if (isInAppWebView || missingWebCodecs) {
    $("webview-warning").classList.remove("hidden");
  }
  $("btn-dismiss-warn").addEventListener("click", () => {
    $("webview-warning").classList.add("hidden");
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
  }

  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;

  if (!isStandalone) {
    const isIOS = /iPhone|iPad|iPod/i.test(ua);
    if (isIOS) {
      $("pwa-banner-text").textContent = "Trên iPhone: bấm Chia sẻ -> Thêm vào MH chính để dùng Offline.";
      $("pwa-banner").classList.remove("hidden");
    }
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredPrompt = e as AppState["deferredPrompt"];
      $("btn-pwa-install").classList.remove("hidden");
      $("pwa-banner").classList.remove("hidden");
    });
  }

  $("btn-pwa-install").addEventListener("click", async () => {
    if (!state.deferredPrompt?.prompt) return;
    await state.deferredPrompt.prompt();
    state.deferredPrompt = null;
    $("pwa-banner").classList.add("hidden");
  });
  $("btn-pwa-dismiss").addEventListener("click", () => {
    $("pwa-banner").classList.add("hidden");
  });
}

function initGpuProcessors(): void {
  const canvas = $<HTMLCanvasElement>("preview-canvas");
  const dualCanvas = $<HTMLCanvasElement>("dual-preview-canvas");
  try {
    state.gpu = new WebGL2ColorProcessor(canvas);
    state.gpu.resize(640, 360);
    state.splitGpu = new PhotoMotionRenderer(dualCanvas);
    state.splitGpu.resize(PREVIEW_PROXY_WIDTH, PREVIEW_PROXY_HEIGHT);
    state.captionRenderer = new CaptionRenderer(PREVIEW_PROXY_WIDTH, PREVIEW_PROXY_HEIGHT);

    if (typeof VideoEncoder === "undefined") {
      $("gpu-badge").textContent = "WebGL2 OK (Thiếu WebCodecs)";
    } else {
      $("gpu-badge").textContent = forceFallbackAudio
        ? "WebGL2 + WebCodecs (AAC-WASM Test)"
        : "WebGL2 + WebCodecs OK";
    }
  } catch (err) {
    $("gpu-badge").textContent = "Lỗi WebGL2";
    showToast((err as Error).message, true);
  }
}

function getPreviewTargetSize(srcW: number, srcH: number): { w: number; h: number } {
  const aspect = ($<HTMLSelectElement>("aspect-mode").value as AspectMode) || "original";
  if (aspect === "9_16_tiktok" || aspect === "9_16_blur_bg") return { w: 450, h: 800 };
  const maxSide = 720;
  if (srcW >= srcH) {
    const h = Math.min(srcH, maxSide) & ~1;
    const w = Math.max(2, Math.round((srcW * h) / Math.max(1, srcH)) & ~1);
    return { w, h };
  }
  const w = Math.min(srcW, maxSide) & ~1;
  const h = Math.max(2, Math.round((srcH * w) / Math.max(1, srcW)) & ~1);
  return { w, h };
}

function renderCurrentVideoFrame(): void {
  const video = $<HTMLVideoElement>("source-video");
  if (!state.gpu || !state.track || video.readyState < 2) return;
  const { w, h } = getPreviewTargetSize(state.track.width, state.track.height);
  state.gpu.resize(w, h);
  const preset = $<HTMLSelectElement>("color-filter").value as ColorFilterId;
  const rawIntensity01 = Number($<HTMLInputElement>("color-intensity").value) / 100;
  const filterDec = resolveLiveFilterState({
    isBakedPreview: state.isBakedPreview,
    bypassColor: state.bypassColor,
    preset,
    intensity01: rawIntensity01,
  });
  const pCanvas = $<HTMLCanvasElement>("preview-canvas");
  pCanvas.style.filter = "none";
  pCanvas.dataset.bakedPreview = filterDec.isBakedPreview ? "1" : "0";
  pCanvas.dataset.shaderFilterIntensity = String(filterDec.effectiveIntensity);
  state.gpu.render(video, state.track.width, state.track.height, {
    preset,
    intensity: filterDec.effectiveIntensity,
    aspectMode: $<HTMLSelectElement>("aspect-mode").value as AspectMode,
    flipSourceY: true,
    bypassColor: !filterDec.shaderFilterAllowed,
    panX: Number($<HTMLInputElement>("pan-x").value || 0) / 100,
  });
}

function getCurrentFxToggles(): FxToggles {
  return {
    lightLeak: $<HTMLInputElement>("fx-light-leak").checked,
    dust: $<HTMLInputElement>("fx-dust").checked,
    caption: $<HTMLInputElement>("fx-caption").checked,
  };
}

function getDualPhotoCount(): number {
  return (state.topBitmap ? 1 : 0) + (state.bottomBitmap ? 1 : 0) + state.extraBitmaps.length;
}

function renderDualPreviewFrame(tSec?: number): void {
  if (!state.splitGpu) return;
  const t = tSec !== undefined ? tSec : state.dualCurrentTimeSec;
  state.dualCurrentTimeSec = t;
  const fx = getCurrentFxToggles();
  const photoCount = Math.max(1, getDualPhotoCount() || 2);
  const timeline = buildDualPhotoTimeline({
    durationSec: state.dualDurationSec,
    dropTime: state.dualDropTime,
    beatTimes: state.dualBeatTimes,
    photo1KeyTimes: state.dualPhoto1KeyTimes,
    photo2BeatTimes: state.dualPhoto2BeatTimes,
    motionGridTimes: state.dualPhoto1KeyTimes,
    kickTimes: state.dualKickTimes,
    bpm: state.dualBpm,
    pulseStrength: $<HTMLSelectElement>("dual-pulse-strength").value as PulseStrength,
    flashIntensity: state.dualFlashPercent / 19,
    photo2KeepOriginalColor: $<HTMLInputElement>("dual-p2-clean").checked,
    photo2SmoothTilt: $<HTMLInputElement>("dual-p2-tilt").checked,
    vignetteEnabled: $<HTMLInputElement>("dual-vignette").checked,
    transitionStyle: $<HTMLSelectElement>("dual-transition-style").value as TransitionStyle,
    photo1MotionStrength: $<HTMLSelectElement>("dual-p1-motion").value as Photo1MotionStrength,
    recipe: state.dualRecipe ?? undefined,
    photoCount,
    stutterTimes: state.dualTelemetry?.stutterTimes,
    fxToggles: fx,
  });
  const fs = evaluateDualPhotoFrame(timeline, t);
  if (state.captionRenderer) {
    if (state.dualCaptions.length > 0 && fx.caption) {
      if (state.captionRenderer.draw(state.dualCaptions, t, true)) {
        state.splitGpu.setCaptionCanvas(state.captionRenderer.canvas);
      }
    } else {
      state.splitGpu.setCaptionCanvas(null);
    }
  }
  const effTopTransform = state.topBitmap ? state.topTransform : state.bottomTransform;
  const effBotTransform = state.bottomBitmap ? state.bottomTransform : state.topTransform;
  const dualPreset = $<HTMLSelectElement>("dual-color-filter").value as ColorFilterId;
  const rawDualIntensity01 = Number($<HTMLInputElement>("dual-color-intensity").value) / 100;
  const filterDec = resolveLiveFilterState({
    isBakedPreview: state.isBakedPreview,
    bypassColor: state.bypassColor,
    preset: dualPreset,
    intensity01: rawDualIntensity01,
    isDualCanvasLive: true,
  });
  const dCanvas = $<HTMLCanvasElement>("dual-preview-canvas");
  dCanvas.style.filter = "none";
  dCanvas.dataset.bakedPreview = filterDec.isBakedPreview ? "1" : "0";
  dCanvas.dataset.shaderFilterIntensity = String(filterDec.effectiveIntensity);
  state.splitGpu.renderFrame({
    topTransform: effTopTransform,
    bottomTransform: effBotTransform,
    frameState: fs,
    preset: dualPreset,
    intensity: filterDec.effectiveIntensity,
    bypassColor: !filterDec.shaderFilterAllowed,
  });
  if (state.activeMode === "dual" && !$("tab-exported").classList.contains("active")) {
    $("timecode-text").textContent = `${formatShortMMSS(t)} / ${formatShortMMSS(state.dualDurationSec)}`;
    $<HTMLInputElement>("dual-seek-bar").value = String(t);
    drawDualKeyframeTimeline();
  }
  const isPhoto1 = t < state.dualDropTime;
  $("btn-focus-photo-1").classList.toggle("active", isPhoto1);
  $("btn-focus-photo-2").classList.toggle("active", !isPhoto1);
}

function focusDualPhoto(slot: 1 | 2): void {
  stopDualPreview();
  const dur = Math.max(1.0, state.dualDurationSec);
  const cutT = Math.max(0.4, Math.min(dur - 0.3, state.dualDropTime));
  const t =
    slot === 1
      ? Math.max(0.38, Math.min(cutT * 0.5, cutT - 0.08))
      : Math.min(Math.max(0.5, dur - 0.45), cutT + 0.25);
  renderDualPreviewFrame(t);
}

function syncSegmentsToKeepBad(): void {
  const { keepSegments, badSegments } = splitKeepAndBad(state.segments);
  state.keepSegments = keepSegments;
  state.badSegments = badSegments;
}

function updateSegmentEditorUI(): void {
  const ed = $("segment-editor");
  const idx = state.selectedSegmentIdx;
  if (idx < 0 || idx >= state.segments.length) {
    ed.classList.add("hidden");
    return;
  }
  const s = state.segments[idx];
  ed.classList.remove("hidden");
  $("selected-seg-label").textContent = `Đoạn #${idx + 1} · ${s.keep ? "GIỮ" : "CẮT"} (${s.start.toFixed(1)}s - ${s.end.toFixed(1)}s)`;
}

function drawCutMap(): void {
  const canvas = $<HTMLCanvasElement>("cutmap-canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const dur = Math.max(0.5, state.track?.durationSec || 10);

  ctx.fillStyle = "#0a0c10";
  ctx.fillRect(0, 0, w, h);

  state.segments.forEach((s, idx) => {
    const x0 = (s.start / dur) * w;
    const x1 = (s.end / dur) * w;
    const bw = Math.max(4, x1 - x0);
    if (s.keep) {
      ctx.fillStyle = "rgba(0, 229, 160, 0.35)";
      ctx.strokeStyle = "#00e5a0";
    } else {
      ctx.fillStyle = "rgba(255, 59, 92, 0.62)";
      ctx.strokeStyle = "#ff3b5c";
    }
    ctx.lineWidth = idx === state.selectedSegmentIdx ? 2.5 : 1;
    ctx.fillRect(x0, 6, bw, h - 12);
    ctx.strokeRect(x0, 6, bw, h - 12);
    if (idx === state.selectedSegmentIdx) {
      ctx.strokeStyle = "#f5c542";
      ctx.strokeRect(x0 + 1, 7, Math.max(2, bw - 2), h - 14);
    }
  });

  const video = $<HTMLVideoElement>("source-video");
  const px = (Math.min(dur, video.currentTime || 0) / dur) * w;
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(px, 0);
  ctx.lineTo(px, h);
  ctx.stroke();

  $("cnt-keep").textContent = String(state.keepSegments.length);
  $("cnt-bad").textContent = String(state.badSegments.length);
  const cleanSum = state.keepSegments.reduce((acc, s) => acc + (s.end - s.start), 0);
  $("dur-clean").textContent = state.keepSegments.length ? `Sạch: ${cleanSum.toFixed(1)}s` : "Sạch: --";
  updateSegmentEditorUI();
}

function drawMusicWaveform(): void {
  const scan = state.musicScan;
  const canvas = $<HTMLCanvasElement>("music-canvas");
  const ctx = canvas.getContext("2d");
  if (!scan || !ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const dur = Math.max(0.1, scan.durationSec);

  ctx.fillStyle = "#0a0c10";
  ctx.fillRect(0, 0, w, h);

  const x0 = (scan.hypeZoneStartSec / dur) * w;
  const x1 = (scan.hypeZoneEndSec / dur) * w;
  ctx.fillStyle = "rgba(255, 145, 0, 0.25)";
  ctx.fillRect(x0, 0, Math.max(4, x1 - x0), h);

  const peaks = scan.waveformPeaks;
  ctx.fillStyle = "rgba(79, 140, 255, 0.75)";
  const mid = h / 2;
  for (let i = 0; i < peaks.length; i += 2) {
    const x = (i / peaks.length) * w;
    const bh = Math.max(2, peaks[i] * h * 0.85);
    ctx.fillRect(x, mid - bh / 2, 1.5, bh);
  }

  const mx = (state.musicStartSec / dur) * w;
  ctx.strokeStyle = "#ff9100";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(mx, 0);
  ctx.lineTo(mx, h);
  ctx.stroke();

  $("music-start-text").textContent = `Vào nhạc: ${state.musicStartSec.toFixed(1)}s / ${dur.toFixed(1)}s`;
}

function updateSafeZoneVisibility(): void {
  const checked = $<HTMLInputElement>("toggle-safezone").checked;
  const isLive = $("tab-live").classList.contains("active");
  const aspect = $<HTMLSelectElement>("aspect-mode").value as AspectMode;
  const show = checked && isLive && (state.activeMode === "dual" || aspect !== "original");
  $("safezone-overlay").classList.toggle("hidden", !show);
  $("pan-x-row").classList.toggle("hidden", aspect === "original");
}

function updateEmptyHint(): void {
  if (state.activeMode === "highlight") {
    $("empty-hint").classList.toggle("hidden", Boolean(state.track));
    $("empty-hint-text").textContent = "Chọn Video Game để xem trước màu WebGL2 trực tiếp 60fps";
  } else {
    const hasPhotos = Boolean(state.topBitmap || state.bottomBitmap);
    $("empty-hint").classList.toggle("hidden", hasPhotos);
    $("empty-hint-text").textContent = "Chọn 2 Ảnh để ghép nối tiếp 9:16 Theo Nhịp 60fps";
  }
}

function stopDualPreview(): void {
  const dp = state.dualPlay;
  if (!dp) return;
  cancelAnimationFrame(dp.rafId);
  try {
    dp.source?.stop();
  } catch {
    // Ignore stop on ended source
  }
  void dp.ctx?.close().catch(() => {});
  state.dualPlay = null;
  $("btn-dual-play").innerHTML = "&#9654; Xem trước 60fps";
}

function startDualPreview(): void {
  if (state.dualPlay) {
    stopDualPreview();
    return;
  }
  if (!state.topBitmap && !state.bottomBitmap) {
    showToast("Hãy chọn ít nhất 1 ảnh (hoặc đủ 2 ảnh) trước!", true);
    return;
  }
  switchTab("live");

  const startOffset = state.dualCurrentTimeSec >= state.dualDurationSec - 0.1 ? 0 : state.dualCurrentTimeSec;
  let ctx: AudioContext | null = null;
  let source: AudioBufferSourceNode | null = null;

  if (state.musicAudio) {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AudioCtx();
      source = ctx.createBufferSource();
      source.buffer = state.musicAudio;
      source.loop = true;
      const gain = ctx.createGain();
      const targetVol = Math.min(1.5, Number($<HTMLInputElement>("dual-vol-music").value) / 100);
      gain.gain.setValueAtTime(0, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(targetVol, ctx.currentTime + 0.04);
      source.connect(gain);
      gain.connect(ctx.destination);
      const audioDur = Math.max(0.1, state.musicAudio.duration);
      const offsetInAudio = (state.dualMusicStartOffset + startOffset) % audioDur;
      source.start(0, offsetInAudio);
    } catch {
      // Fallback visual-only preview if audio device blocked
    }
  }

  $("btn-dual-play").textContent = "|| Tạm dừng";
  const dp: DualPlaySession = {
    rafId: 0,
    ctx,
    source,
    startedAtPerf: performance.now(),
    startOffsetSec: startOffset,
  };
  state.dualPlay = dp;

  const tick = () => {
    if (!state.dualPlay) return;
    const elapsed = (performance.now() - dp.startedAtPerf) / 1000;
    const cur = dp.startOffsetSec + elapsed;
    if (cur >= state.dualDurationSec) {
      renderDualPreviewFrame(state.dualDurationSec);
      stopDualPreview();
      state.dualCurrentTimeSec = 0;
      renderDualPreviewFrame(0);
      return;
    }
    renderDualPreviewFrame(cur);
    dp.rafId = requestAnimationFrame(tick);
  };
  dp.rafId = requestAnimationFrame(tick);
}

function switchTab(tab: "live" | "exported"): void {
  const isLive = tab === "live";
  state.isBakedPreview = !isLive;
  if (!isLive) {
    state.bypassColor = false;
    $("compare-badge").classList.add("hidden");
  }
  $("tab-live").classList.toggle("active", isLive);
  $("tab-exported").classList.toggle("active", !isLive);

  const expVid = $<HTMLVideoElement>("exported-video");
  const pCanvas = $<HTMLCanvasElement>("preview-canvas");
  const dCanvas = $<HTMLCanvasElement>("dual-preview-canvas");
  expVid.classList.toggle("hidden", isLive);
  expVid.style.filter = "none";
  expVid.dataset.bakedPreview = state.isBakedPreview ? "1" : "0";
  pCanvas.style.filter = "none";
  dCanvas.style.filter = "none";
  if (state.isBakedPreview) {
    pCanvas.dataset.shaderFilterIntensity = "0";
    dCanvas.dataset.shaderFilterIntensity = "0";
  }

  if (state.activeMode === "highlight") {
    pCanvas.classList.toggle("hidden", !isLive);
    dCanvas.classList.add("hidden");
    $("play-bar").classList.toggle("hidden", !isLive);
    $("dual-play-bar").classList.add("hidden");
    $("hl-track-wrap")?.classList.toggle("hidden", !isLive);
    $("dual-track-wrap")?.classList.add("hidden");
  } else {
    pCanvas.classList.add("hidden");
    dCanvas.classList.toggle("hidden", !isLive);
    $("play-bar").classList.add("hidden");
    $("dual-play-bar").classList.toggle("hidden", !isLive);
    $("hl-track-wrap")?.classList.add("hidden");
    $("dual-track-wrap")?.classList.toggle("hidden", !isLive);
  }
  updateSafeZoneVisibility();
}

function switchMode(mode: AppMode): void {
  if (state.activeMode === mode) return;
  stopDualPreview();
  const srcVid = $<HTMLVideoElement>("source-video");
  if (!srcVid.paused) srcVid.pause();

  state.activeMode = mode;
  const isHighlight = mode === "highlight";
  $("mode-tab-highlight").classList.toggle("active", isHighlight);
  $("mode-tab-dual").classList.toggle("active", !isHighlight);
  $("panel-highlight").classList.toggle("hidden", !isHighlight);
  $("panel-dual").classList.toggle("hidden", isHighlight);
  $("cutmap-card").classList.toggle("hidden", !isHighlight);

  switchTab("live");
  updateEmptyHint();
  if (!isHighlight) {
    renderDualPreviewFrame(state.dualCurrentTimeSec);
  } else {
    renderCurrentVideoFrame();
  }
}

function formatDualBeatSummary(): string {
  const nKick = state.dualKickTimes.length;
  return `${nKick} nhịp Kick thật · ${state.dualBpm} BPM · Drop: ${state.dualDropTime.toFixed(1)}s`;
}

function drawDualKeyframeTimeline(): void {
  const canvas = document.getElementById("dual-kf-canvas") as HTMLCanvasElement | null;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const dur = Math.max(1.0, state.dualDurationSec);
  const dropX = Math.max(0, Math.min(w, (state.dualDropTime / dur) * w));

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#0a0c10";
  ctx.fillRect(0, 0, w, h);

  // Subtle Photo 1 / Photo 2 zone shading
  ctx.fillStyle = "rgba(0, 229, 160, 0.08)";
  ctx.fillRect(0, 0, dropX, h);
  ctx.fillStyle = "rgba(255, 59, 92, 0.08)";
  ctx.fillRect(dropX, 0, w - dropX, h);

  // Draw music window waveform bars when audio buffer is available
  if (state.musicAudio) {
    const ch = state.musicAudio.getChannelData(0);
    const sr = state.musicAudio.sampleRate;
    const winStart = state.dualMusicStartOffset;
    const bars = 88;
    const barW = w / bars;
    ctx.fillStyle = "rgba(148, 163, 184, 0.34)";
    for (let i = 0; i < bars; i++) {
      const t = winStart + ((i + 0.5) / bars) * dur;
      const wrappedT = t % Math.max(0.1, state.musicAudio.duration);
      const s0 = Math.max(0, Math.floor((wrappedT - 0.04) * sr));
      const s1 = Math.min(ch.length, Math.ceil((wrappedT + 0.04) * sr));
      let pk = 0;
      const stride = Math.max(1, Math.floor((s1 - s0) / 16));
      for (let s = s0; s < s1; s += stride) {
        const a = Math.abs(ch[s]);
        if (a > pk) pk = a;
      }
      const bh = Math.max(3, Math.min(h - 14, pk * (h - 12)));
      ctx.fillRect(i * barW + 1, (h - bh) / 2, Math.max(1.5, barW - 2), bh);
    }
  }

  // Draw ONLY true pure Kick markers (green in Photo 1, cyan in Photo 2); drumless sections stay empty
  for (const t of state.dualKickTimes) {
    if (t <= 0.01 || Math.abs(t - state.dualDropTime) < 0.03) continue;
    const x = (t / dur) * w;
    ctx.fillStyle = t < state.dualDropTime ? "#00e5a0" : "#38bdf8";
    ctx.fillRect(x - 1, 6, 2, h - 12);
    ctx.beginPath();
    ctx.arc(x, 8, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  // Draw Drop boundary marker
  ctx.fillStyle = "#ff9f43";
  ctx.fillRect(dropX - 1.5, 0, 3, h);
  ctx.font = "bold 9px sans-serif";
  ctx.fillText("DROP", Math.min(w - 30, dropX + 4), 11);

  // Current playhead
  const px = Math.max(0, Math.min(w - 1.5, (state.dualCurrentTimeSec / dur) * w));
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(px, 0, 1.5, h);
}

function applyDualWindowFromOffset(offsetSec: number, preferredGlobalDrop?: number): void {
  const analysis = state.dualFullAnalysis;
  const dropSlider = $<HTMLInputElement>("dual-drop-time");
  const startSlider = $<HTMLInputElement>("dual-music-start");
  const dur = state.dualDurationSec;

  if (!analysis) {
    state.dualMusicStartOffset = 0;
    state.dualDropTime = Math.min(Number(dropSlider.max), Number((dur * 0.42).toFixed(1)));
    const fallbackGrid = pickMusicKeyframes([], state.dualDropTime, dur, undefined, 0.02, 0, state.dualBeatDensity);
    state.dualBpm = fallbackGrid.bpm;
    state.dualPhoto1KeyTimes = fallbackGrid.photo1KeyTimes;
    state.dualPhoto2BeatTimes = fallbackGrid.photo2BeatTimes;
    state.dualKickTimes = [];
    state.dualBeatTimes = fallbackGrid.beatTimes;
    startSlider.value = "0";
    $("dual-music-start-val").textContent = "0:00.0";
    dropSlider.value = state.dualDropTime.toFixed(1);
    $("dual-drop-val").textContent = `${state.dualDropTime.toFixed(1)}s`;
    $("dual-smart-summary").textContent = "Chưa nạp nhạc · Tự tìm đoạn build-up & Drop";
    $("btn-dual-next-drop").classList.add("hidden");
    $("dual-beat-info").textContent = formatDualBeatSummary();
    drawDualKeyframeTimeline();
    renderDualPreviewFrame(state.dualCurrentTimeSec);
    return;
  }

  const sliced = sliceDualWindow(
    analysis,
    offsetSec,
    preferredGlobalDrop,
    state.dualBeatDensity,
    analysis.aiDirection
  );
  state.dualMusicStartOffset = sliced.musicStartOffset;
  state.dualBpm = sliced.bpm;
  state.dualPhoto1KeyTimes = sliced.photo1KeyTimes;
  state.dualPhoto2BeatTimes = sliced.photo2BeatTimes;
  state.dualKickTimes = sliced.kickTimes;
  state.dualBeatTimes = sliced.beatTimes;
  state.dualDropTime = Math.min(Number(dropSlider.max), Math.max(0.5, sliced.dropTime));

  startSlider.value = state.dualMusicStartOffset.toFixed(1);
  $("dual-music-start-val").textContent = formatMinSec(state.dualMusicStartOffset);
  dropSlider.value = state.dualDropTime.toFixed(1);
  $("dual-drop-val").textContent = `${state.dualDropTime.toFixed(1)}s`;

  const cands = analysis.dropCandidates;
  const nextBtn = $("btn-dual-next-drop");
  if (cands.length >= 2) {
    nextBtn.classList.remove("hidden");
    nextBtn.textContent = `Đổi khúc Drop (${state.dualActiveCandIdx + 1}/${cands.length})`;
  } else {
    nextBtn.classList.add("hidden");
  }

  $("dual-smart-summary").textContent = `Bắt đầu ${formatMinSec(state.dualMusicStartOffset)} → Drop tại ${state.dualDropTime.toFixed(1)}s`;
  $("dual-beat-info").textContent = formatDualBeatSummary();
  drawDualKeyframeTimeline();
  renderDualPreviewFrame(state.dualCurrentTimeSec);
}

function resolveSelectedDualDurationSec(): number {
  const hasMusic = Boolean(state.musicAudio);
  const audioDur = state.musicAudio?.duration ?? 0;
  const mode = state.dualDurationMode;

  if (mode === "auto" || mode === "full") {
    if (!hasMusic) return 20.0;
    const smart = resolveSmartDualDuration(audioDur);
    if (mode === "full") {
      return Number(Math.max(1.0, Math.min(60.0, audioDur)).toFixed(1));
    }
    return smart.clipDurationSec;
  }
  if (mode === "custom") {
    const maxAllowed = hasMusic ? Math.min(60.0, Math.max(1.0, audioDur)) : 60.0;
    return Number(Math.max(1.0, Math.min(maxAllowed, state.dualCustomDurationSec)).toFixed(1));
  }
  const fixed = Number(mode);
  const base = Number.isFinite(fixed) && fixed > 0 ? fixed : 20.0;
  if (hasMusic && audioDur > 0 && audioDur < base) {
    return Number(Math.max(1.0, audioDur).toFixed(1));
  }
  return base;
}

function syncDualDurationBarUI(): void {
  const hasMusic = Boolean(state.musicAudio);
  const audioDur = state.musicAudio?.duration ?? 0;
  const isShort = hasMusic && audioDur > 0 && audioDur < 30.0;

  const fullBtn = $<HTMLButtonElement>("btn-dur-full");
  if (isShort) {
    fullBtn.classList.remove("hidden");
    fullBtn.textContent = `Hết bài (${audioDur.toFixed(1)}s)`;
  } else {
    fullBtn.classList.add("hidden");
  }

  document.querySelectorAll<HTMLButtonElement>("#dual-duration-bar button[data-dur]").forEach((btn) => {
    const val = btn.dataset.dur as DualPhotoDurationMode;
    if (val === "15" || val === "20" || val === "25" || val === "30") {
      const presetSec = Number(val);
      const hidePreset = isShort && presetSec > audioDur + 0.05;
      btn.classList.toggle("hidden", hidePreset);
    }
    const isActive =
      val === state.dualDurationMode ||
      (state.dualDurationMode === "auto" && ((isShort && val === "full") || (!isShort && val === "20")));
    btn.classList.toggle("active", isActive);
  });

  const customWrap = $("dual-custom-duration-wrap");
  const isCustom = state.dualDurationMode === "custom";
  customWrap.classList.toggle("hidden", !isCustom);
  const customInput = $<HTMLInputElement>("dual-custom-duration");
  const maxCustom = hasMusic ? Math.min(60, Math.max(3, Number(audioDur.toFixed(1)))) : 60;
  customInput.max = String(maxCustom);
  const clampedCustom = Math.max(3, Math.min(maxCustom, state.dualCustomDurationSec));
  customInput.value = String(clampedCustom);
  $("dual-custom-duration-val").textContent = `${clampedCustom.toFixed(1)}s`;
  $("dual-duration-badge").textContent = `${state.dualDurationSec.toFixed(1)}s`;
}

function recomputeDualDurationAndBeats(): void {
  const audioDur = state.musicAudio?.duration ?? 20;
  const dur = resolveSelectedDualDurationSec();
  state.dualDurationSec = dur;
  syncDualDurationBarUI();

  const seek = $<HTMLInputElement>("dual-seek-bar");
  seek.max = String(dur);
  if (state.dualCurrentTimeSec > dur) state.dualCurrentTimeSec = 0;

  const dropSlider = $<HTMLInputElement>("dual-drop-time");
  dropSlider.max = String(Math.max(1, dur - 0.5).toFixed(1));
  const startSlider = $<HTMLInputElement>("dual-music-start");
  startSlider.max = state.musicAudio ? String(Math.max(0, audioDur - 1.0).toFixed(1)) : "0";

  if (state.musicAudio) {
    const mono = audioBufferToMono(state.musicAudio);
    const analysis = analyzeFullTrackForDualPhoto(mono, state.musicAudio.sampleRate, dur);
    state.dualFullAnalysis = analysis;
    state.dualActiveCandIdx = 0;
    const startMode = $<HTMLSelectElement>("dual-music-mode").value as DualMusicStartMode;
    if (startMode === "auto_drop") {
      const c0 = analysis.dropCandidates[0];
      const useOffset =
        state.musicAudio.duration < 30.0 && state.dualDurationMode === "full" ? 0 : c0.musicStartOffset;
      applyDualWindowFromOffset(useOffset, c0.globalDropTime);
    } else {
      applyDualWindowFromOffset(0);
    }
    if ($<HTMLInputElement>("dual-ai-enabled").checked && $<HTMLInputElement>("dual-ai-key").value.trim()) {
      void runAiMusicDirectorScan(true);
    } else {
      $("dual-ai-status").textContent = "Offline Quantized Grid";
    }
    runAutoDirector();
  } else {
    state.dualFullAnalysis = null;
    state.dualTelemetry = null;
    state.dualRecipe = null;
    state.dualActiveCandIdx = 0;
    applyDualWindowFromOffset(0);
    runAutoDirector();
  }
}

function syncVibeTilesUI(activeVibeId: string, autoSuggestedId?: string | null): void {
  document.querySelectorAll<HTMLButtonElement>("#vibe-grid button[data-vibe]").forEach((btn) => {
    const vid = btn.dataset.vibe || "";
    btn.classList.toggle("active", vid === activeVibeId);
    if (autoSuggestedId !== undefined) {
      btn.classList.toggle("is-auto", Boolean(autoSuggestedId && vid === autoSuggestedId));
    }
  });
}

function buildFallbackTelemetry(): MusicTelemetry {
  return {
    bpm: state.dualBpm || 124,
    introDuration: state.dualDropTime || 6.0,
    dropTime: state.dualDropTime || 6.0,
    clipDurationSec: state.dualDurationSec || 20.0,
    dropContrastDb: 6.5,
    hasStrongDrop: true,
    hasStutterIntro: false,
    stutterTimes: [],
    kickCoverageRatio: 0.75,
    energyTimeline: [],
    preDropEnergy: 0.3,
    postDropEnergy: 0.75,
  };
}

function applyRecipeToControls(recipe: EditRecipe, telemetryText?: string, autoSuggestedId?: string | null): void {
  state.dualRecipe = recipe;
  const card = $("auto-director-card");
  card.setAttribute("data-archetype", recipe.archetypeId);
  $("auto-director-text").textContent = recipe.label;
  $("auto-director-source").textContent =
    recipe.source === "qwen" || recipe.source === "deepseek" ? "Qwen AI Director" : telemetryText || "Offline";
  syncVibeTilesUI(recipe.archetypeId, autoSuggestedId);

  const trSel = $<HTMLSelectElement>("dual-transition-style");
  if (Array.from(trSel.options).some((o) => o.value === recipe.transitionStyle)) {
    trSel.value = recipe.transitionStyle;
  }
  const colSel = $<HTMLSelectElement>("dual-color-filter");
  if (Array.from(colSel.options).some((o) => o.value === recipe.photo1Filter)) {
    colSel.value = recipe.photo1Filter;
  }
  $<HTMLInputElement>("dual-vignette").checked = recipe.overlays.vignette;
  $<HTMLInputElement>("dual-p2-clean").checked = recipe.photo2Filter === "original";
}

function runAutoDirector(): void {
  const choice = $<HTMLSelectElement>("dual-archetype").value as ArchetypeChoice;
  const photoCount = Math.max(1, getDualPhotoCount() || 2);
  if (!state.musicAudio || !state.dualFullAnalysis) {
    state.dualTelemetry = null;
    const baseTel = buildFallbackTelemetry();
    const fallbackVibe = choice === "auto" ? "radial_rgb_drop" : choice;
    const recipe = buildArchetypeRecipe(fallbackVibe, baseTel);
    applyRecipeToControls(recipe, "Mặc định", null);
    renderDualPreviewFrame(state.dualCurrentTimeSec);
    return;
  }
  const analysis: FullTrackDualAnalysis = {
    ...state.dualFullAnalysis,
    dropTime: state.dualDropTime,
    bpm: state.dualBpm,
    musicStartOffset: state.dualMusicStartOffset,
    kickTimes: state.dualKickTimes,
  };
  const mono = audioBufferToMono(state.musicAudio);
  const telemetry = analyzeMusicTelemetry(mono, state.musicAudio.sampleRate, analysis);
  state.dualTelemetry = telemetry;
  const autoProposal = chooseAutoEditRecipe(telemetry, photoCount, "auto");
  const recipe = choice === "auto" ? autoProposal : chooseAutoEditRecipe(telemetry, photoCount, choice);
  applyRecipeToControls(recipe, describeTelemetry(telemetry), autoProposal.archetypeId);
  renderDualPreviewFrame(state.dualCurrentTimeSec);
}

function renderCaptionList(): void {
  const box = $("caption-list");
  box.innerHTML = "";
  state.dualCaptions.forEach((cue, idx) => {
    const row = document.createElement("div");
    row.className = "caption-row";

    const stIn = document.createElement("input");
    stIn.type = "number";
    stIn.step = "0.1";
    stIn.min = "0";
    stIn.max = String(state.dualDurationSec);
    stIn.value = cue.start.toFixed(1);
    stIn.addEventListener("change", () => {
      const val = Math.max(0, Math.min(state.dualDurationSec - 0.1, Number(stIn.value) || 0));
      state.dualCaptions[idx].start = val;
      if (state.dualCaptions[idx].end <= val + 0.1) {
        state.dualCaptions[idx].end = Math.min(state.dualDurationSec, val + 1.5);
      }
      state.captionRenderer?.invalidate();
      renderDualPreviewFrame();
    });

    const l1In = document.createElement("input");
    l1In.type = "text";
    l1In.value = cue.line1;
    l1In.addEventListener("input", () => {
      state.dualCaptions[idx].line1 = l1In.value;
      state.captionRenderer?.invalidate();
      renderDualPreviewFrame();
    });

    const l2In = document.createElement("input");
    l2In.type = "text";
    l2In.value = cue.line2;
    l2In.addEventListener("input", () => {
      state.dualCaptions[idx].line2 = l2In.value;
      state.captionRenderer?.invalidate();
      renderDualPreviewFrame();
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-ghost btn-xs";
    delBtn.textContent = "×";
    delBtn.addEventListener("click", () => {
      state.dualCaptions.splice(idx, 1);
      state.captionRenderer?.invalidate();
      renderCaptionList();
      renderDualPreviewFrame();
    });

    row.append(stIn, l1In, l2In, delBtn);
    box.appendChild(row);
  });
}

function applyCaptionsFromTextarea(): void {
  const raw = $<HTMLTextAreaElement>("caption-input").value;
  if (!raw.trim()) {
    state.dualCaptions = [];
    state.captionRenderer?.invalidate();
    renderCaptionList();
    renderDualPreviewFrame();
    return;
  }
  const caseMode = $<HTMLSelectElement>("caption-case").value as CaptionCaseMode;
  const anchors = state.dualKickTimes.length > 0 ? state.dualKickTimes : state.dualPhoto2BeatTimes;
  state.dualCaptions = buildCaptionCues(raw, {
    clipStartSec: state.dualMusicStartOffset,
    clipDur: state.dualDurationSec,
    anchorTimes: anchors,
    caseMode,
  });
  state.captionRenderer?.invalidate();
  renderCaptionList();
  renderDualPreviewFrame();
  showToast(`Đã tạo ${state.dualCaptions.length} đoạn Cap 2 dòng!`);
}

async function runAiMusicDirectorScan(silent = false): Promise<void> {
  const statusEl = $("dual-ai-status");
  if (!state.musicAudio) {
    if (!silent) showToast("Hãy nạp nhạc trước khi quét AI!", true);
    return;
  }
  const apiKey = $<HTMLInputElement>("dual-ai-key").value.trim();
  if (!apiKey) {
    statusEl.textContent = "Offline Quantized Grid";
    if (!silent) showToast("Chưa nhập Gemini API Key — đang dùng Offline Quantized Grid.");
    return;
  }
  statusEl.textContent = "Đang phân tích AI Gemini...";
  try {
    const mono = audioBufferToMono(state.musicAudio);
    const aiDir = await analyzeMusicWithGemini(mono, state.musicAudio.sampleRate, state.dualDurationSec, apiKey);
    if (state.dualFullAnalysis) {
      state.dualFullAnalysis.aiDirection = aiDir;
      statusEl.textContent = `AI Gemini Active (${aiDir.bpm} BPM)`;
      applyDualWindowFromOffset(aiDir.bestClipStartSec, aiDir.exactDropImpactSec);
      if (!silent) showToast(`AI Gemini đã khóa nhịp Drop: ${aiDir.energyProfile}`);
    }
  } catch (err) {
    statusEl.textContent = "Offline Quantized Grid";
    if (!silent) showToast(`AI fallback Offline: ${(err as Error).message}`, true);
  }
}

function syncAudioLoadedUI(name: string): void {
  const dur = state.musicAudio?.duration ?? 0;
  const smart = resolveSmartDualDuration(dur);
  state.dualDurationMode = smart.mode;
  state.dualCustomDurationSec = smart.clipDurationSec;
  $("audio-dropzone").classList.add("loaded");
  $("audio-label").textContent = name;
  $("audio-meta").textContent = `Đã bắt đoạn sung tại ${state.musicStartSec.toFixed(1)}s (${dur.toFixed(1)}s)`;
  $("dual-audio-dropzone").classList.add("loaded");
  $("dual-audio-label").textContent = name;
  $("dual-audio-meta").textContent =
    dur < 30
      ? `Hết bài ${dur.toFixed(1)}s (<30s) · Tự chạy từ 0:00`
      : `Dài ${dur.toFixed(1)}s · Mặc định 20s + dạo trước Drop`;
  $("btn-save-vault").classList.toggle("hidden", !state.musicRawFile);
  $("btn-dual-save-vault").classList.toggle("hidden", !state.musicRawFile);
  $("music-box").classList.remove("hidden");
  drawMusicWaveform();
  persistCurrentSettings();
  recomputeDualDurationAndBeats();
}

async function decodeAndLoadMusicBuffer(
  name: string,
  rawArrayBuffer: ArrayBuffer,
  mimeType: string,
  preferredTrack?: number | "mix"
): Promise<void> {
  const file = new File([rawArrayBuffer.slice(0)], name, { type: mimeType || "audio/mpeg" });
  const extRes = await extractAudioFromMediaFile(file, preferredTrack, { skipPcApi: true });
  const buf = extRes.audioBuffer;
  if (!buf) throw new Error("Không tìm thấy track âm thanh hợp lệ.");
  state.musicAudio = buf;
  state.musicSourceFile = file;
  state.musicTracks = extRes.tracks;
  state.musicAudibleIndices = extRes.audibleTrackIndices;
  state.musicSelectedTrack = extRes.selectedTrackIndex;
  state.musicRawFile = { name, buffer: rawArrayBuffer.slice(0), mimeType: mimeType || "audio/mpeg" };
  const mono = audioBufferToMono(buf);
  const targetDur = state.track?.durationSec || 0;
  state.musicScan = scanMusicPCM(mono, buf.sampleRate, targetDur);
  state.musicStartSec = state.musicScan.hypeDropStartSec;
  syncAudioLoadedUI(name);
  renderMusicTrackPills();
}

function renderMusicTrackPills(): void {
  const containers = ["dual-audio-track-pills", "audio-track-pills"];
  const show = state.musicAudibleIndices.length >= 2 && Boolean(state.musicSourceFile);
  for (const id of containers) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.innerHTML = "";
    el.classList.toggle("hidden", !show);
    if (!show) continue;

    for (const idx of state.musicAudibleIndices) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `track-pill${state.musicSelectedTrack === idx ? " active" : ""}`;
      btn.textContent = `Track ${idx + 1}`;
      btn.addEventListener("click", () => void switchMusicTrack(idx));
      el.appendChild(btn);
    }
    const mixBtn = document.createElement("button");
    mixBtn.type = "button";
    mixBtn.className = `track-pill${state.musicSelectedTrack === "mix" ? " active" : ""}`;
    mixBtn.textContent = "Gộp";
    mixBtn.addEventListener("click", () => void switchMusicTrack("mix"));
    el.appendChild(mixBtn);
  }
}

async function switchMusicTrack(trackChoice: number | "mix"): Promise<void> {
  if (!state.musicRawFile) return;
  try {
    setProgress(25, trackChoice === "mix" ? "Đang gộp các track có tiếng..." : `Đang tách Track ${Number(trackChoice) + 1}...`);
    await decodeAndLoadMusicBuffer(
      state.musicRawFile.name,
      state.musicRawFile.buffer,
      state.musicRawFile.mimeType,
      trackChoice
    );
    setProgress(100, trackChoice === "mix" ? "Đã gộp âm thanh!" : `Đã chuyển sang Track ${Number(trackChoice) + 1}!`);
  } catch (err) {
    setProgress(0, "Lỗi đổi track");
    showToast((err as Error).message, true);
  }
}

async function refreshVaultUI(): Promise<void> {
  try {
    state.vaultTracks = await listFavoriteTracks();
  } catch {
    state.vaultTracks = [];
  }
  const renderInto = (containerId: string) => {
    const box = $(containerId);
    box.innerHTML = "";
    if (state.vaultTracks.length === 0) {
      const empty = document.createElement("span");
      empty.className = "dz-sub";
      empty.textContent = "Chưa có bài nào trong Kho tủ.";
      box.appendChild(empty);
      return;
    }
    for (const item of state.vaultTracks) {
      const chip = document.createElement("div");
      chip.className = "vault-chip";
      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "vault-chip-pick";
      pick.textContent = `${item.name} (${item.durationSec.toFixed(0)}s)`;
      pick.addEventListener("click", async () => {
        try {
          const rec = await getFavoriteTrack(item.id);
          if (!rec) {
            showToast("Không tìm thấy dữ liệu bài nhạc trong Kho.", true);
            return;
          }
          setProgress(20, `Đang nạp từ Kho: ${rec.name}...`);
          await decodeAndLoadMusicBuffer(rec.name, rec.buffer, rec.mimeType);
          setProgress(100, `Đã nạp ${rec.name} từ Kho tủ!`);
          showToast(`Đã chọn bài "${rec.name}" từ Kho nhạc tủ!`);
        } catch (err) {
          showToast((err as Error).message, true);
        }
      });

      const del = document.createElement("button");
      del.type = "button";
      del.className = "vault-chip-del";
      del.title = "Xóa khỏi Kho";
      del.textContent = "×";
      del.addEventListener("click", async () => {
        try {
          await deleteFavoriteTrack(item.id);
          await refreshVaultUI();
          showToast(`Đã xóa "${item.name}" khỏi Kho nhạc tủ.`);
        } catch (err) {
          showToast((err as Error).message, true);
        }
      });

      chip.appendChild(pick);
      chip.appendChild(del);
      box.appendChild(chip);
    }
  };
  renderInto("music-vault-list");
  renderInto("dual-vault-list");
}

async function decodeGameAudioSafely(file: File): Promise<{ buffer: AudioBuffer | null; note?: string }> {
  try {
    const extracted = await extractAudioFromMediaFile(file, undefined, { skipPcApi: true });
    if (extracted.audioBuffer && extracted.audioBuffer.length > 0) {
      return { buffer: extracted.audioBuffer };
    }
  } catch (err) {
    console.warn("Mediabunny/WebAudio không giải mã được tiếng game, thử FFmpeg.wasm:", err);
  }

  try {
    const direct = await decodeAudioFromFile(file);
    if (direct && direct.length > 0) {
      return { buffer: direct };
    }
  } catch (err) {
    console.warn("Web Audio decodeAudioData thất bại trên video game, thử tách WAV bằng FFmpeg.wasm:", err);
  }

  try {
    const wavBuf = await extractAudioWavWithFfmpegWasm(file);
    if (wavBuf && wavBuf.byteLength > 44) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      try {
        const decoded = await ctx.decodeAudioData(wavBuf.slice(0));
        if (decoded && decoded.length > 0) {
          return { buffer: decoded, note: "Đã tự tách âm thanh WAV tương thích từ video giả lập." };
        }
      } finally {
        ctx.close().catch(() => {});
      }
    }
  } catch (wavErr) {
    console.warn("FFmpeg.wasm WAV fallback không tách được âm thanh game:", wavErr);
  }

  return {
    buffer: null,
    note: "Track tiếng game bị lỗi/rỗng hoặc không tương thích — tiếp tục edit với tiếng game im lặng.",
  };
}

async function handleVideoFile(file: File): Promise<void> {
  setProgress(5, `Đang kiểm tra & nạp ${file.name}...`);
  try {
    const track = await loadAndPrepareVideoTrack(file, (pct, msg) => setProgress(pct, msg));
    const activeFile = track.file;
    state.track = track;
    state.keepSegments = [{ start: 0, end: Math.max(0.25, track.durationSec - 0.001), label: "clean" }];
    state.badSegments = [];
    state.segments = buildTimelineSegments(state.keepSegments, state.badSegments, track.durationSec);
    state.selectedSegmentIdx = state.segments.length ? 0 : -1;
    state.exportedBlob = null;
    $("btn-save-album").classList.add("hidden");
    $("tab-exported").setAttribute("disabled", "true");

    if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
    state.sourceUrl = URL.createObjectURL(activeFile);

    const video = $<HTMLVideoElement>("source-video");
    video.src = state.sourceUrl;
    await new Promise<void>((resolve) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => resolve();
    });

    updateEmptyHint();
    $("video-dropzone").classList.add("loaded");
    $("video-label").textContent = activeFile.name;
    const normSuffix = track.normalizationNote ? ` · ${track.normalizationNote}` : "";
    $("video-meta").textContent =
      `${track.width}x${track.height} @ ${track.fps.toFixed(1)}fps · ${track.durationSec.toFixed(1)}s${normSuffix}`;
    if (track.decoderTier === 4 && track.normalizationNote) {
      showToast(`${track.normalizationNote} (${track.width}x${track.height})`);
    }

    $<HTMLInputElement>("seek-bar").max = String(track.durationSec);
    switchTab("live");
    renderCurrentVideoFrame();
    drawCutMap();

    setProgress(96, "Đang giải mã track âm thanh game...");
    if (track.hasAudio) {
      const audRes = await decodeGameAudioSafely(activeFile);
      state.gameAudio = audRes.buffer;
      if (audRes.note) {
        showToast(audRes.note, !audRes.buffer);
      }
    } else {
      state.gameAudio = null;
    }
    setProgress(100, `Đã sẵn sàng ${activeFile.name}`);
  } catch (err) {
    console.error("Video import failed:", err);
    setProgress(0, `Lỗi đọc video: ${(err as Error).message}`);
    showToast((err as Error).message, true);
  }
}

async function handleAudioFile(file: File): Promise<void> {
  setProgress(10, `Đang giải mã nhạc ${file.name}...`);
  try {
    const raw = await file.arrayBuffer();
    await decodeAndLoadMusicBuffer(file.name, raw, file.type || "audio/mpeg");
    const extraTrackNote =
      state.musicTracks.length > 1
        ? ` (Tự chọn Track ${typeof state.musicSelectedTrack === "number" ? state.musicSelectedTrack + 1 : "Gộp"})`
        : "";
    setProgress(100, `Đã quét nhạc & tách tiếng${extraTrackNote}!`);
    if (state.musicTracks.length > 1) {
      showToast(`Đã nhận ${state.musicTracks.length} track âm thanh — tự chọn Track ${typeof state.musicSelectedTrack === "number" ? state.musicSelectedTrack + 1 : "Gộp"}`);
    }
  } catch (err) {
    setProgress(0, "Lỗi đọc nhạc");
    showToast((err as Error).message, true);
  }
}

async function handleDualPhotoFile(slot: "top" | "bottom", file: File): Promise<void> {
  try {
    const bmp = await createImageBitmap(file);
    const thumbUrl = URL.createObjectURL(file);
    if (slot === "top") {
      state.topBitmap?.close();
      state.topBitmap = bmp;
      state.topTransform = { panX: 0, panY: 0, zoom: Number($<HTMLInputElement>("dual-top-zoom").value) / 100 };
      state.splitGpu?.setTopImage(bmp, bmp.width, bmp.height);
      if (!state.bottomBitmap) {
        state.splitGpu?.setBottomImage(bmp, bmp.width, bmp.height);
      }
      const t1 = document.getElementById("thumb-photo-1") as HTMLImageElement | null;
      if (t1) {
        if (t1.dataset.blobUrl) URL.revokeObjectURL(t1.dataset.blobUrl);
        t1.dataset.blobUrl = thumbUrl;
        t1.src = thumbUrl;
        t1.classList.remove("hidden");
      }
      $("photo-top-dropzone").classList.add("loaded");
      $("photo-top-label").textContent = file.name;
      $("photo-top-meta").textContent = `${bmp.width}x${bmp.height}`;
    } else {
      state.bottomBitmap?.close();
      state.bottomBitmap = bmp;
      state.bottomTransform = { panX: 0, panY: 0, zoom: Number($<HTMLInputElement>("dual-bottom-zoom").value) / 100 };
      state.splitGpu?.setBottomImage(bmp, bmp.width, bmp.height);
      if (!state.topBitmap) {
        state.splitGpu?.setTopImage(bmp, bmp.width, bmp.height);
      }
      const t2 = document.getElementById("thumb-photo-2") as HTMLImageElement | null;
      if (t2) {
        if (t2.dataset.blobUrl) URL.revokeObjectURL(t2.dataset.blobUrl);
        t2.dataset.blobUrl = thumbUrl;
        t2.src = thumbUrl;
        t2.classList.remove("hidden");
      }
      $("photo-bottom-dropzone").classList.add("loaded");
      $("photo-bottom-label").textContent = file.name;
      $("photo-bottom-meta").textContent = `${bmp.width}x${bmp.height}`;
    }
    updateEmptyHint();
    focusDualPhoto(slot === "top" ? 1 : 2);
    if (state.musicAudio && state.dualFullAnalysis) runAutoDirector();
  } catch (err) {
    showToast(`Không đọc được Ảnh ${slot === "top" ? "1" : "2"}: ${(err as Error).message}`, true);
  }
}

async function handleExtraPhotoFiles(files: FileList): Promise<void> {
  state.extraBitmaps.forEach((b) => b.close());
  state.extraBitmaps = [];
  const chosen = Array.from(files).slice(0, 3);
  for (let i = 0; i < chosen.length; i++) {
    try {
      const bmp = await createImageBitmap(chosen[i]);
      state.extraBitmaps.push(bmp);
      state.splitGpu?.setPhotoImage(2 + i, bmp, bmp.width, bmp.height);
    } catch {
      // skip invalid file cleanly
    }
  }
  $("photo-extra-meta").textContent =
    state.extraBitmaps.length > 0
      ? `Đã nạp ${state.extraBitmaps.length}/3 ảnh phụ (${chosen.map((f) => f.name).join(", ")})`
      : "Chưa có ảnh phụ (0/3)";
  $("btn-photo-extra-clear").classList.toggle("hidden", state.extraBitmaps.length === 0);
  updateEmptyHint();
  if (state.musicAudio && state.dualFullAnalysis) runAutoDirector();
  renderDualPreviewFrame();
}

function clearExtraPhotos(): void {
  state.extraBitmaps.forEach((b) => b.close());
  state.extraBitmaps = [];
  $<HTMLInputElement>("photo-extra-input").value = "";
  $("photo-extra-meta").textContent = "Chưa có ảnh phụ (0/3)";
  $("btn-photo-extra-clear").classList.add("hidden");
  updateEmptyHint();
  if (state.musicAudio && state.dualFullAnalysis) runAutoDirector();
  renderDualPreviewFrame();
}

function applyPersistedSettings(): void {
  const s = loadUserSettings();
  $<HTMLSelectElement>("color-filter").value = s.colorFilter;
  $<HTMLInputElement>("color-intensity").value = String(s.colorIntensity);
  $("color-intensity-val").textContent = `${s.colorIntensity}%`;

  $<HTMLInputElement>("vol-game").value = String(s.gameVolume);
  $("vol-game-val").textContent = `${s.gameVolume}%`;
  $<HTMLInputElement>("vol-music").value = String(s.musicVolume);
  $("vol-music-val").textContent = `${s.musicVolume}%`;
  $<HTMLInputElement>("dual-vol-music").value = String(s.musicVolume);
  $("dual-vol-music-val").textContent = `${s.musicVolume}%`;

  $<HTMLInputElement>("loop-short-music").checked = s.loopShortMusic;
  $<HTMLSelectElement>("quality-preset").value = s.quality;
  $<HTMLSelectElement>("impact-mode").value = s.impactMode;
  $<HTMLSelectElement>("aspect-mode").value = s.aspectMode;

  $<HTMLSelectElement>("dual-color-filter").value = s.dualColorFilter;
  $<HTMLInputElement>("dual-color-intensity").value = String(s.dualColorIntensity);
  $("dual-color-intensity-val").textContent = `${s.dualColorIntensity}%`;
  state.dualDurationMode = s.dualDurationMode === "auto" ? "20" : s.dualDurationMode;
  state.dualCustomDurationSec = s.dualCustomDurationSec;
  state.dualDurationSec = resolveSelectedDualDurationSec();
  syncDualDurationBarUI();
  $<HTMLSelectElement>("dual-quality").value = s.dualQuality;
  $<HTMLSelectElement>("dual-pulse-strength").value = s.dualPulseStrength;
  $<HTMLSelectElement>("dual-music-mode").value = s.dualMusicStartMode;
  state.dualBeatDensity = s.dualBeatDensity;
  state.dualFlashPercent = s.dualFlashPercent;
  document.querySelectorAll<HTMLButtonElement>("#dual-density-group button[data-density]").forEach((b) => {
    b.classList.toggle("active", b.dataset.density === s.dualBeatDensity);
  });
  $<HTMLInputElement>("dual-flash-pct").value = String(s.dualFlashPercent);
  $("dual-flash-pct-val").textContent = `${s.dualFlashPercent}%`;
  $<HTMLInputElement>("dual-p2-clean").checked = s.dualPhoto2KeepOriginal;
  $<HTMLInputElement>("dual-p2-tilt").checked = s.dualPhoto2SmoothTilt;
  $<HTMLInputElement>("dual-vignette").checked = s.dualVignetteEnabled;
  $<HTMLSelectElement>("dual-transition-style").value = s.dualTransitionStyle;
  $<HTMLSelectElement>("dual-p1-motion").value = s.dualPhoto1Motion;
  $<HTMLInputElement>("dual-ai-enabled").checked = s.dualAiEnabled;
  $<HTMLInputElement>("dual-ai-key").value = s.dualAiApiKey;
  $("dual-ai-status").textContent = s.dualAiEnabled && s.dualAiApiKey.trim() ? "AI Gemini Ready" : "Offline Quantized Grid";
  $<HTMLSelectElement>("dual-archetype").value = s.dualArchetype;
  $<HTMLInputElement>("fx-light-leak").checked = s.fxLightLeak;
  $<HTMLInputElement>("fx-dust").checked = s.fxDust;
  $<HTMLInputElement>("fx-caption").checked = s.fxCaption;
  $<HTMLSelectElement>("caption-case").value = s.captionCase;

  const ds = loadAiConfig();
  $<HTMLInputElement>("ds-api-key").value = ds.apiKey;
  $<HTMLInputElement>("ds-base-url").value = ds.baseUrl;
  $<HTMLInputElement>("ds-model").value = ds.model;
  const visEl = document.getElementById("ds-vision-enabled") as HTMLInputElement | null;
  if (visEl) visEl.checked = ds.enableVision;
  document.querySelectorAll<HTMLButtonElement>("#ai-preset-bar button[data-ai-preset]").forEach((btn) => {
    const p = AI_MODEL_PRESETS.find((x) => x.id === btn.dataset.aiPreset);
    const isMatch = p && p.id !== "custom" && ds.model.toLowerCase() === p.model.toLowerCase();
    btn.classList.toggle("active", Boolean(isMatch));
  });
  $("ds-status").textContent = ds.apiKey.trim()
    ? `Đã lưu key (${ds.model})`
    : `Chưa cấu hình Key (Mặc định: ${ds.model})`;
  updateSafeZoneVisibility();
}

function persistCurrentSettings(): void {
  saveUserSettings({
    colorFilter: $<HTMLSelectElement>("color-filter").value as ColorFilterId,
    colorIntensity: Number($<HTMLInputElement>("color-intensity").value),
    gameVolume: Number($<HTMLInputElement>("vol-game").value),
    musicVolume: Number($<HTMLInputElement>("vol-music").value),
    loopShortMusic: $<HTMLInputElement>("loop-short-music").checked,
    quality: $<HTMLSelectElement>("quality-preset").value as QualityPreset,
    impactMode: $<HTMLSelectElement>("impact-mode").value as ImpactMode,
    aspectMode: $<HTMLSelectElement>("aspect-mode").value as AspectMode,
    dualColorFilter: $<HTMLSelectElement>("dual-color-filter").value as ColorFilterId,
    dualColorIntensity: Number($<HTMLInputElement>("dual-color-intensity").value),
    dualDurationMode: state.dualDurationMode,
    dualCustomDurationSec: state.dualCustomDurationSec,
    dualQuality: $<HTMLSelectElement>("dual-quality").value as DualPhotoQuality,
    dualPulseStrength: $<HTMLSelectElement>("dual-pulse-strength").value as PulseStrength,
    dualMusicStartMode: $<HTMLSelectElement>("dual-music-mode").value as DualMusicStartMode,
    dualBeatDensity: state.dualBeatDensity,
    dualFlashPercent: state.dualFlashPercent,
    dualPhoto2KeepOriginal: $<HTMLInputElement>("dual-p2-clean").checked,
    dualPhoto2SmoothTilt: $<HTMLInputElement>("dual-p2-tilt").checked,
    dualVignetteEnabled: $<HTMLInputElement>("dual-vignette").checked,
    dualTransitionStyle: $<HTMLSelectElement>("dual-transition-style").value as TransitionStyle,
    dualPhoto1Motion: $<HTMLSelectElement>("dual-p1-motion").value as Photo1MotionStrength,
    dualAiEnabled: $<HTMLInputElement>("dual-ai-enabled").checked,
    dualAiApiKey: $<HTMLInputElement>("dual-ai-key").value,
    dualArchetype: $<HTMLSelectElement>("dual-archetype").value as ArchetypeChoice,
    fxLightLeak: $<HTMLInputElement>("fx-light-leak").checked,
    fxDust: $<HTMLInputElement>("fx-dust").checked,
    fxCaption: $<HTMLInputElement>("fx-caption").checked,
    captionCase: $<HTMLSelectElement>("caption-case").value as CaptionCaseMode,
  });
}

function wireEvents(): void {
  const optionsHtml = COLOR_PRESETS.map(
    (p) => `<option value="${p.id}">${p.label}</option>`
  ).join("");
  const dualPresetIds = new Set<ColorFilterId>([
    "film_vintage_sharp",
    "film_cool",
    "ig_plum_rose_matte",
    "none",
  ]);
  const dualOptionsHtml = COLOR_PRESETS.filter((p) => dualPresetIds.has(p.id))
    .sort((a, b) => {
      const order: ColorFilterId[] = ["film_vintage_sharp", "film_cool", "ig_plum_rose_matte", "none"];
      return order.indexOf(a.id) - order.indexOf(b.id);
    })
    .map((p) => `<option value="${p.id}">${p.label}</option>`)
    .join("");
  const filterSel = $<HTMLSelectElement>("color-filter");
  const dualFilterSel = $<HTMLSelectElement>("dual-color-filter");
  filterSel.innerHTML = optionsHtml;
  dualFilterSel.innerHTML = dualOptionsHtml;
  applyPersistedSettings();

  $("mode-tab-highlight").addEventListener("click", () => switchMode("highlight"));
  $("mode-tab-dual").addEventListener("click", () => switchMode("dual"));

  filterSel.addEventListener("change", () => {
    const meta = COLOR_PRESETS.find((p) => p.id === filterSel.value);
    if (meta) {
      $<HTMLInputElement>("color-intensity").value = String(meta.defaultIntensity);
      $("color-intensity-val").textContent = `${meta.defaultIntensity}%`;
    }
    $("custom-lut-row").classList.toggle("hidden", filterSel.value !== "custom_cube");
    persistCurrentSettings();
    renderCurrentVideoFrame();
  });

  dualFilterSel.addEventListener("change", () => {
    const meta = COLOR_PRESETS.find((p) => p.id === dualFilterSel.value);
    if (meta) {
      $<HTMLInputElement>("dual-color-intensity").value = String(meta.defaultIntensity);
      $("dual-color-intensity-val").textContent = `${meta.defaultIntensity}%`;
    }
    persistCurrentSettings();
    renderDualPreviewFrame();
  });

  $("btn-pick-lut").addEventListener("click", () => $("lut-input").click());
  $("lut-input").addEventListener("change", async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      const parsed = parseCubeLut(txt);
      state.customLutContent = txt;
      state.gpu?.setCustomCubeLut(parsed);
      state.splitGpu?.setCustomCubeLut(parsed);
      $("lut-filename").textContent = `${parsed.title} (${parsed.size}³)`;
      filterSel.value = "custom_cube";
      renderCurrentVideoFrame();
      renderDualPreviewFrame();
      showToast(`Đã nạp 3D LUT ${file.name} lên GPU!`);
    } catch (err) {
      showToast((err as Error).message, true);
    }
  });

  $("color-intensity").addEventListener("input", () => {
    $("color-intensity-val").textContent = `${$<HTMLInputElement>("color-intensity").value}%`;
    persistCurrentSettings();
    renderCurrentVideoFrame();
  });

  $("dual-color-intensity").addEventListener("input", () => {
    $("dual-color-intensity-val").textContent = `${$<HTMLInputElement>("dual-color-intensity").value}%`;
    persistCurrentSettings();
    renderDualPreviewFrame();
  });

  $("aspect-mode").addEventListener("change", () => {
    updateSafeZoneVisibility();
    persistCurrentSettings();
    renderCurrentVideoFrame();
  });

  $("toggle-safezone").addEventListener("change", updateSafeZoneVisibility);
  $("pan-x").addEventListener("input", () => {
    $("pan-x-val").textContent = `${$<HTMLInputElement>("pan-x").value}%`;
    renderCurrentVideoFrame();
  });

  $("impact-mode").addEventListener("change", persistCurrentSettings);
  $("quality-preset").addEventListener("change", persistCurrentSettings);
  $("loop-short-music").addEventListener("change", persistCurrentSettings);

  [
    ["vol-game", "vol-game-val", "%"],
    ["vol-music", "vol-music-val", "%"],
    ["game-offset-ms", "game-offset-ms-val", "ms"],
  ].forEach(([sid, vid, unit]) => {
    $(sid).addEventListener("input", () => {
      const val = $<HTMLInputElement>(sid).value;
      $(vid).textContent = `${val}${unit}`;
      if (sid === "vol-music") {
        $<HTMLInputElement>("dual-vol-music").value = val;
        $("dual-vol-music-val").textContent = `${val}%`;
      }
      persistCurrentSettings();
    });
  });

  $("dual-vol-music").addEventListener("input", () => {
    const val = $<HTMLInputElement>("dual-vol-music").value;
    $("dual-vol-music-val").textContent = `${val}%`;
    $<HTMLInputElement>("vol-music").value = val;
    $("vol-music-val").textContent = `${val}%`;
    persistCurrentSettings();
  });

  document.querySelectorAll<HTMLButtonElement>(".offset-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const v = chip.dataset.offset || "0";
      $<HTMLInputElement>("game-offset-ms").value = v;
      $("game-offset-ms-val").textContent = `${v}ms`;
      document.querySelectorAll(".offset-chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
    });
  });

  $("video-dropzone").addEventListener("click", () => $("video-input").click());
  $("video-input").addEventListener("change", (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) void handleVideoFile(f);
  });

  $("audio-dropzone").addEventListener("click", () => $("audio-input").click());
  $("dual-audio-dropzone").addEventListener("click", () => $("audio-input").click());
  $("audio-input").addEventListener("change", (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) void handleAudioFile(f);
  });

  const saveVaultHandler = async () => {
    if (!state.musicRawFile || !state.musicAudio) {
      showToast("Hãy nạp một file nhạc trước khi lưu vào Kho.", true);
      return;
    }
    try {
      await saveFavoriteTrack(
        state.musicRawFile.name,
        state.musicRawFile.buffer,
        state.musicAudio.duration,
        state.musicRawFile.mimeType
      );
      await refreshVaultUI();
      showToast(`Đã lưu "${state.musicRawFile.name}" vào Kho nhạc tủ!`);
    } catch (err) {
      showToast((err as Error).message, true);
    }
  };
  $("btn-save-vault").addEventListener("click", () => void saveVaultHandler());
  $("btn-dual-save-vault").addEventListener("click", () => void saveVaultHandler());

  // Tab 2 Photo dropzones & controls
  $("photo-top-dropzone").addEventListener("click", () => $("photo-top-input").click());
  $("photo-top-input").addEventListener("change", (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) void handleDualPhotoFile("top", f);
  });
  $("photo-bottom-dropzone").addEventListener("click", () => $("photo-bottom-input").click());
  $("photo-bottom-input").addEventListener("change", (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) void handleDualPhotoFile("bottom", f);
  });
  $("photo-extra-dropzone").addEventListener("click", () => $("photo-extra-input").click());
  $("photo-extra-input").addEventListener("change", (e) => {
    const fl = (e.target as HTMLInputElement).files;
    if (fl && fl.length > 0) void handleExtraPhotoFiles(fl);
  });
  $("btn-photo-extra-clear").addEventListener("click", clearExtraPhotos);

  $("dual-archetype").addEventListener("change", () => {
    persistCurrentSettings();
    runAutoDirector();
  });
  document.querySelectorAll<HTMLButtonElement>("#vibe-grid button[data-vibe]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const vibe = btn.dataset.vibe as ArchetypeChoice;
      $<HTMLSelectElement>("dual-archetype").value = vibe;
      persistCurrentSettings();
      runAutoDirector();
    });
  });

  // Closed-by-default Advanced Drawer & Caption Modal wiring
  const advDrawer = $("advanced-drawer");
  const capModal = $("caption-modal");
  const openAdvanced = () => advDrawer.classList.remove("hidden");
  const closeAdvanced = () => advDrawer.classList.add("hidden");
  const openCapModal = () => capModal.classList.remove("hidden");
  const closeCapModal = () => capModal.classList.add("hidden");

  $("btn-open-advanced").addEventListener("click", openAdvanced);
  $("btn-open-advanced-hl").addEventListener("click", openAdvanced);
  $("btn-top-ai-settings").addEventListener("click", openAdvanced);
  $("btn-close-advanced").addEventListener("click", closeAdvanced);
  advDrawer.addEventListener("click", (e) => {
    if (e.target === advDrawer) closeAdvanced();
  });

  $("btn-open-caption-modal").addEventListener("click", openCapModal);
  $("btn-close-caption-modal").addEventListener("click", closeCapModal);
  capModal.addEventListener("click", (e) => {
    if (e.target === capModal) closeCapModal();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAdvanced();
      closeCapModal();
    }
  });
  ["fx-light-leak", "fx-dust", "fx-caption"].forEach((id) => {
    $(id).addEventListener("change", () => {
      persistCurrentSettings();
      state.captionRenderer?.invalidate();
      renderDualPreviewFrame();
    });
  });

  $("caption-case").addEventListener("change", () => {
    persistCurrentSettings();
    if ($<HTMLTextAreaElement>("caption-input").value.trim()) {
      applyCaptionsFromTextarea();
    }
  });
  $("btn-caption-apply").addEventListener("click", applyCaptionsFromTextarea);

  const syncDsCfg = () => {
    const visEl = document.getElementById("ds-vision-enabled") as HTMLInputElement | null;
    const saved = saveAiConfig({
      apiKey: $<HTMLInputElement>("ds-api-key").value,
      baseUrl: $<HTMLInputElement>("ds-base-url").value,
      model: $<HTMLInputElement>("ds-model").value,
      enableVision: visEl ? visEl.checked : true,
    });
    document.querySelectorAll<HTMLButtonElement>("#ai-preset-bar button[data-ai-preset]").forEach((btn) => {
      const p = AI_MODEL_PRESETS.find((x) => x.id === btn.dataset.aiPreset);
      const isMatch = p && p.id !== "custom" && saved.model.toLowerCase() === p.model.toLowerCase();
      btn.classList.toggle("active", Boolean(isMatch));
    });
    $("ds-status").textContent = saved.apiKey
      ? `Đã lưu key (${saved.model})`
      : `Chưa cấu hình Key (${saved.model})`;
  };
  document.querySelectorAll<HTMLButtonElement>("#ai-preset-bar button[data-ai-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = AI_MODEL_PRESETS.find((x) => x.id === btn.dataset.aiPreset);
      document.querySelectorAll<HTMLButtonElement>("#ai-preset-bar button[data-ai-preset]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      if (preset && preset.id !== "custom") {
        $<HTMLInputElement>("ds-base-url").value = preset.baseUrl;
        $<HTMLInputElement>("ds-model").value = preset.model;
      } else {
        $<HTMLInputElement>("ds-base-url").focus();
      }
      syncDsCfg();
    });
  });
  ["ds-api-key", "ds-base-url", "ds-model", "ds-vision-enabled"].forEach((id) => {
    document.getElementById(id)?.addEventListener("change", syncDsCfg);
  });
  $("btn-ds-test").addEventListener("click", async () => {
    syncDsCfg();
    $("ds-status").textContent = "Đang kiểm tra kết nối...";
    const res = await testAiConnection(loadAiConfig());
    $("ds-status").textContent = res.message;
    showToast(res.message, !res.ok);
  });

  $("btn-ds-direct").addEventListener("click", async () => {
    syncDsCfg();
    if (!state.dualTelemetry || !state.dualRecipe) {
      showToast("Hãy nạp nhạc trước để Auto-Director có dữ liệu cho Qwen AI!", true);
      return;
    }
    const cfg = loadAiConfig();
    $("auto-director-source").textContent = `Đang hỏi ${cfg.model}...`;
    const sampleImgs = cfg.enableVision
      ? compressImagesForVision([state.topBitmap, state.bottomBitmap], 512, 0.72)
      : [];
    const res = await directEditRecipeWithAi({
      cfg,
      telemetry: state.dualTelemetry,
      photoCount: Math.max(1, getDualPhotoCount() || 2),
      lyrics: $<HTMLTextAreaElement>("caption-input").value,
      imageDataUrls: sampleImgs,
      offlineRecipe: state.dualRecipe,
      clipDur: state.dualDurationSec,
      caseMode: $<HTMLSelectElement>("caption-case").value as CaptionCaseMode,
    });
    applyRecipeToControls(res.recipe, describeTelemetry(state.dualTelemetry));
    if (res.captions && res.captions.length > 0) {
      state.dualCaptions = res.captions;
      state.captionRenderer?.invalidate();
      renderCaptionList();
    }
    if (res.error) {
      $("auto-director-source").textContent = `Offline fallback (${res.error})`;
      showToast(`AI fallback Offline: ${res.error}`, true);
    } else if (res.source === "qwen" || res.source === "deepseek") {
      const visTag = res.visionUsed ? " · Vision" : "";
      showToast(`${cfg.model}${visTag} đã chọn Vibe: ${res.recipe.label}`);
    }
    renderDualPreviewFrame();
  });

  $("btn-caption-ai").addEventListener("click", async () => {
    syncDsCfg();
    const rawLyrics = $<HTMLTextAreaElement>("caption-input").value;
    if (!rawLyrics.trim()) {
      showToast("Hãy dán lời bài hát vào ô Cap trước!", true);
      return;
    }
    const cfg = loadAiConfig();
    if (!cfg.apiKey) {
      applyCaptionsFromTextarea();
      showToast("Chưa có AI Key — đã chia Cap 2 dòng Offline.");
      return;
    }
    $("ds-status").textContent = `Đang chia Cap 2 dòng với ${cfg.model}...`;
    const out = await requestAiCaptions({
      cfg,
      lyrics: rawLyrics,
      clipDur: state.dualDurationSec,
      dropTime: state.dualDropTime,
      bpm: state.dualBpm,
      caseMode: $<HTMLSelectElement>("caption-case").value as CaptionCaseMode,
    });
    if (out.captions && out.captions.length > 0) {
      state.dualCaptions = out.captions;
      state.captionRenderer?.invalidate();
      renderCaptionList();
      renderDualPreviewFrame();
      $("ds-status").textContent = `${cfg.model} chia xong ${out.captions.length} câu Cap`;
      showToast(`${cfg.model} đã chia ${out.captions.length} câu Cap 2 dòng!`);
    } else {
      applyCaptionsFromTextarea();
      $("ds-status").textContent = out.error ? `Fallback Offline (${out.error})` : "Fallback Offline";
    }
  });

  $("dual-top-zoom").addEventListener("input", () => {
    const v = Number($<HTMLInputElement>("dual-top-zoom").value);
    $("dual-top-zoom-val").textContent = `${v}%`;
    state.topTransform.zoom = v / 100;
    renderDualPreviewFrame();
  });
  $("dual-bottom-zoom").addEventListener("input", () => {
    const v = Number($<HTMLInputElement>("dual-bottom-zoom").value);
    $("dual-bottom-zoom-val").textContent = `${v}%`;
    state.bottomTransform.zoom = v / 100;
    renderDualPreviewFrame();
  });
  $("btn-focus-photo-1").addEventListener("click", () => focusDualPhoto(1));
  $("btn-focus-photo-2").addEventListener("click", () => focusDualPhoto(2));
  $("btn-dual-reset-xform").addEventListener("click", () => {
    state.topTransform = { panX: 0, panY: 0, zoom: 1.0 };
    state.bottomTransform = { panX: 0, panY: 0, zoom: 1.0 };
    $<HTMLInputElement>("dual-top-zoom").value = "100";
    $("dual-top-zoom-val").textContent = "100%";
    $<HTMLInputElement>("dual-bottom-zoom").value = "100";
    $("dual-bottom-zoom-val").textContent = "100%";
    renderDualPreviewFrame();
  });

  document.querySelectorAll<HTMLButtonElement>("#dual-duration-bar button[data-dur]").forEach((btn) => {
    btn.addEventListener("click", () => {
      stopDualPreview();
      const mode = (btn.dataset.dur as DualPhotoDurationMode) || "20";
      state.dualDurationMode = mode;
      if (mode === "custom" && state.musicAudio && state.dualCustomDurationSec > state.musicAudio.duration) {
        state.dualCustomDurationSec = Number(Math.max(3, state.musicAudio.duration).toFixed(1));
      }
      persistCurrentSettings();
      recomputeDualDurationAndBeats();
    });
  });
  $("dual-custom-duration").addEventListener("input", () => {
    stopDualPreview();
    state.dualDurationMode = "custom";
    state.dualCustomDurationSec = Number($<HTMLInputElement>("dual-custom-duration").value) || 20;
    persistCurrentSettings();
    recomputeDualDurationAndBeats();
  });
  $("dual-quality").addEventListener("change", persistCurrentSettings);
  $("dual-pulse-strength").addEventListener("change", () => {
    persistCurrentSettings();
    renderDualPreviewFrame();
  });
  document.querySelectorAll<HTMLButtonElement>("#dual-density-group button[data-density]").forEach((btn) => {
    btn.addEventListener("click", () => {
      stopDualPreview();
      const d = (btn.dataset.density as BeatDensity) || "1x";
      state.dualBeatDensity = d;
      document.querySelectorAll<HTMLButtonElement>("#dual-density-group button[data-density]").forEach((b) => {
        b.classList.toggle("active", b.dataset.density === d);
      });
      persistCurrentSettings();
      const cand = state.dualFullAnalysis?.dropCandidates[state.dualActiveCandIdx];
      applyDualWindowFromOffset(state.dualMusicStartOffset, cand?.globalDropTime);
      showToast(`Đã chuyển mật độ keyframe sang ${d}`);
    });
  });
  $("dual-flash-pct").addEventListener("input", () => {
    state.dualFlashPercent = Number($<HTMLInputElement>("dual-flash-pct").value);
    $("dual-flash-pct-val").textContent = `${state.dualFlashPercent}%`;
    persistCurrentSettings();
    renderDualPreviewFrame();
  });
  $("dual-p2-clean").addEventListener("change", () => {
    persistCurrentSettings();
    renderDualPreviewFrame();
  });
  $("dual-p2-tilt").addEventListener("change", () => {
    persistCurrentSettings();
    renderDualPreviewFrame();
  });
  $("dual-vignette").addEventListener("change", () => {
    persistCurrentSettings();
    renderDualPreviewFrame();
  });
  $("dual-transition-style").addEventListener("change", () => {
    persistCurrentSettings();
    renderDualPreviewFrame();
  });
  $("dual-p1-motion").addEventListener("change", () => {
    persistCurrentSettings();
    renderDualPreviewFrame();
  });
  $("dual-ai-enabled").addEventListener("change", () => {
    persistCurrentSettings();
    if (!$<HTMLInputElement>("dual-ai-enabled").checked) {
      if (state.dualFullAnalysis) state.dualFullAnalysis.aiDirection = null;
      $("dual-ai-status").textContent = "Offline Quantized Grid";
      recomputeDualDurationAndBeats();
    } else if ($<HTMLInputElement>("dual-ai-key").value.trim() && state.musicAudio) {
      void runAiMusicDirectorScan(false);
    }
  });
  $("dual-ai-key").addEventListener("input", () => {
    persistCurrentSettings();
  });
  $("btn-dual-ai-scan").addEventListener("click", () => {
    $<HTMLInputElement>("dual-ai-enabled").checked = true;
    persistCurrentSettings();
    void runAiMusicDirectorScan(false);
  });
  $("dual-kf-canvas").addEventListener("click", (e) => {
    stopDualPreview();
    const rect = $("dual-kf-canvas").getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const clickT = Number((ratio * state.dualDurationSec).toFixed(2));
    state.dualCurrentTimeSec = clickT;
    if (clickT >= 0.14 && clickT <= state.dualDurationSec - 0.14 && Math.abs(clickT - state.dualDropTime) > 0.14) {
      const hit = state.dualKickTimes.findIndex((t) => Math.abs(t - clickT) <= 0.14);
      if (hit >= 0) {
        const removed = state.dualKickTimes[hit];
        state.dualKickTimes = state.dualKickTimes.filter((_, idx) => idx !== hit);
        showToast(`Đã xóa nhịp Kick tại ${removed.toFixed(2)}s`);
      } else {
        state.dualKickTimes = [...state.dualKickTimes, clickT].sort((a, b) => a - b);
        showToast(`Đã thêm nhịp Kick tại ${clickT.toFixed(2)}s`);
      }
      $("dual-beat-info").textContent = formatDualBeatSummary();
    }
    drawDualKeyframeTimeline();
    renderDualPreviewFrame(clickT);
  });
  $("dual-music-mode").addEventListener("change", () => {
    stopDualPreview();
    persistCurrentSettings();
    if (!state.dualFullAnalysis) return;
    const m = $<HTMLSelectElement>("dual-music-mode").value as DualMusicStartMode;
    if (m === "auto_drop") {
      const cands = state.dualFullAnalysis.dropCandidates;
      const cand = cands[state.dualActiveCandIdx % cands.length];
      applyDualWindowFromOffset(cand.musicStartOffset, cand.globalDropTime);
    } else {
      applyDualWindowFromOffset(0);
    }
  });
  $("btn-dual-next-drop").addEventListener("click", () => {
    stopDualPreview();
    const analysis = state.dualFullAnalysis;
    if (!analysis || analysis.dropCandidates.length < 2) return;
    state.dualActiveCandIdx = (state.dualActiveCandIdx + 1) % analysis.dropCandidates.length;
    $<HTMLSelectElement>("dual-music-mode").value = "auto_drop";
    persistCurrentSettings();
    const cand = analysis.dropCandidates[state.dualActiveCandIdx];
    applyDualWindowFromOffset(cand.musicStartOffset, cand.globalDropTime);
    showToast(`Đã chuyển sang ${cand.label} · Bắt đầu ${formatMinSec(state.dualMusicStartOffset)}`);
  });
  $("dual-music-start").addEventListener("input", () => {
    stopDualPreview();
    const val = Number($<HTMLInputElement>("dual-music-start").value);
    applyDualWindowFromOffset(val);
  });
  $("dual-drop-time").addEventListener("input", () => {
    stopDualPreview();
    state.dualDropTime = Number($<HTMLInputElement>("dual-drop-time").value);
    $("dual-drop-val").textContent = `${state.dualDropTime.toFixed(1)}s`;
    const analysis = state.dualFullAnalysis;
    if (analysis?.workMono && analysis.workSampleRate) {
      const sr = analysis.workSampleRate;
      const i0 = Math.max(0, Math.floor(state.dualMusicStartOffset * sr));
      const i1 = Math.min(analysis.workMono.length, Math.ceil((state.dualMusicStartOffset + state.dualDurationSec) * sr));
      const slicePcm = analysis.workMono.subarray(i0, Math.max(i0 + 512, i1));
      const q = buildQuantizedKickGrid(slicePcm, sr, {
        dropTime: state.dualDropTime,
        clipDurationSec: state.dualDurationSec,
        beatDensity: state.dualBeatDensity,
        overrideBpm: analysis.aiDirection?.bpm,
        photo1Pace: analysis.aiDirection?.photo1Pace ?? "slow",
      });
      state.dualBpm = q.bpm;
      state.dualPhoto1KeyTimes = q.motionGridTimes;
      state.dualKickTimes = q.kickTimes;
    } else {
      const grid = pickMusicKeyframes(
        analysis
          ? analysis.allBeatTimes
              .filter((b) => b >= state.dualMusicStartOffset + 0.1 && b <= state.dualMusicStartOffset + state.dualDurationSec - 0.1)
              .map((b) => Number((b - state.dualMusicStartOffset).toFixed(3)))
          : state.dualBeatTimes,
        state.dualDropTime,
        state.dualDurationSec,
        analysis?.onsetEnv ?? analysis?.bassFluxEnv,
        analysis?.envFrameDt ?? 0.02,
        state.dualMusicStartOffset,
        state.dualBeatDensity
      );
      state.dualBpm = grid.bpm;
      state.dualPhoto1KeyTimes = grid.photo1KeyTimes;
      state.dualPhoto2BeatTimes = grid.photo2BeatTimes;
      state.dualBeatTimes = grid.beatTimes;
    }
    if (state.dualFullAnalysis) {
      $("dual-smart-summary").textContent = `Bắt đầu ${formatMinSec(state.dualMusicStartOffset)} → Drop tại ${state.dualDropTime.toFixed(1)}s`;
    }
    $("dual-beat-info").textContent = formatDualBeatSummary();
    drawDualKeyframeTimeline();
    renderDualPreviewFrame(state.dualDropTime);
  });

  // Direct touch/pointer pan on full-screen active photo in #dual-preview-canvas
  const dualCanvas = $<HTMLCanvasElement>("dual-preview-canvas");
  let dragSlot: "top" | "bottom" | null = null;
  let lastClientX = 0;
  let lastClientY = 0;
  dualCanvas.addEventListener("pointerdown", (e) => {
    stopDualPreview();
    dragSlot = state.dualCurrentTimeSec < state.dualDropTime ? "top" : "bottom";
    lastClientX = e.clientX;
    lastClientY = e.clientY;
    dualCanvas.setPointerCapture(e.pointerId);
  });
  dualCanvas.addEventListener("pointermove", (e) => {
    if (!dragSlot) return;
    const rect = dualCanvas.getBoundingClientRect();
    const dx = (e.clientX - lastClientX) / Math.max(1, rect.width);
    const dy = (e.clientY - lastClientY) / Math.max(1, rect.height);
    lastClientX = e.clientX;
    lastClientY = e.clientY;
    const target = dragSlot === "top" ? state.topTransform : state.bottomTransform;
    target.panX = Math.max(-0.45, Math.min(0.45, target.panX + dx));
    target.panY = Math.max(-0.45, Math.min(0.45, target.panY + dy));
    renderDualPreviewFrame();
  });
  const endDualDrag = () => {
    dragSlot = null;
  };
  dualCanvas.addEventListener("pointerup", endDualDrag);
  dualCanvas.addEventListener("pointercancel", endDualDrag);

  $("btn-dual-play").addEventListener("click", startDualPreview);
  $<HTMLInputElement>("dual-seek-bar").addEventListener("input", () => {
    stopDualPreview();
    renderDualPreviewFrame(Number($<HTMLInputElement>("dual-seek-bar").value));
  });

  // Hold-to-Compare in Tab 1 (canvas) and Tab 2 (dedicated button)
  const setCompare = (active: boolean) => {
    if (state.isBakedPreview && active) return;
    state.bypassColor = active;
    $("compare-badge").classList.toggle("hidden", !active);
    if (state.activeMode === "highlight") {
      renderCurrentVideoFrame();
    } else {
      renderDualPreviewFrame();
    }
  };
  const previewCanvas = $<HTMLCanvasElement>("preview-canvas");
  previewCanvas.addEventListener("pointerdown", () => {
    if (state.track) setCompare(true);
  });
  ["pointerup", "pointerleave", "pointercancel"].forEach((evt) => {
    previewCanvas.addEventListener(evt, () => {
      if (state.bypassColor) setCompare(false);
    });
  });

  const btnDualCmp = $("btn-dual-compare");
  btnDualCmp.addEventListener("pointerdown", () => setCompare(true));
  ["pointerup", "pointerleave", "pointercancel"].forEach((evt) => {
    btnDualCmp.addEventListener(evt, () => {
      if (state.bypassColor) setCompare(false);
    });
  });

  // Live WebGL2 playback loop for Highlight Tab
  const video = $<HTMLVideoElement>("source-video");
  const loop = () => {
    if (!video.paused && !video.ended && state.activeMode === "highlight") {
      renderCurrentVideoFrame();
      $<HTMLInputElement>("seek-bar").value = String(video.currentTime);
      $("timecode-text").textContent = formatTime(video.currentTime);
      drawCutMap();
      requestAnimationFrame(loop);
    }
  };
  video.addEventListener("play", () => {
    $("btn-play-pause").textContent = "|| Tạm dừng";
    requestAnimationFrame(loop);
  });
  video.addEventListener("pause", () => {
    $("btn-play-pause").innerHTML = "&#9654; Phát / Dừng";
  });
  video.addEventListener("seeked", () => {
    renderCurrentVideoFrame();
    $("timecode-text").textContent = formatTime(video.currentTime);
    drawCutMap();
  });

  $("btn-play-pause").addEventListener("click", () => {
    if (!state.track) return;
    if (video.paused) void video.play();
    else video.pause();
  });

  $<HTMLInputElement>("seek-bar").addEventListener("input", () => {
    if (!state.track) return;
    video.currentTime = Number($<HTMLInputElement>("seek-bar").value);
  });

  // Interactive Cut-Map (click toggles Keep/Cut & selects segment for -0.2s/+0.2s nudging)
  $("cutmap-canvas").addEventListener("click", (e) => {
    if (!state.track) return;
    const rect = $("cutmap-canvas").getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const clickTime = ratio * state.track.durationSec;
    video.currentTime = clickTime;
    switchTab("live");

    const hitIdx = state.segments.findIndex((s) => clickTime >= s.start && clickTime <= s.end);
    if (hitIdx >= 0) {
      state.selectedSegmentIdx = hitIdx;
      // Avoid toggling away the sole remaining kept segment if there is only 1 segment total
      if (state.segments.length > 1) {
        state.segments = toggleSegmentKeep(state.segments, hitIdx);
        syncSegmentsToKeepBad();
      }
      drawCutMap();
    }
  });

  $("btn-seg-toggle").addEventListener("click", () => {
    if (state.selectedSegmentIdx < 0) return;
    state.segments = toggleSegmentKeep(state.segments, state.selectedSegmentIdx);
    syncSegmentsToKeepBad();
    drawCutMap();
  });
  const applyEdgeNudge = (edge: "start" | "end", delta: number) => {
    if (!state.track || state.selectedSegmentIdx < 0) return;
    state.segments = nudgeSegmentEdge(
      state.segments,
      state.selectedSegmentIdx,
      edge,
      delta,
      state.track.durationSec
    );
    syncSegmentsToKeepBad();
    drawCutMap();
  };
  $("btn-seg-start-minus").addEventListener("click", () => applyEdgeNudge("start", -0.2));
  $("btn-seg-start-plus").addEventListener("click", () => applyEdgeNudge("start", 0.2));
  $("btn-seg-end-minus").addEventListener("click", () => applyEdgeNudge("end", -0.2));
  $("btn-seg-end-plus").addEventListener("click", () => applyEdgeNudge("end", 0.2));

  $("music-canvas").addEventListener("click", (e) => {
    if (!state.musicScan) return;
    const rect = $("music-canvas").getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    state.musicStartSec = Number((ratio * state.musicScan.durationSec).toFixed(2));
    drawMusicWaveform();
  });

  $("btn-preview-music").addEventListener("click", () => {
    if (!state.musicRawFile) return;
    if (state.musicAudioEl && !state.musicAudioEl.paused) {
      state.musicAudioEl.pause();
      $("btn-preview-music").textContent = "Nghe thử 5s";
      return;
    }
    const blob = new Blob([state.musicRawFile.buffer.slice(0)], { type: state.musicRawFile.mimeType });
    const url = URL.createObjectURL(blob);
    const a = new Audio(url);
    a.currentTime = state.musicStartSec;
    a.volume = Math.min(1, Number($<HTMLInputElement>("vol-music").value) / 100);
    state.musicAudioEl = a;
    void a.play();
    $("btn-preview-music").textContent = "Dừng";
    setTimeout(() => {
      a.pause();
      URL.revokeObjectURL(url);
      $("btn-preview-music").textContent = "Nghe thử 5s";
    }, 5000);
  });

  $("btn-scan-banners").addEventListener("click", async () => {
    if (!state.track) {
      showToast("Hãy chọn Video Game trước!", true);
      return;
    }
    const btn = $<HTMLButtonElement>("btn-scan-banners");
    btn.disabled = true;
    try {
      const res = await scanBannersHardware(state.track, (pct, msg) => setProgress(pct, msg));
      state.badSegments = res.badSegments;
      state.keepSegments = res.keepSegments;
      state.segments = buildTimelineSegments(res.keepSegments, res.badSegments, state.track.durationSec);
      state.selectedSegmentIdx = state.segments.length ? 0 : -1;
      drawCutMap();
      showToast(`Xong! Giữ ${res.keepSegments.length} đoạn sạch, loại ${res.badSegments.length} banner.`);
    } catch (err) {
      showToast((err as Error).message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-auto-sync").addEventListener("click", async () => {
    if (!state.track) {
      showToast("Hãy chọn Video Game trước!", true);
      return;
    }
    const btn = $<HTMLButtonElement>("btn-auto-sync");
    btn.disabled = true;
    try {
      const startSec = state.keepSegments[0]?.start || 0;
      const res = await estimateAutoSyncHardware(state.track, state.gameAudio, startSec, (m) =>
        setProgress(50, m)
      );
      if (res.reliable) {
        $<HTMLInputElement>("game-offset-ms").value = String(res.recommendedOffsetMs);
        $("game-offset-ms-val").textContent = `${res.recommendedOffsetMs}ms`;
      }
      setProgress(100, res.message);
      showToast(res.message, !res.reliable);
    } catch (err) {
      showToast((err as Error).message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-sync-5s").addEventListener("click", () => {
    if (!state.track) {
      showToast("Hãy chọn Video Game trước!", true);
      return;
    }
    if (state.syncStopFn) {
      state.syncStopFn();
      state.syncStopFn = null;
      $("btn-sync-5s").textContent = "Thử Sync 5s";
      return;
    }
    switchTab("live");
    const startSec = state.keepSegments[0]?.start || 0;
    const offsetMs = Number($<HTMLInputElement>("game-offset-ms").value || 0);
    const vol = Number($<HTMLInputElement>("vol-game").value) / 100;
    $("btn-sync-5s").textContent = "Dừng Sync";
    state.syncStopFn = playSyncTest5s(video, state.gameAudio, startSec, offsetMs, vol);
    setTimeout(() => {
      state.syncStopFn = null;
      $("btn-sync-5s").textContent = "Thử Sync 5s";
    }, 5200);
  });

  const handleExportResult = (result: Awaited<ReturnType<typeof exportHardwareMp4>>, filename: string) => {
    state.exportedBlob = result.blob;
    state.exportedFilename = filename;
    if (state.exportedUrl) URL.revokeObjectURL(state.exportedUrl);
    state.exportedUrl = URL.createObjectURL(result.blob);

    const expVideo = $<HTMLVideoElement>("exported-video");
    expVideo.src = state.exportedUrl;
    $("tab-exported").removeAttribute("disabled");
    switchTab("exported");
    $("btn-save-album").classList.remove("hidden");

    const diagEl = $("audio-diag");
    const pktCount = (result.audioPacketCount ?? 0).toLocaleString("vi-VN");
    diagEl.textContent =
      result.audioCodec === "aac"
        ? `Audio: ${result.audioEngineLabel || "AAC"} · ${pktCount} gói`
        : `Audio: Không có track tiếng`;
    diagEl.classList.remove("hidden", "error");

    playExportDoneChime();
    if (result.warning) showToast(result.warning);
    showToast(`Xuất xong ${result.width}x${result.height} @ ${result.fps}fps (${(result.blob.size / 1048576).toFixed(1)}MB)!`);
  };

  const runWithExportLock = async (
    task: (signal: AbortSignal) => Promise<{ res: Awaited<ReturnType<typeof exportHardwareMp4>>; filename: string }>
  ) => {
    const btnHighlight = $<HTMLButtonElement>("btn-export");
    const btnDual = $<HTMLButtonElement>("btn-dual-export");
    const btnCancel = $<HTMLButtonElement>("btn-cancel");
    btnHighlight.disabled = true;
    btnDual.disabled = true;
    btnCancel.classList.remove("hidden");

    const ac = new AbortController();
    state.exportAbort = ac;
    const diagEl = $("audio-diag");
    diagEl.classList.add("hidden");
    diagEl.classList.remove("error");

    const wakeLock = await acquireWakeLock();
    try {
      const { res, filename } = await task(ac.signal);
      handleExportResult(res, filename);
    } catch (err) {
      const msg = (err as Error).message;
      diagEl.textContent = `Lỗi Audio/Export: ${msg}`;
      diagEl.classList.add("error");
      diagEl.classList.remove("hidden");
      setProgress(0, msg);
      showToast(msg, true);
    } finally {
      releaseWakeLock(wakeLock);
      btnHighlight.disabled = false;
      btnDual.disabled = false;
      btnCancel.classList.add("hidden");
      state.exportAbort = null;
    }
  };

  // Export Tab 1 Highlight Video
  $("btn-export").addEventListener("click", () => {
    if (!state.track) {
      showToast("Hãy chọn Video Game trước!", true);
      return;
    }
    if (!state.keepSegments.length) {
      showToast("Tất cả các đoạn đang bị Cắt (Đỏ) — hãy giữ ít nhất 1 đoạn Xanh!", true);
      return;
    }
    void runWithExportLock(async (signal) => {
      const res = await exportHardwareMp4({
        track: state.track!,
        keepSegments: state.keepSegments,
        cutTimestamps: computeCutTimestamps(state.keepSegments),
        impactMode: $<HTMLSelectElement>("impact-mode").value as ImpactMode,
        panX: Number($<HTMLInputElement>("pan-x").value || 0) / 100,
        gameAudio: state.gameAudio,
        musicAudio: state.musicAudio,
        musicStartSec: state.musicStartSec,
        gameVolume: Number($<HTMLInputElement>("vol-game").value) / 100,
        musicVolume: Number($<HTMLInputElement>("vol-music").value) / 100,
        gameAudioOffsetMs: Number($<HTMLInputElement>("game-offset-ms").value || 0),
        loopShortMusic: $<HTMLInputElement>("loop-short-music").checked,
        forceFallbackAudio,
        aspectMode: $<HTMLSelectElement>("aspect-mode").value as AspectMode,
        quality: $<HTMLSelectElement>("quality-preset").value as QualityPreset,
        colorFilter: filterSel.value as ColorFilterId,
        colorIntensity: Number($<HTMLInputElement>("color-intensity").value) / 100,
        customLutContent: state.customLutContent,
        signal,
        onProgress: (p) => setProgress(p.percent, p.message, p.speedX),
      });
      return { res, filename: "BeatCut_Highlight_HW.mp4" };
    });
  });

  // Export Tab 2 Sequential 2-Photo (supports 2 separate photos or 1 photo used for both slots)
  $("btn-dual-export").addEventListener("click", () => {
    const effTop = state.topBitmap ?? state.bottomBitmap;
    const effBot = state.bottomBitmap ?? state.topBitmap;
    if (!effTop || !effBot) {
      showToast("Hãy chọn ít nhất 1 ảnh trước!", true);
      return;
    }
    const effTopXf = state.topBitmap ? state.topTransform : state.bottomTransform;
    const effBotXf = state.bottomBitmap ? state.bottomTransform : state.topTransform;
    stopDualPreview();
    void runWithExportLock(async (signal) => {
      const res = await exportDualPhotoVideo({
        topImage: effTop,
        bottomImage: effBot,
        topTransform: { ...effTopXf },
        bottomTransform: { ...effBotXf },
        musicAudio: state.musicAudio,
        musicStartSec: state.dualMusicStartOffset,
        musicVolume: Number($<HTMLInputElement>("dual-vol-music").value) / 100,
        loopShortMusic: true,
        forceFallbackAudio,
        durationSec: state.dualDurationSec,
        beatTimes: state.dualBeatTimes,
        photo1KeyTimes: state.dualPhoto1KeyTimes,
        photo2BeatTimes: state.dualPhoto2BeatTimes,
        motionGridTimes: state.dualPhoto1KeyTimes,
        kickTimes: state.dualKickTimes,
        bpm: state.dualBpm,
        dropTime: state.dualDropTime,
        pulseStrength: $<HTMLSelectElement>("dual-pulse-strength").value as PulseStrength,
        flashIntensity: state.dualFlashPercent / 19,
        photo2KeepOriginalColor: $<HTMLInputElement>("dual-p2-clean").checked,
        photo2SmoothTilt: $<HTMLInputElement>("dual-p2-tilt").checked,
        vignetteEnabled: $<HTMLInputElement>("dual-vignette").checked,
        transitionStyle: $<HTMLSelectElement>("dual-transition-style").value as TransitionStyle,
        photo1MotionStrength: $<HTMLSelectElement>("dual-p1-motion").value as Photo1MotionStrength,
        quality: $<HTMLSelectElement>("dual-quality").value as DualPhotoQuality,
        colorFilter: dualFilterSel.value as ColorFilterId,
        colorIntensity: Number($<HTMLInputElement>("dual-color-intensity").value) / 100,
        customLutContent: state.customLutContent,
        extraImages: state.extraBitmaps,
        photoCount: Math.max(1, getDualPhotoCount() || 2),
        recipe: state.dualRecipe ?? undefined,
        captions: state.dualCaptions,
        stutterTimes: state.dualTelemetry?.stutterTimes,
        fxToggles: getCurrentFxToggles(),
        signal,
        onProgress: (p) => setProgress(p.percent, p.message, p.speedX),
      });
      return { res, filename: "BeatCut_2AnhTheoNhip.mp4" };
    });
  });

  $("btn-cancel").addEventListener("click", () => {
    state.exportAbort?.abort();
  });

  $("btn-save-album").addEventListener("click", async () => {
    if (!state.exportedBlob || !state.exportedUrl) return;
    const file = new File([state.exportedBlob], state.exportedFilename, { type: "video/mp4" });
    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (isMobile && navigator.share && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: "BeatCut Studio HW" });
        return;
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
      }
    }
    const a = document.createElement("a");
    a.href = state.exportedUrl;
    a.download = state.exportedFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  $("tab-live").addEventListener("click", () => switchTab("live"));
  $("tab-exported").addEventListener("click", () => switchTab("exported"));
}

setupEnvironmentAndPWA();
initGpuProcessors();
wireEvents();
runAutoDirector();
drawCutMap();
void refreshVaultUI();
