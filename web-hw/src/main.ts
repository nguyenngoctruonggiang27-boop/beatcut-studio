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
import { chooseAutoEditRecipe } from "./engine/autoDirector";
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
import { exportDualPhotoVideo, exportHardwareMp4 } from "./engine/exporter";
import {
  DEFAULT_USER_SETTINGS,
  deleteFavoriteTrack,
  getFavoriteTrack,
  listFavoriteTracks,
  loadAiConfig,
  loadUserSettings,
  saveAiConfig,
  saveFavoriteTrack,
  saveUserSettings,
} from "./engine/storage";
import { BUILTIN_TEMPLATES, type TemplateBlueprint, type TemplateCategory } from "./engine/templateLibrary";
import { generateTemplatesForMusic, type GeneratedTemplate } from "./engine/templateGenerator";
import {
  deleteUserTemplate,
  extractUserTemplateFromProject,
  loadUserTemplates,
  saveUserTemplate,
  syncUserTemplatesFromPc,
} from "./engine/userTemplates";
import {
  StudioTimelineStore,
  buildProjectFromTemplate,
  evaluateProjectAt,
  type EditProject,
} from "./engine/studioTimelineStore";
import { playSfxPreview } from "./engine/sfxSynth";
import {
  computeHlKeepTime,
  resolveEffectiveKeepSegments,
  shouldResyncLiveAudio,
} from "./engine/hlLiveSync";
import { StudioEditorUI } from "./ui/studioEditorUi";
import { syncDualTimingUI } from "./ui/timingSync";
import { bindDebouncedRangeSlider } from "./ui/sliderDebounce";
import {
  formatManualLockLabel,
  lockManualMusicStart,
  resetMusicStartToAuto,
  type MusicStartLockMode,
} from "./ui/musicStartLock";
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

type ScreenMode = "templates" | "editor" | "highlight";

interface DualPlaySession {
  rafId: number;
  ctx: AudioContext | null;
  source: AudioBufferSourceNode | null;
  startedAtPerf: number;
  startOffsetSec: number;
  playedSfxIds: Set<string>;
}

interface PhotoSlotData {
  bitmap: ImageBitmap;
  name: string;
  thumbUrl: string;
  transform: PhotoTransform;
}

interface AppState {
  activeScreen: ScreenMode;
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
  musicDecodePromise: Promise<void> | null;
  musicTracks: ExtractedAudioTrackMeta[];
  musicAudibleIndices: number[];
  musicSelectedTrack: number | "mix";
  musicScan: MusicScanResult | null;
  musicStartSec: number;
  hlMusicLockMode: MusicStartLockMode;
  hlMusicStandalone: boolean;
  hlStandaloneTimer: ReturnType<typeof setTimeout> | null;
  hlLiveRafId: number;
  hlLastJumpAt: number;
  customLutContent: string | null;
  gpu: WebGL2ColorProcessor | null;
  splitGpu: PhotoMotionRenderer | null;
  bypassColor: boolean;
  isBakedPreview: boolean;
  exportAbort: AbortController | null;
  syncStopFn: (() => void) | null;
  musicAudioEl: HTMLAudioElement | null;
  musicObjectUrl: string | null;
  auditionAudio: { ctx: AudioContext; src: AudioBufferSourceNode } | null;
  deferredPrompt: (Event & { prompt?: () => Promise<void> }) | null;
  vaultTracks: FavoriteTrackMeta[];

  // Standalone Template & Studio state
  photos: (PhotoSlotData | null)[];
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
  dualMusicLockMode: MusicStartLockMode;
  dualBeatDensity: BeatDensity;
  dualFlashPercent: number;
  dualFullAnalysis: FullTrackDualAnalysis | null;
  dualTelemetry: MusicTelemetry | null;
  dualRecipe: EditRecipe | null;
  dualCaptions: CaptionCue[];
  captionRenderer: CaptionRenderer | null;
  dualActiveCandIdx: number;
  dualPlay: DualPlaySession | null;

  userTemplates: TemplateBlueprint[];
  generatedTemplates: GeneratedTemplate[];
  selectedTemplateId: string;
  templateFilterCategory: "all" | TemplateCategory;
  waveformPeaks: number[];
}

function makeDefaultFallbackProject(): EditProject {
  const bp = BUILTIN_TEMPLATES[2];
  const fallbackTel: MusicTelemetry = {
    bpm: 124,
    introDuration: 6,
    dropTime: 6,
    clipDurationSec: 20,
    dropContrastDb: 6.5,
    hasStrongDrop: true,
    hasStutterIntro: false,
    stutterTimes: [],
    kickCoverageRatio: 0.75,
    energyTimeline: [],
    preDropEnergy: 0.3,
    postDropEnergy: 0.75,
  };
  const recipe = chooseAutoEditRecipe(fallbackTel, 2, bp.archetype);
  return buildProjectFromTemplate(
    bp,
    {
      trackDurationSec: 20,
      clipDurationSec: 20,
      musicStartOffset: 0,
      dropTime: 6,
      bpm: 124,
      beatTimes: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8],
      photo1KeyTimes: [0, 0.9, 1.8, 2.7, 3.6, 4.5, 5.4, 6],
      photo2BeatTimes: [6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10, 10.5, 11, 11.5, 12],
      motionGridTimes: [0, 0.9, 1.8, 2.7, 3.6, 4.5, 5.4, 6],
      kickTimes: [6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10],
      allKickTimes: [],
      allBeatTimes: [],
      dropCandidates: [{ globalDropTime: 6, musicStartOffset: 0, dropTime: 6, leadInSec: 6, score: 1, label: "Cao trào #1" }],
      activeCandidateIndex: 0,
    },
    recipe,
    2
  );
}

const timelineStore = new StudioTimelineStore(makeDefaultFallbackProject());
let editorUi: StudioEditorUI | null = null;

const state: AppState = {
  activeScreen: "templates",
  track: null,
  sourceUrl: null,
  exportedBlob: null,
  exportedUrl: null,
  exportedFilename: "BeatCut_Studio.mp4",
  segments: [],
  selectedSegmentIdx: -1,
  keepSegments: [],
  badSegments: [],
  gameAudio: null,
  musicAudio: null,
  musicRawFile: null,
  musicSourceFile: null,
  musicDecodePromise: null,
  musicTracks: [],
  musicAudibleIndices: [],
  musicSelectedTrack: 0,
  musicScan: null,
  musicStartSec: 0,
  hlMusicLockMode: "auto",
  hlMusicStandalone: false,
  hlStandaloneTimer: null,
  hlLiveRafId: 0,
  hlLastJumpAt: 0,
  customLutContent: null,
  gpu: null,
  splitGpu: null,
  bypassColor: false,
  isBakedPreview: false,
  exportAbort: null,
  syncStopFn: null,
  musicAudioEl: null,
  musicObjectUrl: null,
  auditionAudio: null,
  deferredPrompt: null,
  vaultTracks: [],
  photos: [null, null, null, null, null],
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
  dualMusicLockMode: "auto",
  dualBeatDensity: "1x",
  dualFlashPercent: 19,
  dualFullAnalysis: null,
  dualTelemetry: null,
  dualRecipe: null,
  dualCaptions: [],
  captionRenderer: null,
  dualActiveCandIdx: 0,
  dualPlay: null,
  userTemplates: loadUserTemplates(),
  generatedTemplates: [],
  selectedTemplateId: BUILTIN_TEMPLATES[2].id,
  templateFilterCategory: "all",
  waveformPeaks: [],
};

const forceFallbackAudio =
  new URLSearchParams(window.location.search).get("forceFallbackAudio") === "1";

function configureIosPlaybackAudioSession(): void {
  if (typeof navigator !== "undefined" && "audioSession" in navigator) {
    try {
      (navigator as unknown as { audioSession: { type: string } }).audioSession.type = "playback";
    } catch {
      // ignore unsupported audioSession
    }
  }
}

function getPreviewAudioEl(): HTMLAudioElement | null {
  return document.getElementById("preview-music-audio") as HTMLAudioElement | null;
}

function getSafeVolumeScale(inputId: string, fallback = 1.0, max = 1.5): number {
  const el = document.getElementById(inputId) as HTMLInputElement | null;
  if (!el || el.value === "") return fallback;
  const parsed = Number(el.value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(max, parsed / 100));
}

function getSafeVolume01(inputId: string, fallback = 1.0): number {
  return Math.max(0, Math.min(1, getSafeVolumeScale(inputId, fallback, 1.0)));
}

function blurActiveElement(): void {
  try {
    (document.activeElement as HTMLElement | null)?.blur?.();
  } catch {
    // ignore
  }
}

function attachPreviewMusicObjectUrl(file: File | Blob): string {
  const nextUrl = URL.createObjectURL(file);
  if (state.musicObjectUrl && state.musicObjectUrl !== nextUrl) {
    URL.revokeObjectURL(state.musicObjectUrl);
  }
  state.musicObjectUrl = nextUrl;
  const previewAudioEl = getPreviewAudioEl();
  if (previewAudioEl) {
    previewAudioEl.setAttribute("playsinline", "");
    previewAudioEl.setAttribute("webkit-playsinline", "");
    previewAudioEl.preload = "auto";
    const volId = state.activeScreen === "highlight" ? "vol-music" : "dual-vol-music";
    const vol = getSafeVolume01(volId, 1.0);
    previewAudioEl.volume = vol;
    previewAudioEl.muted = vol <= 0.001;
    previewAudioEl.src = nextUrl;
    try {
      previewAudioEl.load();
    } catch {
      // ignore load() errors in test envs
    }
  }
  return nextUrl;
}

function syncMusicLockBadgesUI(): void {
  const dualRow = document.getElementById("dual-music-lock-row");
  const dualBadge = document.getElementById("dual-music-lock-badge");
  const isDualManual = state.dualMusicLockMode === "manual";
  if (dualRow) dualRow.classList.toggle("hidden", !isDualManual);
  if (dualBadge && isDualManual) dualBadge.textContent = formatManualLockLabel(state.dualMusicStartOffset);

  const hlRow = document.getElementById("hl-music-lock-row");
  const hlBadge = document.getElementById("hl-music-lock-badge");
  const isHlManual = state.hlMusicLockMode === "manual";
  if (hlRow) hlRow.classList.toggle("hidden", !isHlManual);
  if (hlBadge && isHlManual) hlBadge.textContent = formatManualLockLabel(state.musicStartSec);
}

function syncSettingsDrawerScope(): void {
  const isHighlight = state.activeScreen === "highlight";
  document.querySelectorAll<HTMLElement>("#advanced-drawer [data-settings-scope='photo']").forEach((el) => {
    el.classList.toggle("hidden", isHighlight);
  });
  document.querySelectorAll<HTMLElement>("#advanced-drawer [data-settings-scope='highlight']").forEach((el) => {
    el.classList.toggle("hidden", !isHighlight);
  });
}

const webLogEntries: string[] = [];

function appendWebLog(msg: string, isError = false): void {
  const clean = String(msg || "").trim();
  if (!clean) return;
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  webLogEntries.push(`[${hh}:${mm}:${ss}]${isError ? " [Lỗi]" : ""} ${clean}`);
  if (webLogEntries.length > 20) webLogEntries.shift();
  const logBox = document.getElementById("web-log-box");
  if (logBox) {
    logBox.textContent = webLogEntries.join("\n");
    logBox.scrollTop = logBox.scrollHeight;
  }
}

function showToast(msg: string, isError = false): void {
  appendWebLog(msg, isError);
  const box = $("toast-box");
  const el = document.createElement("div");
  el.className = `toast${isError ? " error" : ""}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function setProgress(pct: number, msg: string, speedX = 0): void {
  const clamped = Math.max(0, Math.min(100, pct));
  const dualFill = document.getElementById("dual-btn-prog-fill");
  const hlFill = document.getElementById("hl-btn-prog-fill");
  const dualLbl = document.getElementById("dual-btn-label");
  const hlLbl = document.getElementById("hl-btn-label");
  if (state.exportAbort && clamped > 0 && clamped < 100) {
    if (dualFill) dualFill.style.width = `${clamped}%`;
    if (hlFill) hlFill.style.width = `${clamped}%`;
    if (dualLbl) dualLbl.textContent = `Đang lưu video... ${Math.round(clamped)}%`;
    if (hlLbl) hlLbl.textContent = `Đang lưu video... ${Math.round(clamped)}%`;
  } else {
    if (dualFill) dualFill.style.width = "0%";
    if (hlFill) hlFill.style.width = "0%";
    if (dualLbl) dualLbl.textContent = "Lưu Video (HD)";
    if (hlLbl) hlLbl.textContent = "Lưu Video (HD)";
  }
  $("progress-msg").textContent = msg;
  $("progress-stat").textContent =
    speedX > 0.1 ? `${Math.round(pct)}% · ${speedX.toFixed(1)}x` : `${Math.round(pct)}%`;
  const dualBar = document.getElementById("dual-export-status-bar");
  const dualMsg = document.getElementById("dual-export-status-msg");
  if (dualMsg) dualMsg.textContent = msg;
  if (dualBar && state.exportAbort) dualBar.classList.remove("hidden");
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
    if (nav.wakeLock?.request) return await nav.wakeLock.request("screen");
  } catch {
    // ignore
  }
  return null;
}

function releaseWakeLock(sentinel: WakeLockSentinel | null): void {
  try {
    void sentinel?.release().catch(() => {});
  } catch {
    // ignore
  }
}

function playExportDoneChime(): void {
  try {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    g.connect(ctx.destination);
    const osc = ctx.createOscillator();
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.setValueAtTime(1174.66, now + 0.09);
    osc.connect(g);
    osc.start(now);
    osc.stop(now + 0.36);
    setTimeout(() => void ctx.close().catch(() => {}), 500);
  } catch {
    // ignore
  }
}

function setupEnvironmentAndPWA(): void {
  configureIosPlaybackAudioSession();
  const ua = navigator.userAgent || "";
  const isInAppWebView = /Zalo|FBAN|FBAV|Messenger|Instagram|Line|TikTok/i.test(ua);
  const missingWebCodecs =
    typeof VideoDecoder === "undefined" || typeof VideoEncoder === "undefined";
  if (isInAppWebView || missingWebCodecs) $("webview-warning").classList.remove("hidden");
  $("btn-dismiss-warn").addEventListener("click", () => $("webview-warning").classList.add("hidden"));

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
  }

  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;
  if (!isStandalone) {
    if (/iPhone|iPad|iPod/i.test(ua)) {
      $("pwa-banner-text").textContent = "Trên iPhone: bấm Chia sẻ -> Thêm vào MH chính.";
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
  $("btn-pwa-dismiss").addEventListener("click", () => $("pwa-banner").classList.add("hidden"));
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
    $("gpu-badge").textContent = typeof VideoEncoder === "undefined" ? "Đang chờ trình duyệt" : "Sẵn sàng";
  } catch (err) {
    $("gpu-badge").textContent = "Lỗi đồ họa";
    showToast((err as Error).message, true);
  }
}

function syncPhotosToLegacyAndGpu(): void {
  const active = state.photos.filter((p): p is PhotoSlotData => p !== null);
  state.topBitmap = active[0]?.bitmap ?? null;
  state.bottomBitmap = active[1]?.bitmap ?? null;
  state.extraBitmaps = active.slice(2, 5).map((p) => p.bitmap);
  state.topTransform = active[0]?.transform ?? { panX: 0, panY: 0, zoom: 1.0 };
  state.bottomTransform = active[1]?.transform ?? { panX: 0, panY: 0, zoom: 1.0 };

  if (state.splitGpu && active.length > 0) {
    active.slice(0, 5).forEach((p, idx) => {
      state.splitGpu?.setPhotoImage(idx, p.bitmap, p.bitmap.width, p.bitmap.height);
    });
    if (active.length === 1) {
      state.splitGpu.setPhotoImage(1, active[0].bitmap, active[0].bitmap.width, active[0].bitmap.height);
    }
  }

  // Update visual strip tiles
  const t1 = document.getElementById("thumb-photo-1") as HTMLImageElement | null;
  const t2 = document.getElementById("thumb-photo-2") as HTMLImageElement | null;
  const tEx = document.getElementById("thumb-photo-extra") as HTMLImageElement | null;
  const p0 = state.photos[0];
  const p1 = state.photos[1];
  const pEx = state.photos.slice(2).find((x): x is PhotoSlotData => x !== null) ?? null;
  if (t1) {
    t1.src = p0?.thumbUrl || "";
    t1.classList.toggle("hidden", !p0);
  }
  document.getElementById("photo-top-dropzone")?.classList.toggle("loaded", Boolean(p0));
  const topLbl = document.getElementById("photo-top-label");
  if (topLbl) topLbl.textContent = p0 ? p0.name : "+ Ảnh 1";
  const topMeta = document.getElementById("photo-top-meta");
  if (topMeta) topMeta.textContent = p0 ? `${p0.bitmap.width}×${p0.bitmap.height}` : "Mở đầu";

  if (t2) {
    t2.src = p1?.thumbUrl || "";
    t2.classList.toggle("hidden", !p1);
  }
  document.getElementById("photo-bottom-dropzone")?.classList.toggle("loaded", Boolean(p1));
  const botLbl = document.getElementById("photo-bottom-label");
  if (botLbl) botLbl.textContent = p1 ? p1.name : "+ Ảnh 2";
  const botMeta = document.getElementById("photo-bottom-meta");
  if (botMeta) botMeta.textContent = p1 ? `${p1.bitmap.width}×${p1.bitmap.height}` : "Sau cao trào";

  if (tEx) {
    tEx.src = pEx?.thumbUrl || "";
    tEx.classList.toggle("hidden", !pEx);
  }
  const extraCount = state.photos.slice(2).filter(Boolean).length;
  document.getElementById("photo-extra-dropzone")?.classList.toggle("loaded", extraCount > 0);
  const exMeta = document.getElementById("photo-extra-meta");
  if (exMeta) exMeta.textContent = extraCount > 0 ? `Đã chọn ${extraCount}/3 ảnh` : "0/3 phụ";
  document.getElementById("btn-photo-clear-all")?.classList.toggle("hidden", extraCount === 0);
  updateEmptyHint();
}

function getDualPhotoCount(): number {
  return state.photos.filter(Boolean).length;
}

function computeWaveformPeaksFromMusic(): number[] {
  if (!state.musicAudio) return [];
  const ch = state.musicAudio.getChannelData(0);
  const sr = state.musicAudio.sampleRate;
  const winStart = state.dualMusicStartOffset;
  const dur = Math.max(1, state.dualDurationSec);
  const bars = 88;
  const peaks: number[] = [];
  for (let i = 0; i < bars; i++) {
    const t = winStart + ((i + 0.5) / bars) * dur;
    const wrapped = t % Math.max(0.1, state.musicAudio.duration);
    const s0 = Math.max(0, Math.floor((wrapped - 0.04) * sr));
    const s1 = Math.min(ch.length, Math.ceil((wrapped + 0.04) * sr));
    let pk = 0;
    const stride = Math.max(1, Math.floor((s1 - s0) / 14));
    for (let s = s0; s < s1; s += stride) {
      const a = Math.abs(ch[s]);
      if (a > pk) pk = a;
    }
    peaks.push(pk);
  }
  return peaks;
}

function regenerateTemplatesForCurrentMusic(): void {
  const analysis: FullTrackDualAnalysis = state.dualFullAnalysis
    ? {
        ...state.dualFullAnalysis,
        clipDurationSec: state.dualDurationSec,
        dropTime: state.dualDropTime,
        bpm: state.dualBpm,
        musicStartOffset: state.dualMusicStartOffset,
        kickTimes: state.dualKickTimes,
        motionGridTimes: state.dualPhoto1KeyTimes,
      }
    : {
        trackDurationSec: state.musicAudio?.duration ?? state.dualDurationSec,
        clipDurationSec: state.dualDurationSec,
        musicStartOffset: state.dualMusicStartOffset,
        dropTime: state.dualDropTime,
        bpm: state.dualBpm,
        beatTimes: state.dualBeatTimes,
        photo1KeyTimes: state.dualPhoto1KeyTimes,
        photo2BeatTimes: state.dualPhoto2BeatTimes,
        motionGridTimes: state.dualPhoto1KeyTimes,
        kickTimes: state.dualKickTimes,
        allKickTimes: [],
        allBeatTimes: [],
        dropCandidates: [
          {
            globalDropTime: state.dualDropTime,
            musicStartOffset: state.dualMusicStartOffset,
            dropTime: state.dualDropTime,
            leadInSec: state.dualDropTime,
            score: 1,
            label: "Cao trào #1",
          },
        ],
        activeCandidateIndex: 0,
      };

  const telemetry = state.musicAudio
    ? analyzeMusicTelemetry(audioBufferToMono(state.musicAudio), state.musicAudio.sampleRate, analysis)
    : buildFallbackTelemetry();
  state.dualTelemetry = telemetry;

  const photoCount = Math.max(1, getDualPhotoCount() || 2);
  state.waveformPeaks = computeWaveformPeaksFromMusic();

  const generated = generateTemplatesForMusic(
    telemetry,
    analysis,
    photoCount,
    state.userTemplates,
    {
      name: state.musicRawFile?.name ?? "Nhạc đang chọn",
      waveformPeaks: state.waveformPeaks,
      volume: getSafeVolumeScale("dual-vol-music", 1.0, 1.5),
      loopShortMusic: $<HTMLInputElement>("loop-short-music").checked,
    }
  );

  // Preserve current captions across template changes
  if (state.dualCaptions.length > 0) {
    generated.forEach((g) => {
      g.project.captionBlocks = state.dualCaptions.map((c, idx) => ({
        id: `cap_${idx + 1}`,
        startSec: c.start,
        endSec: c.end,
        line1: c.line1,
        line2: c.line2,
        fontSizeScale: 1.0,
        yPercent: 78,
        style: g.blueprint.captionStyle,
      }));
    });
  }

  state.generatedTemplates = generated;

  // Keep user's selected template if it still exists, otherwise auto-select #1 ("Hợp nhất")
  const active =
    generated.find((g) => g.blueprint.id === state.selectedTemplateId) ?? generated[0];
  if (active) {
    applyGeneratedTemplate(active, true);
  } else {
    renderTemplateGallery();
  }
}

function applyGeneratedTemplate(item: GeneratedTemplate, resetHistory = false): void {
  state.selectedTemplateId = item.blueprint.id;
  state.dualRecipe = item.recipe;
  timelineStore.setProject(item.project, resetHistory);

  $("template-match-summary").textContent = item.isBestMatch
    ? `Gợi ý: ${item.blueprint.name}`
    : item.blueprint.name;
  const synced = syncDualTimingUI({
    durationSec: item.project.durationSec,
    musicStartOffset: state.dualMusicLockMode === "manual" ? state.dualMusicStartOffset : item.project.audioTrack.musicStartOffset,
    musicDurationSec: state.musicAudio?.duration ?? 0,
    dropTimeInClip: item.project.audioTrack.dropTime,
    kickCount: state.dualKickTimes.length,
    hasMusic: Boolean(state.musicAudio),
  });
  state.dualDropTime = synced.dropTimeInClip;
  state.dualMusicStartOffset = synced.musicStartOffset;
  item.project.audioTrack.dropTime = synced.dropTimeInClip;
  item.project.audioTrack.musicStartOffset = synced.musicStartOffset;
  syncMusicLockBadgesUI();

  renderTemplateGallery();
  renderDualPreviewFrame(state.dualCurrentTimeSec);
}

function renderTemplateGallery(): void {
  const grid = $("template-gallery-grid");
  grid.innerHTML = "";
  const coverUrl = state.photos[0]?.thumbUrl || state.photos[1]?.thumbUrl || "";
  const cat = state.templateFilterCategory;
  const list = state.generatedTemplates.filter((item) => {
    if (cat === "all") return true;
    return item.blueprint.category === cat;
  });

  if (list.length === 0) {
    const empty = document.createElement("div");
    empty.className = "dz-sub";
    empty.style.gridColumn = "span 2";
    empty.style.padding = "12px 4px";
    empty.textContent =
      cat === "mine"
        ? "Chưa có mẫu riêng nào. Hãy bấm Chỉnh tay thêm rồi Lưu làm Mẫu riêng!"
        : "Không có mẫu phù hợp trong nhóm này.";
    grid.appendChild(empty);
    return;
  }

  list.forEach((item) => {
    const card = document.createElement("div");
    card.role = "button";
    card.tabIndex = 0;
    card.className = `template-card${item.blueprint.id === state.selectedTemplateId ? " active" : ""}`;
    card.dataset.templateId = item.blueprint.id;

    const thumb = document.createElement("div");
    thumb.className = "template-thumb";
    thumb.style.background = item.blueprint.previewGradient;
    if (coverUrl) {
      const img = document.createElement("img");
      img.src = coverUrl;
      img.alt = item.blueprint.name;
      img.style.filter = item.blueprint.previewCssFilter;
      thumb.appendChild(img);
    }

    if (item.isBestMatch) {
      const best = document.createElement("span");
      best.className = "template-badge-best";
      best.textContent = "Hợp nhất";
      thumb.appendChild(best);
    } else if (item.blueprint.isUserTemplate) {
      const tag = document.createElement("span");
      tag.className = "template-badge-best";
      tag.style.background = "#f59e0b";
      tag.textContent = "Của tôi";
      thumb.appendChild(tag);
    }

    const score = document.createElement("span");
    score.className = "template-score";
    score.textContent = `${item.matchScore}%`;
    thumb.appendChild(score);

    if (item.blueprint.isUserTemplate) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "template-del";
      del.title = "Xóa mẫu riêng";
      del.textContent = "×";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        state.userTemplates = deleteUserTemplate(item.blueprint.id);
        regenerateTemplatesForCurrentMusic();
        showToast(`Đã xóa mẫu "${item.blueprint.name}".`);
      });
      thumb.appendChild(del);
    }

    const info = document.createElement("div");
    info.className = "template-info";
    const nm = document.createElement("div");
    nm.className = "template-name";
    nm.textContent = item.blueprint.name;
    const rs = document.createElement("div");
    rs.className = "template-reason";
    rs.textContent = item.matchReason;
    info.append(nm, rs);

    card.append(thumb, info);
    const selectHandler = () => {
      switchTab("live");
      applyGeneratedTemplate(item, false);
    };
    card.addEventListener("click", selectHandler);
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectHandler();
      }
    });
    grid.appendChild(card);
  });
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

function getEffectiveHlKeepSegments(): TimeInterval[] {
  const video = document.getElementById("source-video") as HTMLVideoElement | null;
  const rawDur = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  const fallbackDur = state.track?.durationSec || rawDur;
  return resolveEffectiveKeepSegments(state.keepSegments, fallbackDur);
}

function syncHlAudioVolumes(): void {
  const video = $<HTMLVideoElement>("source-video");
  const audioEl = getPreviewAudioEl();
  const gameVol = getSafeVolume01("vol-game", 0.35);
  const musicVol = getSafeVolume01("vol-music", 1.0);
  if (video) {
    video.volume = gameVol;
    video.muted = gameVol <= 0.001;
  }
  if (audioEl) {
    audioEl.volume = musicVol;
    audioEl.muted = musicVol <= 0.001;
  }
}

function pauseHlLiveMusic(): void {
  if (state.hlMusicStandalone) return;
  const audioEl = getPreviewAudioEl();
  if (audioEl && !audioEl.paused && !state.dualPlay) {
    audioEl.pause();
  }
}

function syncHlMusicPlayback(virtualTime: number, isPlaying: boolean, forceSeek = false): void {
  const audioEl = getPreviewAudioEl();
  if (!audioEl || !state.musicObjectUrl || state.activeScreen !== "highlight") {
    pauseHlLiveMusic();
    return;
  }
  syncHlAudioVolumes();
  if (!isPlaying) {
    pauseHlLiveMusic();
    return;
  }
  if (audioEl.src !== state.musicObjectUrl) {
    audioEl.setAttribute("playsinline", "");
    audioEl.setAttribute("webkit-playsinline", "");
    audioEl.preload = "auto";
    audioEl.src = state.musicObjectUrl;
  }
  const offsetRaw = Number($<HTMLInputElement>("game-offset-ms").value || 0);
  const offsetSec = Number.isFinite(offsetRaw) ? offsetRaw / 1000 : 0;
  // Strictly honor manual music start lock without mutating state.musicStartSec
  const musicStart = Math.max(0, Number.isFinite(state.musicStartSec) ? state.musicStartSec : 0);
  const safeVirtual = Number.isFinite(virtualTime) ? Math.max(0, virtualTime) : 0;
  let target = Math.max(0, musicStart + safeVirtual - offsetSec);
  const dur = Number(audioEl.duration);
  const loopShort = $<HTMLInputElement>("loop-short-music").checked;
  if (Number.isFinite(dur) && dur > 0.2 && target >= dur) {
    if (loopShort) {
      target = target % dur;
    } else {
      if (!audioEl.paused) audioEl.pause();
      return;
    }
  }
  if (shouldResyncLiveAudio(audioEl.currentTime, target, forceSeek, 0.35)) {
    try {
      audioEl.currentTime = target;
    } catch {
      // ignore seek before ready
    }
  }
  if (audioEl.paused) {
    void audioEl.play()?.catch(() => {});
  }
}

function renderCurrentVideoFrame(): void {
  const video = $<HTMLVideoElement>("source-video");
  const vw = state.track?.width || video.videoWidth;
  const vh = state.track?.height || video.videoHeight;
  if (!state.gpu || !vw || !vh || video.readyState < 2) return;
  const { w, h } = getPreviewTargetSize(vw, vh);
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
  state.gpu.render(video, vw, vh, {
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

function renderDualPreviewFrame(tSec?: number): void {
  if (!state.splitGpu) return;
  const project = timelineStore.getProject();
  const dur = project.durationSec;
  const t = Math.max(0, Math.min(dur, tSec !== undefined ? tSec : state.dualCurrentTimeSec));
  state.dualCurrentTimeSec = t;
  timelineStore.setPlayheadSec(t, false);

  const fx = getCurrentFxToggles();
  const evaluated = evaluateProjectAt(project, t);

  if (state.captionRenderer) {
    const activeCaps = evaluated.captions.length > 0 ? evaluated.captions : state.dualCaptions;
    if (activeCaps.length > 0 && fx.caption) {
      if (state.captionRenderer.draw(activeCaps, t, true)) {
        state.splitGpu.setCaptionCanvas(state.captionRenderer.canvas);
      }
    } else {
      state.splitGpu.setCaptionCanvas(null);
    }
  }

  const effTopTransform = state.topBitmap ? state.topTransform : state.bottomTransform;
  const effBotTransform = state.bottomBitmap ? state.bottomTransform : state.topTransform;
  const filterDec = resolveLiveFilterState({
    isBakedPreview: state.isBakedPreview,
    bypassColor: state.bypassColor,
    preset: evaluated.colorFilter,
    intensity01: evaluated.colorIntensity,
    isDualCanvasLive: true,
  });

  const dCanvas = $<HTMLCanvasElement>("dual-preview-canvas");
  dCanvas.style.filter = "none";
  dCanvas.dataset.bakedPreview = filterDec.isBakedPreview ? "1" : "0";
  dCanvas.dataset.shaderFilterIntensity = String(filterDec.effectiveIntensity);

  state.splitGpu.renderFrame({
    topTransform: effTopTransform,
    bottomTransform: effBotTransform,
    frameState: evaluated.frameState,
    preset: evaluated.colorFilter,
    intensity: filterDec.effectiveIntensity,
    bypassColor: !filterDec.shaderFilterAllowed,
  });

  if (state.activeScreen !== "highlight" && !$("tab-exported").classList.contains("active")) {
    $("timecode-text").textContent = `${formatShortMMSS(t)} / ${formatShortMMSS(dur)}`;
    const seek = $<HTMLInputElement>("dual-seek-bar");
    seek.max = String(dur);
    seek.value = String(t);
  }
}

function stopDualPreview(): void {
  const dp = state.dualPlay;
  const audioEl = getPreviewAudioEl();
  if (audioEl && !audioEl.paused) {
    try {
      audioEl.pause();
    } catch {
      // ignore
    }
  }
  if (!dp) return;
  cancelAnimationFrame(dp.rafId);
  try {
    dp.source?.stop();
  } catch {
    // ignore
  }
  void dp.ctx?.close().catch(() => {});
  state.dualPlay = null;
  $("btn-dual-play").innerHTML = "&#9654; Phát";
  const tlBtn = document.getElementById("tl-btn-play");
  if (tlBtn) tlBtn.innerHTML = "&#9654; Phát";
}

function startDualPreview(): void {
  if (state.dualPlay) {
    stopDualPreview();
    return;
  }
  configureIosPlaybackAudioSession();
  const project = timelineStore.getProject();
  const dur = project.durationSec;
  const startOffset = state.dualCurrentTimeSec >= dur - 0.1 ? 0 : state.dualCurrentTimeSec;

  // Synchronously kick off HTML5 <audio> inside the user tap gesture BEFORE any validation/tab work
  // so iOS Safari allows playback even when hardware mute switch is on.
  const audioEl = getPreviewAudioEl();
  let usingHtmlAudio = false;
  if (audioEl && state.musicObjectUrl) {
    try {
      const audioDur = Math.max(0.1, state.musicAudio?.duration || audioEl.duration || dur);
      const offsetInAudio = (project.audioTrack.musicStartOffset + startOffset) % audioDur;
      const targetVol = getSafeVolume01("dual-vol-music", 1.0);
      audioEl.setAttribute("playsinline", "");
      audioEl.setAttribute("webkit-playsinline", "");
      audioEl.muted = targetVol <= 0.001;
      audioEl.volume = targetVol;
      audioEl.loop = Boolean(project.audioTrack.loopShortMusic);
      if (audioEl.src !== state.musicObjectUrl) {
        audioEl.src = state.musicObjectUrl;
      }
      try {
        audioEl.currentTime = offsetInAudio;
      } catch {
        // Safari may reject currentTime before loadedmetadata
      }
      const playPromise = audioEl.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {
          // ignore autoplay rejection in non-gesture contexts
        });
      }
      usingHtmlAudio = true;
    } catch {
      usingHtmlAudio = false;
    }
  }

  if (!state.topBitmap && !state.bottomBitmap) {
    if (audioEl && usingHtmlAudio) audioEl.pause();
    showToast("Hãy chọn ít nhất 1 ảnh trước!", true);
    return;
  }
  switchTab("live");

  let ctx: AudioContext | null = null;
  let source: AudioBufferSourceNode | null = null;
  const needsSfxCtx = project.sfxBlocks.length > 0;
  if (needsSfxCtx || (!usingHtmlAudio && state.musicAudio)) {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AudioCtx();
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
      if (!usingHtmlAudio && state.musicAudio) {
        source = ctx.createBufferSource();
        source.buffer = state.musicAudio;
        source.loop = true;
        const gain = ctx.createGain();
        const targetVol = getSafeVolumeScale("dual-vol-music", 1.0, 1.5);
        gain.gain.setValueAtTime(0, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(targetVol, ctx.currentTime + 0.04);
        source.connect(gain);
        gain.connect(ctx.destination);
        const audioDur = Math.max(0.1, state.musicAudio.duration);
        const offsetInAudio = (project.audioTrack.musicStartOffset + startOffset) % audioDur;
        source.start(0, offsetInAudio);
      }
    } catch {
      // visual-only fallback
    }
  }

  $("btn-dual-play").textContent = "|| Dừng";
  const tlBtn = document.getElementById("tl-btn-play");
  if (tlBtn) tlBtn.textContent = "|| Dừng";

  const dp: DualPlaySession = {
    rafId: 0,
    ctx,
    source,
    startedAtPerf: performance.now(),
    startOffsetSec: startOffset,
    playedSfxIds: new Set<string>(),
  };
  state.dualPlay = dp;

  const tick = () => {
    if (!state.dualPlay) return;
    const elapsed = (performance.now() - dp.startedAtPerf) / 1000;
    const cur = dp.startOffsetSec + elapsed;
    if (dp.ctx) {
      for (const sfx of project.sfxBlocks) {
        if (!dp.playedSfxIds.has(sfx.id) && cur >= sfx.startSec && sfx.startSec >= startOffset - 0.05) {
          dp.playedSfxIds.add(sfx.id);
          playSfxPreview(dp.ctx, sfx.sfxId, sfx.volume);
        }
      }
    }
    if (cur >= dur) {
      renderDualPreviewFrame(dur);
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

  if (state.activeScreen === "highlight") {
    pCanvas.classList.toggle("hidden", !isLive);
    dCanvas.classList.add("hidden");
    $("play-bar").classList.toggle("hidden", !isLive);
    $("dual-play-bar").classList.add("hidden");
    $("hl-track-wrap").classList.toggle("hidden", !isLive);
    $("dual-track-wrap").classList.add("hidden");
  } else {
    pCanvas.classList.add("hidden");
    dCanvas.classList.toggle("hidden", !isLive);
    $("play-bar").classList.add("hidden");
    $("dual-play-bar").classList.toggle("hidden", !isLive);
    $("hl-track-wrap").classList.add("hidden");
    $("dual-track-wrap").classList.toggle("hidden", !isLive);
  }
  updateSafeZoneVisibility();
}

function switchScreen(screen: ScreenMode): void {
  if (state.activeScreen === screen) return;
  stopDualPreview();
  const srcVid = $<HTMLVideoElement>("source-video");
  if (!srcVid.paused) srcVid.pause();

  state.activeScreen = screen;
  const shell = document.querySelector(".app-shell");
  shell?.setAttribute("data-active-screen", screen);

  $("mode-tab-templates").classList.toggle("active", screen === "templates");
  $("mode-tab-editor").classList.toggle("active", screen === "editor");
  $("mode-tab-highlight").classList.toggle("active", screen === "highlight");

  $("panel-templates").classList.toggle("hidden", screen !== "templates");
  $("editor-assets-panel").classList.toggle("hidden", screen !== "editor");
  $("editor-inspector-panel").classList.toggle("hidden", screen !== "editor");
  $("editor-timeline-panel").classList.toggle("hidden", screen !== "editor");
  $("panel-highlight").classList.toggle("hidden", screen !== "highlight");

  $("main-transport-bar").classList.toggle("hidden", screen === "editor");
  $("dual-stage-cta-group").classList.toggle("hidden", screen === "highlight");
  $("quick-cap-group").classList.toggle("hidden", screen !== "templates");
  $("dual-climax-badge").classList.toggle("hidden", screen !== "templates");
  $("cutmap-card").classList.toggle("hidden", screen !== "highlight");
  syncSettingsDrawerScope();
  const showHlMusicBox = screen === "highlight" && Boolean(state.musicAudio);
  document.getElementById("music-box")?.classList.toggle("hidden", !showHlMusicBox);
  if (showHlMusicBox) drawMusicWaveform();

  switchTab("live");
  updateEmptyHint();
  if (screen === "highlight") {
    renderCurrentVideoFrame();
  } else {
    if (screen === "editor") {
      editorUi?.renderAll();
    }
    renderDualPreviewFrame(state.dualCurrentTimeSec);
  }
}

function applyDualWindowFromOffset(offsetSec: number, preferredGlobalDrop?: number): void {
  const analysis = state.dualFullAnalysis;
  const dur = state.dualDurationSec;

  if (!analysis) {
    state.dualMusicStartOffset = 0;
    const synced = syncDualTimingUI({
      durationSec: dur,
      musicStartOffset: 0,
      musicDurationSec: 0,
      dropTimeInClip: Number((dur * 0.42).toFixed(1)),
      kickCount: 0,
      hasMusic: false,
    });
    state.dualDropTime = synced.dropTimeInClip;
    const fallbackGrid = pickMusicKeyframes([], state.dualDropTime, dur, undefined, 0.02, 0, state.dualBeatDensity);
    state.dualBpm = fallbackGrid.bpm;
    state.dualPhoto1KeyTimes = fallbackGrid.photo1KeyTimes;
    state.dualPhoto2BeatTimes = fallbackGrid.photo2BeatTimes;
    state.dualKickTimes = [];
    state.dualBeatTimes = fallbackGrid.beatTimes;
    $("btn-dual-next-drop").classList.add("hidden");
    regenerateTemplatesForCurrentMusic();
    return;
  }

  const sliced = sliceDualWindow(
    analysis,
    offsetSec,
    preferredGlobalDrop,
    state.dualBeatDensity,
    analysis.aiDirection
  );
  state.dualBpm = sliced.bpm;
  state.dualPhoto1KeyTimes = sliced.photo1KeyTimes;
  state.dualPhoto2BeatTimes = sliced.photo2BeatTimes;
  state.dualKickTimes = sliced.kickTimes;
  state.dualBeatTimes = sliced.beatTimes;

  const synced = syncDualTimingUI({
    durationSec: dur,
    musicStartOffset: sliced.musicStartOffset,
    musicDurationSec: state.musicAudio?.duration ?? 0,
    dropTimeInClip: sliced.dropTime,
    kickCount: state.dualKickTimes.length,
    hasMusic: Boolean(state.musicAudio),
  });
  state.dualMusicStartOffset = synced.musicStartOffset;
  state.dualDropTime = synced.dropTimeInClip;

  const cands = analysis.dropCandidates;
  const nextBtn = $("btn-dual-next-drop");
  if (cands.length >= 2) {
    nextBtn.classList.remove("hidden");
    nextBtn.textContent = `Đổi cao trào (${state.dualActiveCandIdx + 1}/${cands.length})`;
  } else {
    nextBtn.classList.add("hidden");
  }

  regenerateTemplatesForCurrentMusic();
}

function resolveSelectedDualDurationSec(): number {
  const hasMusic = Boolean(state.musicAudio);
  const audioDur = state.musicAudio?.duration ?? 0;
  const mode = state.dualDurationMode;
  if (mode === "auto" || mode === "full") {
    if (!hasMusic) return 20.0;
    const smart = resolveSmartDualDuration(audioDur);
    if (mode === "full") return Number(Math.max(1.0, Math.min(60.0, audioDur)).toFixed(1));
    return smart.clipDurationSec;
  }
  if (mode === "custom") {
    const maxAllowed = hasMusic ? Math.min(60.0, Math.max(1.0, audioDur)) : 60.0;
    return Number(Math.max(1.0, Math.min(maxAllowed, state.dualCustomDurationSec)).toFixed(1));
  }
  const fixed = Number(mode);
  const base = Number.isFinite(fixed) && fixed > 0 ? fixed : 20.0;
  if (hasMusic && audioDur > 0 && audioDur < base) return Number(Math.max(1.0, audioDur).toFixed(1));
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
      btn.classList.toggle("hidden", isShort && presetSec > audioDur + 0.05);
    }
    const isActive =
      val === state.dualDurationMode ||
      (state.dualDurationMode === "auto" && ((isShort && val === "full") || (!isShort && val === "20")));
    btn.classList.toggle("active", isActive);
  });

  const customWrap = $("dual-custom-duration-wrap");
  customWrap.classList.toggle("hidden", state.dualDurationMode !== "custom");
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
    // Supreme Manual Lock: NEVER overwrite user's manual musicStartOffset during duration/template rebuilds
    if (state.dualMusicLockMode === "manual") {
      applyDualWindowFromOffset(state.dualMusicStartOffset);
    } else {
      const startMode = $<HTMLSelectElement>("dual-music-mode").value as DualMusicStartMode;
      if (startMode === "auto_drop") {
        const c0 = analysis.dropCandidates[0];
        const useOffset =
          state.musicAudio.duration < 30.0 && state.dualDurationMode === "full" ? 0 : c0.musicStartOffset;
        applyDualWindowFromOffset(useOffset, c0.globalDropTime);
      } else {
        applyDualWindowFromOffset(0);
      }
    }
  } else {
    state.dualFullAnalysis = null;
    applyDualWindowFromOffset(state.dualMusicLockMode === "manual" ? state.dualMusicStartOffset : 0);
  }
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

function applyCaptionsFromTextarea(): void {
  const raw = $<HTMLTextAreaElement>("caption-input").value;
  if (!raw.trim()) {
    state.dualCaptions = [];
    const proj = timelineStore.getProject();
    proj.captionBlocks = [];
    timelineStore.setProject(proj);
    state.captionRenderer?.invalidate();
    renderCaptionList();
    renderDualPreviewFrame();
    return;
  }
  const caseMode = $<HTMLSelectElement>("caption-case").value as CaptionCaseMode;
  const anchors = state.dualKickTimes.length > 0 ? state.dualKickTimes : state.dualPhoto2BeatTimes;
  state.dualCaptions = buildCaptionCues(raw, {
    clipStartSec: state.dualMusicStartOffset,
    clipDur: timelineStore.getProject().durationSec,
    anchorTimes: anchors,
    caseMode,
  });
  const proj = timelineStore.getProject();
  proj.captionBlocks = state.dualCaptions.map((c, idx) => ({
    id: `cap_${idx + 1}`,
    startSec: c.start,
    endSec: c.end,
    line1: c.line1,
    line2: c.line2,
    fontSizeScale: 1.0,
    yPercent: 78,
    style: "classic",
  }));
  timelineStore.setProject(proj);
  state.captionRenderer?.invalidate();
  renderCaptionList();
  renderDualPreviewFrame();
  showToast(`Đã tạo ${state.dualCaptions.length} đoạn chữ chạy 2 dòng!`);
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
    stIn.value = cue.start.toFixed(1);
    stIn.addEventListener("change", () => {
      state.dualCaptions[idx].start = Math.max(0, Number(stIn.value) || 0);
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

function syncAudioLoadedUI(name: string): void {
  const dur = state.musicAudio?.duration ?? 0;
  const smart = resolveSmartDualDuration(dur);
  state.dualDurationMode = smart.mode;
  state.dualCustomDurationSec = smart.clipDurationSec;

  $("audio-dropzone").classList.remove("error");
  $("audio-dropzone").classList.add("loaded");
  $("audio-label").textContent = name;
  $("audio-meta").textContent = `Đoạn hay nhất từ ${state.musicStartSec.toFixed(1)}s (${dur.toFixed(1)}s)`;

  $("dual-audio-dropzone").classList.remove("error");
  $("dual-audio-dropzone").classList.add("loaded");
  $("dual-audio-label").textContent = name;
  $("dual-audio-meta").textContent =
    dur < 30 ? `Hết bài ${dur.toFixed(1)}s` : `Dài ${dur.toFixed(1)}s · Mặc định 20s`;

  $("audio-loaded-bar").classList.remove("hidden");
  $("audio-card-name").textContent = name;
  $("audio-card-info").textContent =
    dur < 30 ? `Hết bài ${dur.toFixed(1)}s · Chạy từ đầu` : `Tổng dài ${dur.toFixed(1)}s · Tự căn cao trào`;

  $("btn-save-vault").classList.toggle("hidden", !state.musicRawFile);
  $("btn-dual-save-vault").classList.toggle("hidden", !state.musicRawFile);
  const showHlMusicBox = state.activeScreen === "highlight" && Boolean(state.musicAudio);
  document.getElementById("music-box")?.classList.toggle("hidden", !showHlMusicBox);
  if (showHlMusicBox) drawMusicWaveform();
  persistCurrentSettings();
  recomputeDualDurationAndBeats();
}

async function decodeAndLoadMusicBuffer(
  name: string,
  rawArrayBuffer: ArrayBuffer,
  mimeType: string,
  preferredTrack?: number | "mix",
  existingObjectUrl?: string
): Promise<void> {
  const file = new File([rawArrayBuffer.slice(0)], name, { type: mimeType || "audio/mpeg" });
  const extRes = await extractAudioFromMediaFile(file, preferredTrack, { skipPcApi: true });
  const buf = extRes.audioBuffer;
  if (!buf) throw new Error("Không tìm thấy âm thanh hợp lệ trong file.");
  state.musicAudio = buf;
  state.musicSourceFile = file;
  if (!existingObjectUrl || state.musicObjectUrl !== existingObjectUrl) {
    attachPreviewMusicObjectUrl(file);
  }
  state.musicTracks = extRes.tracks;
  state.musicAudibleIndices = extRes.audibleTrackIndices;
  state.musicSelectedTrack = extRes.selectedTrackIndex;
  state.musicRawFile = { name, buffer: rawArrayBuffer.slice(0), mimeType: mimeType || "audio/mpeg" };
  const mono = audioBufferToMono(buf);
  const targetDur = state.track?.durationSec || 0;
  state.musicScan = scanMusicPCM(mono, buf.sampleRate, targetDur);
  // Only reset manual locks when a BRAND NEW music file is loaded
  state.dualMusicLockMode = "auto";
  state.hlMusicLockMode = "auto";
  state.musicStartSec = state.musicScan.hypeDropStartSec;
  syncAudioLoadedUI(name);
  syncMusicLockBadgesUI();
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
      btn.textContent = `Kênh ${idx + 1}`;
      btn.addEventListener("click", () => void switchMusicTrack(idx));
      el.appendChild(btn);
    }
    const mixBtn = document.createElement("button");
    mixBtn.type = "button";
    mixBtn.className = `track-pill${state.musicSelectedTrack === "mix" ? " active" : ""}`;
    mixBtn.textContent = "Gộp chung";
    mixBtn.addEventListener("click", () => void switchMusicTrack("mix"));
    el.appendChild(mixBtn);
  }
}

async function switchMusicTrack(trackChoice: number | "mix"): Promise<void> {
  if (!state.musicRawFile) return;
  try {
    setProgress(25, trackChoice === "mix" ? "Đang gộp các kênh tiếng..." : `Đang tách kênh ${Number(trackChoice) + 1}...`);
    await decodeAndLoadMusicBuffer(
      state.musicRawFile.name,
      state.musicRawFile.buffer,
      state.musicRawFile.mimeType,
      trackChoice
    );
    setProgress(100, "Đã chuyển kênh âm thanh!");
  } catch (err) {
    setProgress(0, "Lỗi đổi kênh tiếng");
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
    if (state.vaultTracks.length === 0) return;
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
          if (!rec) return;
          await decodeAndLoadMusicBuffer(rec.name, rec.buffer, rec.mimeType);
          showToast(`Đã mở bài "${rec.name}"!`);
        } catch (err) {
          showToast((err as Error).message, true);
        }
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "vault-chip-del";
      del.textContent = "×";
      del.addEventListener("click", async () => {
        await deleteFavoriteTrack(item.id);
        await refreshVaultUI();
      });
      chip.append(pick, del);
      box.appendChild(chip);
    }
  };
  renderInto("music-vault-list");
  renderInto("dual-vault-list");
}

async function decodeGameAudioSafely(file: File): Promise<{ buffer: AudioBuffer | null; note?: string }> {
  try {
    const extracted = await extractAudioFromMediaFile(file, undefined, { skipPcApi: true });
    if (extracted.audioBuffer && extracted.audioBuffer.length > 0) return { buffer: extracted.audioBuffer };
  } catch {
    // fallback
  }
  try {
    const direct = await decodeAudioFromFile(file);
    if (direct && direct.length > 0) return { buffer: direct };
  } catch {
    // fallback
  }
  try {
    const wavBuf = await extractAudioWavWithFfmpegWasm(file);
    if (wavBuf && wavBuf.byteLength > 44) {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      try {
        const decoded = await ctx.decodeAudioData(wavBuf.slice(0));
        if (decoded && decoded.length > 0) return { buffer: decoded };
      } finally {
        ctx.close().catch(() => {});
      }
    }
  } catch {
    // silent fallback
  }
  return { buffer: null, note: "Video chưa có âm thanh game — tiếp tục với tiếng game tắt." };
}

let videoLoadToken = 0;

async function handleVideoFile(file: File): Promise<void> {
  const token = ++videoLoadToken;
  const t0 = performance.now();

  // Instant < 0.1s attach via Object URL (never call file.arrayBuffer() on the whole video)
  state.track = null;
  state.keepSegments = [];
  state.badSegments = [];
  state.segments = [];
  state.selectedSegmentIdx = -1;
  state.gameAudio = null;

  if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
  const immediateUrl = URL.createObjectURL(file);
  state.sourceUrl = immediateUrl;

  const video = $<HTMLVideoElement>("source-video");
  video.src = immediateUrl;

  $("video-dropzone").classList.add("loaded");
  $("video-label").textContent = file.name;
  $("video-meta").textContent = "Đang đọc thông số...";
  updateEmptyHint();
  switchTab("live");
  drawCutMap();
  setProgress(5, `Đang nạp ${file.name}...`);

  const onImmediateMeta = () => {
    if (token !== videoLoadToken) return;
    const rawDur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (!state.track && video.videoWidth > 0 && video.videoHeight > 0) {
      $("video-meta").textContent =
        rawDur > 0
          ? `${video.videoWidth}×${video.videoHeight} · ${rawDur.toFixed(1)}s`
          : `${video.videoWidth}×${video.videoHeight}`;
    }
    if (!state.track && rawDur > 0) {
      $<HTMLInputElement>("seek-bar").max = String(rawDur);
      drawCutMap();
    }
  };
  const onImmediateFrame = () => {
    if (token !== videoLoadToken) return;
    renderCurrentVideoFrame();
  };
  video.addEventListener("loadedmetadata", onImmediateMeta, { once: true });
  video.addEventListener("loadeddata", onImmediateFrame, { once: true });

  try {
    const track = await loadAndPrepareVideoTrack(file, (pct, msg) => {
      if (token === videoLoadToken) setProgress(pct, msg);
    });
    if (token !== videoLoadToken) return;

    state.track = track;
    state.keepSegments = [{ start: 0, end: Math.max(0.25, track.durationSec - 0.001), label: "clean" }];
    state.badSegments = [];
    state.segments = buildTimelineSegments(state.keepSegments, state.badSegments, track.durationSec);
    state.selectedSegmentIdx = state.segments.length ? 0 : -1;

    // Only swap video.src if fallback normalization produced a new file
    if (track.file !== file) {
      if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
      state.sourceUrl = URL.createObjectURL(track.file);
      video.src = state.sourceUrl;
      video.addEventListener(
        "loadeddata",
        () => {
          if (token === videoLoadToken) renderCurrentVideoFrame();
        },
        { once: true }
      );
    }

    updateEmptyHint();
    $("video-dropzone").classList.add("loaded");
    $("video-label").textContent = track.file.name;
    $("video-meta").textContent = `${track.width}×${track.height} · ${track.durationSec.toFixed(1)}s`;
    $<HTMLInputElement>("seek-bar").max = String(track.durationSec);
    switchTab("live");
    renderCurrentVideoFrame();
    drawCutMap();

    const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1);
    setProgress(100, `Sẵn sàng ${track.file.name} (${elapsedSec}s)`);

    // Decode game audio in background without blocking playback or video attach
    if (track.hasAudio) {
      void (async () => {
        const aud = await decodeGameAudioSafely(track.file);
        if (token !== videoLoadToken) return;
        state.gameAudio = aud.buffer;
      })();
    } else {
      state.gameAudio = null;
    }
  } catch (err) {
    if (token !== videoLoadToken) return;
    setProgress(0, "Lỗi đọc video");
    showToast((err as Error).message, true);
  } finally {
    if (token === videoLoadToken) blurActiveElement();
  }
}

async function handleAudioFile(file: File): Promise<void> {
  setProgress(10, `Đang phân tích nhạc ${file.name}...`);
  state.musicSourceFile = file;
  // Attach Object URL immediately before any async decode (revokes only the previous URL)
  const immediateMusicUrl = attachPreviewMusicObjectUrl(file);
  let decodeTask: Promise<void> | null = null;
  decodeTask = (async () => {
    try {
      const raw = await file.arrayBuffer();
      await decodeAndLoadMusicBuffer(
        file.name,
        raw.slice(0),
        file.type || "audio/mpeg",
        undefined,
        immediateMusicUrl
      );
      setProgress(100, `Đã tự dựng kho mẫu cho ${file.name}`);
      showToast("Đã phân tích nhịp trống & dựng xong các mẫu phù hợp!");
    } catch (err) {
      const errMsg = (err as Error).message || "Không đọc được file nhạc này.";
      state.musicAudio = null;
      state.musicSourceFile = null;
      state.musicRawFile = null;
      state.dualFullAnalysis = null;
      state.dualKickTimes = [];
      if (state.musicObjectUrl && state.musicObjectUrl === immediateMusicUrl) {
        URL.revokeObjectURL(state.musicObjectUrl);
        state.musicObjectUrl = null;
      }
      const audioEl = getPreviewAudioEl();
      if (audioEl) {
        audioEl.pause();
        audioEl.removeAttribute("src");
      }
      $("dual-audio-dropzone").classList.remove("loaded");
      $("dual-audio-dropzone").classList.add("error");
      $("dual-audio-label").textContent = file.name;
      $("dual-audio-meta").textContent = errMsg;
      $("audio-dropzone").classList.remove("loaded");
      $("audio-dropzone").classList.add("error");
      $("audio-meta").textContent = errMsg;
      document.getElementById("music-box")?.classList.add("hidden");
      syncDualTimingUI({
        durationSec: state.dualDurationSec,
        musicStartOffset: 0,
        musicDurationSec: 0,
        dropTimeInClip: state.dualDropTime,
        kickCount: 0,
        hasMusic: false,
        errorMessage: errMsg,
      });
      setProgress(0, "Lỗi đọc nhạc");
      showToast(errMsg, true);
    } finally {
      if (state.musicDecodePromise === decodeTask) {
        state.musicDecodePromise = null;
      }
      blurActiveElement();
    }
  })();
  state.musicDecodePromise = decodeTask;
  await decodeTask;
}

async function ensureMusicBufferReadyForExport(): Promise<AudioBuffer | null> {
  const hadInFlightDecode = Boolean(state.musicDecodePromise);
  if (state.musicDecodePromise) {
    setProgress(1, "Đang giải mã nhạc nền trước khi xuất...");
    await state.musicDecodePromise.catch(() => {});
  }
  if (!state.musicAudio && (state.musicSourceFile || state.musicRawFile)) {
    const savedHlLock = state.hlMusicLockMode;
    const savedHlStart = state.musicStartSec;
    const savedDualLock = state.dualMusicLockMode;
    const savedDualStart = state.dualMusicStartOffset;
    setProgress(1, "Đang giải mã nhạc nền trước khi xuất...");
    try {
      if (state.musicRawFile) {
        await decodeAndLoadMusicBuffer(
          state.musicRawFile.name,
          state.musicRawFile.buffer.slice(0),
          state.musicRawFile.mimeType,
          state.musicSelectedTrack,
          state.musicObjectUrl ?? undefined
        );
      } else if (state.musicSourceFile) {
        const srcFile = state.musicSourceFile;
        const raw = await srcFile.arrayBuffer();
        await decodeAndLoadMusicBuffer(
          srcFile.name,
          raw.slice(0),
          srcFile.type || "audio/mpeg",
          undefined,
          state.musicObjectUrl ?? undefined
        );
      }
      if (savedHlLock === "manual") {
        state.hlMusicLockMode = "manual";
        state.musicStartSec = savedHlStart;
      }
      if (savedDualLock === "manual") {
        state.dualMusicLockMode = "manual";
        state.dualMusicStartOffset = savedDualStart;
      }
      syncMusicLockBadgesUI();
    } catch {
      // handled by hard guard below
    }
  }
  const hasMusicSource = Boolean(
    hadInFlightDecode || state.musicSourceFile || state.musicRawFile || state.musicObjectUrl
  );
  if (hasMusicSource && !state.musicAudio) {
    throw new Error(
      "Nhạc nền chưa giải mã xong hoặc bị lỗi. Vui lòng chọn lại file nhạc trước khi lưu video!"
    );
  }
  return state.musicAudio;
}

async function handlePhotoUpload(slotIndex: number, file: File): Promise<void> {
  try {
    const bmp = await createImageBitmap(file);
    const thumbUrl = URL.createObjectURL(file);
    const old = state.photos[slotIndex];
    if (old) {
      old.bitmap.close();
      URL.revokeObjectURL(old.thumbUrl);
    }
    state.photos[slotIndex] = {
      bitmap: bmp,
      name: file.name,
      thumbUrl,
      transform: { panX: 0, panY: 0, zoom: 1.0 },
    };
    syncPhotosToLegacyAndGpu();
    regenerateTemplatesForCurrentMusic();
    renderDualPreviewFrame(slotIndex === 0 ? 0.45 : Math.min(state.dualDurationSec - 0.3, state.dualDropTime + 0.25));
  } catch (err) {
    showToast(`Không đọc được ảnh: ${(err as Error).message}`, true);
  }
}

async function handleExtraPhotoFiles(files: File[] | FileList): Promise<void> {
  const chosen = Array.from(files).slice(0, 3);
  for (let i = 0; i < chosen.length; i++) {
    await handlePhotoUpload(2 + i, chosen[i]);
  }
}

function swapPhotoSlots(fromIdx: number, toIdx: number): void {
  if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= 5 || toIdx >= 5) return;
  const tmp = state.photos[fromIdx];
  state.photos[fromIdx] = state.photos[toIdx];
  state.photos[toIdx] = tmp;
  syncPhotosToLegacyAndGpu();
  regenerateTemplatesForCurrentMusic();
}

function syncSegmentsToKeepBad(): void {
  const { keepSegments, badSegments } = splitKeepAndBad(state.segments);
  state.keepSegments = keepSegments;
  state.badSegments = badSegments;
}

function drawCutMap(): void {
  const canvas = $<HTMLCanvasElement>("cutmap-canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const video = $<HTMLVideoElement>("source-video");
  const fallbackDur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 10;
  const dur = Math.max(0.5, state.track?.durationSec || fallbackDur);
  ctx.fillStyle = "#0a0c10";
  ctx.fillRect(0, 0, w, h);
  state.segments.forEach((s, idx) => {
    const x0 = (s.start / dur) * w;
    const bw = Math.max(4, (s.end / dur) * w - x0);
    ctx.fillStyle = s.keep ? "rgba(0, 229, 160, 0.35)" : "rgba(255, 59, 92, 0.62)";
    ctx.strokeStyle = idx === state.selectedSegmentIdx ? "#f5c542" : s.keep ? "#00e5a0" : "#ff3b5c";
    ctx.lineWidth = idx === state.selectedSegmentIdx ? 2 : 1;
    ctx.fillRect(x0, 5, bw, h - 10);
    ctx.strokeRect(x0, 5, bw, h - 10);
  });
  const px = (Math.min(dur, video.currentTime || 0) / dur) * w;
  ctx.strokeStyle = "#ffffff";
  ctx.beginPath();
  ctx.moveTo(px, 0);
  ctx.lineTo(px, h);
  ctx.stroke();

  $("cnt-keep").textContent = String(state.keepSegments.length);
  $("cnt-bad").textContent = String(state.badSegments.length);
  const cleanSum = state.keepSegments.reduce((acc, s) => acc + (s.end - s.start), 0);
  $("dur-clean").textContent = state.keepSegments.length ? `Sạch: ${cleanSum.toFixed(1)}s` : "Sạch: --";
  const ed = $("segment-editor");
  if (state.selectedSegmentIdx < 0 || state.selectedSegmentIdx >= state.segments.length) {
    ed.classList.add("hidden");
  } else {
    const s = state.segments[state.selectedSegmentIdx];
    ed.classList.remove("hidden");
    $("selected-seg-label").textContent = `Đoạn #${state.selectedSegmentIdx + 1} · ${s.keep ? "GIỮ" : "CẮT"}`;
  }
}

function drawMusicWaveform(): void {
  const scan = state.musicScan;
  const canvas = $<HTMLCanvasElement>("music-canvas");
  const ctx = canvas.getContext("2d");
  if (!scan || !ctx) return;
  const containerW = canvas.parentElement?.clientWidth || 280;
  const viewportMaxW = Math.max(180, (typeof window !== "undefined" ? window.innerWidth : containerW) - 32);
  const w = Math.max(180, Math.round(Math.min(containerW, viewportMaxW)));
  const h = canvas.height || 40;
  if (canvas.width !== w) {
    canvas.width = w;
  }
  const dur = Math.max(0.1, scan.durationSec);
  ctx.fillStyle = "#0a0c10";
  ctx.fillRect(0, 0, w, h);
  const x0 = (scan.hypeZoneStartSec / dur) * w;
  const x1 = (scan.hypeZoneEndSec / dur) * w;
  ctx.fillStyle = "rgba(255, 145, 0, 0.25)";
  ctx.fillRect(x0, 0, Math.max(4, x1 - x0), h);
  const peaks = scan.waveformPeaks;
  ctx.fillStyle = "rgba(79, 140, 255, 0.75)";
  for (let i = 0; i < peaks.length; i += 2) {
    const x = (i / peaks.length) * w;
    const bh = Math.max(2, peaks[i] * h * 0.85);
    ctx.fillRect(x, h / 2 - bh / 2, 1.5, bh);
  }
  const mx = (state.musicStartSec / dur) * w;
  ctx.strokeStyle = "#ff9100";
  ctx.beginPath();
  ctx.moveTo(mx, 0);
  ctx.lineTo(mx, h);
  ctx.stroke();
  $("music-start-text").textContent =
    state.hlMusicLockMode === "manual"
      ? `${formatManualLockLabel(state.musicStartSec)} / ${dur.toFixed(1)}s`
      : `Vào nhạc: ${state.musicStartSec.toFixed(1)}s / ${dur.toFixed(1)}s`;
}

function updateSafeZoneVisibility(): void {
  const checked = $<HTMLInputElement>("toggle-safezone").checked;
  const isLive = $("tab-live").classList.contains("active");
  const aspect = $<HTMLSelectElement>("aspect-mode").value as AspectMode;
  const show = checked && isLive && (state.activeScreen !== "highlight" || aspect !== "original");
  $("safezone-overlay").classList.toggle("hidden", !show);
  $("pan-x-row").classList.toggle("hidden", aspect === "original");
}

function updateEmptyHint(): void {
  if (state.activeScreen === "highlight") {
    $("empty-hint").classList.toggle("hidden", Boolean(state.track || state.sourceUrl));
    $("empty-hint-text").textContent = "Chọn Video Game bên trái để bắt đầu cắt cảnh";
  } else {
    const hasPhotos = getDualPhotoCount() > 0;
    $("empty-hint").classList.toggle("hidden", hasPhotos);
    $("empty-hint-text").textContent = "Chọn nhạc và 1–5 ảnh bên trái để xem trước mẫu tự sinh";
  }
}

function applyPersistedSettings(): void {
  const s = loadUserSettings();
  $<HTMLSelectElement>("color-filter").value = s.colorFilter;
  $<HTMLInputElement>("color-intensity").value = String(s.colorIntensity);
  $("color-intensity-val").textContent = `${s.colorIntensity}%`;
  $<HTMLInputElement>("vol-game").value = String(s.gameVolume);
  $("vol-game-val").textContent = `${s.gameVolume}%`;
  const safeMusicVol = Number.isFinite(s.musicVolume) ? s.musicVolume : 100;
  $<HTMLInputElement>("vol-music").value = String(safeMusicVol);
  $("vol-music-val").textContent = `${safeMusicVol}%`;
  $<HTMLInputElement>("dual-vol-music").value = String(safeMusicVol);
  $("dual-vol-music-val").textContent = `${safeMusicVol}%`;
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
  $<HTMLInputElement>("dual-flash-pct").value = String(s.dualFlashPercent);
  $("dual-flash-pct-val").textContent = `${s.dualFlashPercent}%`;
  $<HTMLInputElement>("dual-p2-clean").checked = s.dualPhoto2KeepOriginal;
  $<HTMLInputElement>("dual-p2-tilt").checked = s.dualPhoto2SmoothTilt;
  $<HTMLInputElement>("dual-vignette").checked = s.dualVignetteEnabled;
  $<HTMLSelectElement>("dual-transition-style").value = s.dualTransitionStyle;
  $<HTMLSelectElement>("dual-p1-motion").value = s.dualPhoto1Motion;
  $<HTMLInputElement>("dual-ai-enabled").checked = s.dualAiEnabled;
  $<HTMLInputElement>("dual-ai-key").value = s.dualAiApiKey;
  $<HTMLSelectElement>("dual-archetype").value = s.dualArchetype;
  $<HTMLInputElement>("fx-light-leak").checked = s.fxLightLeak;
  $<HTMLInputElement>("fx-dust").checked = s.fxDust;
  $<HTMLInputElement>("fx-caption").checked = s.fxCaption;
  $<HTMLSelectElement>("caption-case").value = s.captionCase;

  const ds = loadAiConfig();
  $<HTMLInputElement>("ds-api-key").value = ds.apiKey;
  $<HTMLInputElement>("ds-base-url").value = ds.baseUrl;
  $<HTMLInputElement>("ds-model").value = ds.model;
  $<HTMLInputElement>("ds-vision-enabled").checked = ds.enableVision;
  $("ds-status").textContent = ds.apiKey.trim() ? "Đã lưu mã khóa Trợ lý AI" : "Chưa nhập mã khóa";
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

function populateColorSelects(): void {
  const vnLabels: Record<ColorFilterId, string> = {
    ig_plum_rose_matte: "Hồng mận mờ",
    film_vintage_sharp: "Phim cổ điển",
    film_cool: "Phim lạnh",
    ig_mist_pink: "Hồng sương dịu",
    ig_dark_ff: "Tông đêm nổi",
    ig_vintage_film: "Phim hoài niệm",
    none: "Màu gốc",
    custom_cube: "Màu riêng",
  };
  const opts = COLOR_PRESETS.map(
    (p) => `<option value="${p.id}">${vnLabels[p.id] || p.label}</option>`
  ).join("");
  $<HTMLSelectElement>("color-filter").innerHTML = opts;
  $<HTMLSelectElement>("dual-color-filter").innerHTML = opts;
}

function wireEvents(): void {
  populateColorSelects();
  applyPersistedSettings();
  syncSettingsDrawerScope();

  $("mode-tab-templates").addEventListener("click", () => switchScreen("templates"));
  $("mode-tab-editor").addEventListener("click", () => switchScreen("editor"));
  $("mode-tab-highlight").addEventListener("click", () => switchScreen("highlight"));
  $("btn-open-manual-editor").addEventListener("click", () => switchScreen("editor"));

  // Template category filter pills
  document.querySelectorAll<HTMLButtonElement>("#template-category-pills .cat-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.templateFilterCategory = (btn.dataset.cat as AppState["templateFilterCategory"]) || "all";
      document
        .querySelectorAll<HTMLButtonElement>("#template-category-pills .cat-pill")
        .forEach((b) => b.classList.toggle("active", b === btn));
      renderTemplateGallery();
    });
  });

  // Audio & video upload triggers (reset input.value safely so re-selecting same file works)
  document.getElementById("video-dropzone")?.addEventListener("click", () => document.getElementById("video-input")?.click());
  document.getElementById("video-input")?.addEventListener("change", (e) => {
    const inp = e.target as HTMLInputElement;
    const f = inp.files?.[0];
    inp.value = "";
    if (f) void handleVideoFile(f);
  });
  document.getElementById("audio-dropzone")?.addEventListener("click", () => document.getElementById("audio-input")?.click());
  document.getElementById("dual-audio-dropzone")?.addEventListener("click", () => document.getElementById("audio-input")?.click());
  document.getElementById("audio-input")?.addEventListener("change", (e) => {
    const inp = e.target as HTMLInputElement;
    const f = inp.files?.[0];
    inp.value = "";
    if (f) void handleAudioFile(f);
  });

  $("btn-quick-audition").addEventListener("click", () => {
    configureIosPlaybackAudioSession();
    const audioEl = getPreviewAudioEl();
    if (audioEl && state.musicObjectUrl) {
      if (!audioEl.paused && !state.dualPlay) {
        audioEl.pause();
        $("btn-quick-audition").innerHTML = "&#9654; Nghe thử";
        return;
      }
      stopDualPreview();
      const audioDur = Math.max(0.1, state.musicAudio?.duration || audioEl.duration || 30);
      const vol = getSafeVolume01("dual-vol-music", 1.0);
      audioEl.muted = vol <= 0.001;
      audioEl.volume = vol;
      try {
        audioEl.currentTime = state.dualMusicStartOffset % audioDur;
      } catch {
        // ignore before metadata loaded
      }
      const p = audioEl.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
      $("btn-quick-audition").textContent = "Dừng nghe";
      audioEl.onended = () => {
        $("btn-quick-audition").innerHTML = "&#9654; Nghe thử";
      };
      return;
    }
    if (!state.musicAudio) return;
    if (state.auditionAudio) {
      try {
        state.auditionAudio.src.stop();
      } catch {}
      void state.auditionAudio.ctx.close().catch(() => {});
      state.auditionAudio = null;
      $("btn-quick-audition").innerHTML = "&#9654; Nghe thử";
      return;
    }
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    const src = ctx.createBufferSource();
    src.buffer = state.musicAudio;
    src.connect(ctx.destination);
    src.start(0, state.dualMusicStartOffset % Math.max(0.1, state.musicAudio.duration));
    state.auditionAudio = { ctx, src };
    $("btn-quick-audition").textContent = "Dừng nghe";
    src.onended = () => {
      state.auditionAudio = null;
      $("btn-quick-audition").innerHTML = "&#9654; Nghe thử";
    };
  });

  const saveVaultHandler = async () => {
    if (!state.musicRawFile || !state.musicAudio) {
      showToast("Hãy chọn nhạc trước khi lưu.", true);
      return;
    }
    await saveFavoriteTrack(
      state.musicRawFile.name,
      state.musicRawFile.buffer,
      state.musicAudio.duration,
      state.musicRawFile.mimeType
    );
    await refreshVaultUI();
    showToast(`Đã lưu "${state.musicRawFile.name}"!`);
  };
  $("btn-save-vault").addEventListener("click", () => void saveVaultHandler());
  $("btn-dual-save-vault").addEventListener("click", () => void saveVaultHandler());

  // Photo uploads & drag reorder (reset input.value safely so re-selecting same file works)
  document.getElementById("photo-top-dropzone")?.addEventListener("click", () => document.getElementById("photo-top-input")?.click());
  document.getElementById("photo-top-input")?.addEventListener("change", (e) => {
    const inp = e.target as HTMLInputElement;
    const f = inp.files?.[0];
    inp.value = "";
    if (f) void handlePhotoUpload(0, f);
  });
  document.getElementById("photo-bottom-dropzone")?.addEventListener("click", () => document.getElementById("photo-bottom-input")?.click());
  document.getElementById("photo-bottom-input")?.addEventListener("change", (e) => {
    const inp = e.target as HTMLInputElement;
    const f = inp.files?.[0];
    inp.value = "";
    if (f) void handlePhotoUpload(1, f);
  });
  document.getElementById("photo-extra-dropzone")?.addEventListener("click", () => document.getElementById("photo-extra-input")?.click());
  document.getElementById("photo-extra-input")?.addEventListener("change", (e) => {
    const inp = e.target as HTMLInputElement;
    const files = inp.files ? Array.from(inp.files) : [];
    inp.value = "";
    if (files.length > 0) void handleExtraPhotoFiles(files);
  });
  $("btn-photo-clear-all").addEventListener("click", () => {
    for (let i = 2; i < 5; i++) {
      const old = state.photos[i];
      if (old) {
        old.bitmap.close();
        URL.revokeObjectURL(old.thumbUrl);
        state.photos[i] = null;
      }
    }
    $<HTMLInputElement>("photo-extra-input").value = "";
    syncPhotosToLegacyAndGpu();
    regenerateTemplatesForCurrentMusic();
  });

  [0, 1].forEach((slotIdx) => {
    const tile = $(slotIdx === 0 ? "photo-top-dropzone" : "photo-bottom-dropzone");
    tile.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/plain", String(slotIdx));
    });
    tile.addEventListener("dragover", (e) => {
      e.preventDefault();
      tile.classList.add("drag-over");
    });
    tile.addEventListener("dragleave", () => tile.classList.remove("drag-over"));
    tile.addEventListener("drop", (e) => {
      e.preventDefault();
      tile.classList.remove("drag-over");
      const from = Number(e.dataTransfer?.getData("text/plain") ?? "-1");
      if (Number.isInteger(from) && from >= 0) swapPhotoSlots(from, slotIdx);
    });
  });

  // Duration pills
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
    $("dual-custom-duration-val").textContent = `${Number($<HTMLInputElement>("dual-custom-duration").value).toFixed(1)}s`;
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("dual-custom-duration"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("dual-custom-duration-val").textContent = `${v.toFixed(1)}s`;
    },
    onCommit: (v) => {
      stopDualPreview();
      state.dualDurationMode = "custom";
      state.dualCustomDurationSec = v || 20;
      persistCurrentSettings();
      recomputeDualDurationAndBeats();
    },
  });
  $("btn-dual-next-drop").addEventListener("click", () => {
    stopDualPreview();
    const analysis = state.dualFullAnalysis;
    if (!analysis || analysis.dropCandidates.length < 2) return;
    state.dualActiveCandIdx = (state.dualActiveCandIdx + 1) % analysis.dropCandidates.length;
    state.dualMusicLockMode = "auto";
    $<HTMLSelectElement>("dual-music-mode").value = "auto_drop";
    persistCurrentSettings();
    const cand = analysis.dropCandidates[state.dualActiveCandIdx];
    applyDualWindowFromOffset(cand.musicStartOffset, cand.globalDropTime);
    syncMusicLockBadgesUI();
  });
  document.getElementById("dual-music-mode")?.addEventListener("change", () => {
    stopDualPreview();
    state.dualMusicLockMode = "auto";
    persistCurrentSettings();
    if (state.dualFullAnalysis) {
      if ($<HTMLSelectElement>("dual-music-mode").value === "auto_drop") {
        const cands = state.dualFullAnalysis.dropCandidates;
        const cand = cands[state.dualActiveCandIdx % cands.length];
        applyDualWindowFromOffset(cand.musicStartOffset, cand.globalDropTime);
      } else {
        applyDualWindowFromOffset(0);
      }
    }
    syncMusicLockBadgesUI();
  });

  // Direct drag pan inside 9:16 canvas
  const dualCanvas = $<HTMLCanvasElement>("dual-preview-canvas");
  let dragSlot: "top" | "bottom" | null = null;
  let lastX = 0;
  let lastY = 0;
  dualCanvas.addEventListener("pointerdown", (e) => {
    stopDualPreview();
    const proj = timelineStore.getProject();
    dragSlot = state.dualCurrentTimeSec < proj.audioTrack.dropTime ? "top" : "bottom";
    lastX = e.clientX;
    lastY = e.clientY;
    dualCanvas.setPointerCapture(e.pointerId);
  });
  dualCanvas.addEventListener("pointermove", (e) => {
    if (!dragSlot) return;
    const rect = dualCanvas.getBoundingClientRect();
    const dx = (e.clientX - lastX) / Math.max(1, rect.width);
    const dy = (e.clientY - lastY) / Math.max(1, rect.height);
    lastX = e.clientX;
    lastY = e.clientY;
    const target = dragSlot === "top" ? state.topTransform : state.bottomTransform;
    target.panX = Math.max(-0.45, Math.min(0.45, target.panX + dx));
    target.panY = Math.max(-0.45, Math.min(0.45, target.panY + dy));
    renderDualPreviewFrame();
  });
  const endDrag = () => {
    dragSlot = null;
  };
  dualCanvas.addEventListener("pointerup", endDrag);
  dualCanvas.addEventListener("pointercancel", endDrag);

  $("btn-dual-play").addEventListener("click", startDualPreview);
  bindDebouncedRangeSlider($<HTMLInputElement>("dual-seek-bar"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      stopDualPreview();
      $("timecode-text").textContent = `${formatShortMMSS(v)} / ${formatShortMMSS(timelineStore.getProject().durationSec)}`;
    },
    onCommit: (v) => {
      stopDualPreview();
      renderDualPreviewFrame(v);
      const audioEl = getPreviewAudioEl();
      if (audioEl && state.musicObjectUrl) {
        const audioDur = Math.max(0.1, state.musicAudio?.duration || audioEl.duration || 30);
        try {
          audioEl.currentTime = (timelineStore.getProject().audioTrack.musicStartOffset + v) % audioDur;
        } catch {
          // ignore
        }
      }
    },
  });

  const setCompare = (active: boolean) => {
    if (state.isBakedPreview && active) return;
    state.bypassColor = active;
    $("compare-badge").classList.toggle("hidden", !active);
    if (state.activeScreen === "highlight") renderCurrentVideoFrame();
    else renderDualPreviewFrame();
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

  // Modals: Tùy chỉnh, Cài đặt ứng dụng, Chữ 2 dòng, Lưu làm Mẫu riêng
  const advDrawer = $("advanced-drawer");
  const capModal = $("caption-modal");
  const tplModal = $("save-template-modal");

  const refreshSystemSettingsPanel = () => {
    const pwaStatusEl = document.getElementById("web-pwa-status");
    const pwaInstallBtn = document.getElementById("btn-settings-pwa-install") as HTMLButtonElement | null;
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as unknown as { standalone?: boolean }).standalone === true;
    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent || "");
    if (pwaStatusEl) {
      if (isStandalone) {
        pwaStatusEl.textContent = "Ứng dụng đã được cài đặt trên thiết bị này.";
      } else if (state.deferredPrompt?.prompt) {
        pwaStatusEl.textContent = "Sẵn sàng cài đặt nhanh ra màn hình chính.";
      } else if (isIos) {
        pwaStatusEl.textContent = "Trên iPhone/iPad: bấm Chia sẻ → Thêm vào MH chính.";
      } else {
        pwaStatusEl.textContent = "Mở bằng Chrome hoặc Safari để cài ứng dụng ra màn hình.";
      }
    }
    if (pwaInstallBtn) {
      pwaInstallBtn.disabled = isStandalone;
      pwaInstallBtn.textContent = isStandalone ? "Đã cài đặt" : "Cài ứng dụng";
    }

    const deviceInfoEl = document.getElementById("web-settings-device-info");
    if (deviceInfoEl) {
      const hasWebCodecs = typeof VideoEncoder !== "undefined" && typeof VideoDecoder !== "undefined";
      const screenTag = `${window.innerWidth}×${window.innerHeight}`;
      deviceInfoEl.textContent = `Xử lý video: ${hasWebCodecs ? "Sẵn sàng" : "Chế độ dự phòng"} · Màn hình ${screenTag}`;
    }

    const vaultSummaryEl = document.getElementById("web-vault-summary");
    if (vaultSummaryEl) {
      void listFavoriteTracks()
        .then((tracks) => {
          vaultSummaryEl.textContent = `Đã lưu ${tracks.length} bài nhạc trong kho cá nhân.`;
        })
        .catch(() => {
          vaultSummaryEl.textContent = "Không đọc được số bài nhạc đã lưu.";
        });
    }
  };

  const openAdvancedDrawer = (mode: "customize" | "settings") => {
    stopDualPreview();
    const srcVid = $<HTMLVideoElement>("source-video");
    if (!srcVid.paused) srcVid.pause();
    advDrawer.dataset.modalMode = mode;
    const titleEl = document.getElementById("advanced-drawer-title");
    if (titleEl) {
      titleEl.textContent = mode === "customize" ? "Tùy chỉnh" : "Cài đặt ứng dụng";
    }
    document.getElementById("web-settings-customize-group")?.classList.toggle("hidden", mode !== "customize");
    document.getElementById("web-settings-system-group")?.classList.toggle("hidden", mode !== "settings");
    syncSettingsDrawerScope();
    advDrawer.classList.remove("hidden");
    if (mode === "settings") {
      refreshSystemSettingsPanel();
    } else if (state.activeScreen === "highlight" && state.musicAudio) {
      document.getElementById("music-box")?.classList.remove("hidden");
      drawMusicWaveform();
      syncMusicLockBadgesUI();
    }
  };

  $("btn-open-settings").addEventListener("click", () => openAdvancedDrawer("settings"));
  $("btn-open-advanced-hl").addEventListener("click", () => openAdvancedDrawer("customize"));
  document.getElementById("btn-open-customize-dual")?.addEventListener("click", () => openAdvancedDrawer("customize"));
  $("btn-close-advanced").addEventListener("click", () => advDrawer.classList.add("hidden"));
  advDrawer.addEventListener("click", (e) => {
    if (e.target === advDrawer) advDrawer.classList.add("hidden");
  });

  document.getElementById("btn-settings-pwa-install")?.addEventListener("click", async () => {
    if (state.deferredPrompt?.prompt) {
      try {
        await state.deferredPrompt.prompt();
        state.deferredPrompt = null;
        $("pwa-banner").classList.add("hidden");
        refreshSystemSettingsPanel();
      } catch {
        showToast("Không thể mở hộp thoại cài đặt lúc này.", true);
      }
      return;
    }
    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent || "");
    showToast(
      isIos
        ? "Trên Safari: bấm Chia sẻ → Thêm vào MH chính."
        : "Hãy dùng trình duyệt Chrome hoặc Safari để cài ứng dụng."
    );
  });

  document.getElementById("btn-reset-web-prefs")?.addEventListener("click", () => {
    saveUserSettings(DEFAULT_USER_SETTINGS);
    applyPersistedSettings();
    syncMusicLockBadgesUI();
    persistCurrentSettings();
    if (state.activeScreen === "highlight") renderCurrentVideoFrame();
    else renderDualPreviewFrame();
    refreshSystemSettingsPanel();
    showToast("Đã khôi phục cài đặt mặc định.");
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!advDrawer.classList.contains("hidden")) advDrawer.classList.add("hidden");
    if (!capModal.classList.contains("hidden")) capModal.classList.add("hidden");
    if (!tplModal.classList.contains("hidden")) tplModal.classList.add("hidden");
  });

  $("btn-open-caption-modal").addEventListener("click", () => capModal.classList.remove("hidden"));
  $("btn-close-caption-modal").addEventListener("click", () => capModal.classList.add("hidden"));
  capModal.addEventListener("click", (e) => {
    if (e.target === capModal) capModal.classList.add("hidden");
  });

  const openSaveTemplateModal = () => {
    const inp = $<HTMLInputElement>("user-template-name-input");
    inp.value = `${timelineStore.getProject().templateName} (Riêng)`;
    tplModal.classList.remove("hidden");
    inp.focus();
  };
  $("btn-close-save-tpl").addEventListener("click", () => tplModal.classList.add("hidden"));
  tplModal.addEventListener("click", (e) => {
    if (e.target === tplModal) tplModal.classList.add("hidden");
  });
  $("btn-confirm-save-tpl").addEventListener("click", () => {
    const name = $<HTMLInputElement>("user-template-name-input").value.trim() || "Mẫu riêng của tôi";
    const bp = extractUserTemplateFromProject(timelineStore.getProject(), name);
    state.userTemplates = saveUserTemplate(bp);
    state.selectedTemplateId = bp.id;
    tplModal.classList.add("hidden");
    regenerateTemplatesForCurrentMusic();
    showToast(`Đã lưu "${name}" vào mục Mẫu của tôi!`);
  });

  // Caption & AI controls
  $("fx-caption").addEventListener("change", () => {
    persistCurrentSettings();
    state.captionRenderer?.invalidate();
    renderDualPreviewFrame();
  });
  $("caption-case").addEventListener("change", () => {
    persistCurrentSettings();
    if ($<HTMLTextAreaElement>("caption-input").value.trim()) applyCaptionsFromTextarea();
  });
  $("btn-caption-apply").addEventListener("click", applyCaptionsFromTextarea);
  $("btn-caption-ai").addEventListener("click", async () => {
    const rawLyrics = $<HTMLTextAreaElement>("caption-input").value;
    if (!rawLyrics.trim()) {
      showToast("Hãy dán lời bài hát vào ô trước!", true);
      return;
    }
    const cfg = loadAiConfig();
    if (!cfg.apiKey) {
      applyCaptionsFromTextarea();
      return;
    }
    const btn = $<HTMLButtonElement>("btn-caption-ai");
    btn.disabled = true;
    try {
      const out = await requestAiCaptions({
        cfg,
        lyrics: rawLyrics,
        clipDur: timelineStore.getProject().durationSec,
        dropTime: timelineStore.getProject().audioTrack.dropTime,
        bpm: timelineStore.getProject().audioTrack.bpm,
        caseMode: $<HTMLSelectElement>("caption-case").value as CaptionCaseMode,
      });
      if (out.captions && out.captions.length > 0) {
        state.dualCaptions = out.captions;
        const proj = timelineStore.getProject();
        proj.captionBlocks = out.captions.map((c, idx) => ({
          id: `cap_${idx + 1}`,
          startSec: c.start,
          endSec: c.end,
          line1: c.line1,
          line2: c.line2,
          fontSizeScale: 1.0,
          yPercent: 78,
          style: "classic",
        }));
        timelineStore.setProject(proj);
        state.captionRenderer?.invalidate();
        renderCaptionList();
        renderDualPreviewFrame();
        showToast(`Đã chia xong ${out.captions.length} câu chữ chạy!`);
      } else {
        applyCaptionsFromTextarea();
      }
    } catch (err) {
      showToast((err as Error).message || "Không thể chia chữ bằng Trợ lý AI.", true);
    } finally {
      btn.disabled = false;
    }
  });

  // Settings modal controls
  const colorFilter = $<HTMLSelectElement>("color-filter");
  colorFilter.addEventListener("change", () => {
    $("custom-lut-row").classList.toggle("hidden", colorFilter.value !== "custom_cube");
    persistCurrentSettings();
    renderCurrentVideoFrame();
  });
  $("btn-pick-lut").addEventListener("click", () => $("lut-input").click());
  $("lut-input").addEventListener("change", async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const txt = await file.text();
    const parsed = parseCubeLut(txt);
    state.customLutContent = txt;
    state.gpu?.setCustomCubeLut(parsed);
    state.splitGpu?.setCustomCubeLut(parsed);
    $("lut-filename").textContent = parsed.title;
    renderCurrentVideoFrame();
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("color-intensity"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("color-intensity-val").textContent = `${Math.round(v)}%`;
      if (state.activeScreen === "highlight") renderCurrentVideoFrame();
    },
    onCommit: () => {
      persistCurrentSettings();
      renderCurrentVideoFrame();
    },
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("dual-color-intensity"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("dual-color-intensity-val").textContent = `${Math.round(v)}%`;
    },
    onCommit: (v) => {
      const p = timelineStore.getProject();
      if (p.mediaClips[0]) p.mediaClips[0].colorIntensity = v / 100;
      persistCurrentSettings();
      renderDualPreviewFrame();
    },
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("dual-flash-pct"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("dual-flash-pct-val").textContent = `${Math.round(v)}%`;
    },
    onCommit: (v) => {
      state.dualFlashPercent = Math.max(0, Math.min(40, Math.round(v)));
      const p = timelineStore.getProject();
      p.flashIntensity = state.dualFlashPercent / 100;
      persistCurrentSettings();
      renderDualPreviewFrame();
    },
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("dual-vol-music"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("dual-vol-music-val").textContent = `${Math.round(v)}%`;
      const audioEl = getPreviewAudioEl();
      if (audioEl) {
        const vol = Math.max(0, Math.min(1, v / 100));
        audioEl.volume = vol;
        audioEl.muted = vol <= 0.001;
      }
    },
    onCommit: (v) => {
      const p = timelineStore.getProject();
      p.audioTrack.volume = v / 100;
      persistCurrentSettings();
    },
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("dual-music-start"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("dual-music-start-val").textContent = formatMinSec(v);
    },
    onCommit: (v) => {
      const trackDur = state.musicAudio?.duration ?? 0;
      const locked = lockManualMusicStart(v, trackDur);
      state.dualMusicLockMode = locked.mode;
      state.dualMusicStartOffset = locked.startSec;
      applyDualWindowFromOffset(locked.startSec);
      syncMusicLockBadgesUI();
      const audioEl = getPreviewAudioEl();
      if (audioEl && audioEl.paused && state.musicObjectUrl) {
        try {
          audioEl.currentTime = state.dualMusicStartOffset;
        } catch {
          // ignore
        }
      }
    },
  });
  $("dual-music-start").addEventListener("blur", () => {
    const v = Number($<HTMLInputElement>("dual-music-start").value);
    const locked = lockManualMusicStart(v, state.musicAudio?.duration ?? 0);
    state.dualMusicLockMode = locked.mode;
    state.dualMusicStartOffset = locked.startSec;
    applyDualWindowFromOffset(locked.startSec);
    syncMusicLockBadgesUI();
  });
  document.getElementById("btn-dual-music-auto")?.addEventListener("click", () => {
    const c0 = state.dualFullAnalysis?.dropCandidates[0];
    const autoSec = c0 ? c0.musicStartOffset : 0;
    const reset = resetMusicStartToAuto(autoSec, state.musicAudio?.duration ?? 0);
    state.dualMusicLockMode = reset.mode;
    state.dualMusicStartOffset = reset.startSec;
    $<HTMLSelectElement>("dual-music-mode").value = "auto_drop";
    applyDualWindowFromOffset(reset.startSec, c0?.globalDropTime);
    syncMusicLockBadgesUI();
    showToast("Đã bật lại tự động chọn đoạn vào nhạc.");
  });
  const musicCanvasEl = document.getElementById("music-canvas") as HTMLCanvasElement | null;
  if (musicCanvasEl) {
    let draggingHlMusic = false;
    const pickHlMusicAt = (evt: PointerEvent) => {
      const dur = state.musicScan?.durationSec ?? state.musicAudio?.duration ?? 0;
      if (dur <= 0) return;
      const rect = musicCanvasEl.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (evt.clientX - rect.left) / Math.max(1, rect.width)));
      const locked = lockManualMusicStart(ratio * dur, dur);
      state.hlMusicLockMode = locked.mode;
      state.musicStartSec = locked.startSec;
      drawMusicWaveform();
      syncMusicLockBadgesUI();
      $("audio-meta").textContent = `${formatManualLockLabel(locked.startSec)} / ${dur.toFixed(1)}s`;
    };
    musicCanvasEl.addEventListener("pointerdown", (e) => {
      draggingHlMusic = true;
      try {
        musicCanvasEl.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      pickHlMusicAt(e);
    });
    window.addEventListener("pointermove", (e) => { if (draggingHlMusic) pickHlMusicAt(e); });
    window.addEventListener("pointerup", () => { draggingHlMusic = false; });
    window.addEventListener("pointercancel", () => { draggingHlMusic = false; });
  }
  document.getElementById("btn-hl-music-auto")?.addEventListener("click", () => {
    const autoSec = state.musicScan?.hypeDropStartSec ?? 0;
    const reset = resetMusicStartToAuto(autoSec, state.musicAudio?.duration ?? 0);
    state.hlMusicLockMode = reset.mode;
    state.musicStartSec = reset.startSec;
    drawMusicWaveform();
    syncMusicLockBadgesUI();
    showToast("Đã bật lại tự động chọn đoạn vào nhạc.");
  });
  document.getElementById("btn-preview-music")?.addEventListener("click", () => {
    configureIosPlaybackAudioSession();
    const audioEl = getPreviewAudioEl();
    if (!audioEl || !state.musicObjectUrl) return;
    const btn = $("btn-preview-music");
    if (!audioEl.paused && state.hlMusicStandalone) {
      state.hlMusicStandalone = false;
      if (state.hlStandaloneTimer) clearTimeout(state.hlStandaloneTimer);
      audioEl.pause();
      btn.textContent = "Nghe thử 5s";
      return;
    }
    stopDualPreview();
    const srcVideo = $<HTMLVideoElement>("source-video");
    if (!srcVideo.paused) srcVideo.pause();
    const vol = getSafeVolume01("vol-music", 1.0);
    audioEl.muted = vol <= 0.001;
    audioEl.volume = vol;
    try {
      audioEl.currentTime = Math.max(0, state.musicStartSec || 0);
    } catch {
      // ignore
    }
    state.hlMusicStandalone = true;
    void audioEl.play()?.then(() => {
      btn.textContent = "Dừng nghe";
      if (state.hlStandaloneTimer) clearTimeout(state.hlStandaloneTimer);
      state.hlStandaloneTimer = setTimeout(() => {
        state.hlMusicStandalone = false;
        if (!state.dualPlay) {
          audioEl.pause();
          btn.textContent = "Nghe thử 5s";
        }
      }, 5000);
    }).catch(() => {
      state.hlMusicStandalone = false;
    });
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("dual-drop-time"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      const lbl = `${v.toFixed(1)}s`;
      $("dual-drop-val").textContent = lbl;
      $("dual-climax-badge").textContent = `Cao trào ${lbl}`;
    },
    onCommit: (val) => {
      const synced = syncDualTimingUI({
        durationSec: state.dualDurationSec,
        musicStartOffset: state.dualMusicStartOffset,
        musicDurationSec: state.musicAudio?.duration ?? 0,
        dropTimeInClip: val,
        kickCount: state.dualKickTimes.length,
        hasMusic: Boolean(state.musicAudio),
      });
      state.dualDropTime = synced.dropTimeInClip;
      if (state.dualFullAnalysis?.workMono && state.dualFullAnalysis.workSampleRate) {
        const sr = state.dualFullAnalysis.workSampleRate;
        const i0 = Math.max(0, Math.floor(state.dualMusicStartOffset * sr));
        const i1 = Math.min(state.dualFullAnalysis.workMono.length, Math.ceil((state.dualMusicStartOffset + state.dualDurationSec) * sr));
        const slice = state.dualFullAnalysis.workMono.subarray(i0, Math.max(i0 + 512, i1));
        const q = buildQuantizedKickGrid(slice, sr, {
          dropTime: state.dualDropTime,
          clipDurationSec: state.dualDurationSec,
          beatDensity: state.dualBeatDensity,
        });
        state.dualBpm = q.bpm;
        state.dualPhoto1KeyTimes = q.motionGridTimes;
        state.dualKickTimes = q.kickTimes;
      }
      syncDualTimingUI({
        durationSec: state.dualDurationSec,
        musicStartOffset: state.dualMusicStartOffset,
        musicDurationSec: state.musicAudio?.duration ?? 0,
        dropTimeInClip: state.dualDropTime,
        kickCount: state.dualKickTimes.length,
        hasMusic: Boolean(state.musicAudio),
      });
      regenerateTemplatesForCurrentMusic();
    },
  });
  ["aspect-mode", "toggle-safezone", "impact-mode", "quality-preset", "loop-short-music", "dual-quality"].forEach((id) => {
    $(id).addEventListener("change", () => {
      updateSafeZoneVisibility();
      persistCurrentSettings();
      if (state.activeScreen === "highlight") renderCurrentVideoFrame();
    });
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("vol-game"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("vol-game-val").textContent = `${Math.round(v)}%`;
      const srcVideo = $<HTMLVideoElement>("source-video");
      const gv = Math.max(0, Math.min(1, v / 100));
      srcVideo.volume = gv;
      srcVideo.muted = gv <= 0.001;
    },
    onCommit: () => {
      persistCurrentSettings();
    },
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("vol-music"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("vol-music-val").textContent = `${Math.round(v)}%`;
      const audioEl = getPreviewAudioEl();
      if (audioEl) {
        const vol = Math.max(0, Math.min(1, v / 100));
        audioEl.volume = vol;
        audioEl.muted = vol <= 0.001;
      }
    },
    onCommit: () => {
      persistCurrentSettings();
    },
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("game-offset-ms"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("game-offset-ms-val").textContent = `${Math.round(v)}ms`;
      const srcVideo = $<HTMLVideoElement>("source-video");
      if (!srcVideo.paused && state.activeScreen === "highlight") {
        const fallbackDur = state.track?.durationSec || (Number.isFinite(srcVideo.duration) ? srcVideo.duration : 0);
        const kt = computeHlKeepTime(getEffectiveHlKeepSegments(), srcVideo.currentTime, fallbackDur);
        syncHlMusicPlayback(kt.virtualTime, true, true);
      }
    },
    onCommit: (v) => {
      document.querySelectorAll<HTMLButtonElement>(".offset-chip").forEach((c) => {
        c.classList.toggle("active", Number(c.dataset.offset) === Math.round(v));
      });
    },
  });
  document.querySelectorAll<HTMLButtonElement>(".offset-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const off = Number(chip.dataset.offset || 0);
      $<HTMLInputElement>("game-offset-ms").value = String(off);
      $("game-offset-ms-val").textContent = `${off}ms`;
      document.querySelectorAll<HTMLButtonElement>(".offset-chip").forEach((c) => c.classList.toggle("active", c === chip));
      const srcVideo = $<HTMLVideoElement>("source-video");
      if (!srcVideo.paused && state.activeScreen === "highlight") {
        const fallbackDur = state.track?.durationSec || (Number.isFinite(srcVideo.duration) ? srcVideo.duration : 0);
        const kt = computeHlKeepTime(getEffectiveHlKeepSegments(), srcVideo.currentTime, fallbackDur);
        syncHlMusicPlayback(kt.virtualTime, true, true);
      }
    });
  });
  bindDebouncedRangeSlider($<HTMLInputElement>("pan-x"), {
    debounceMs: 120,
    onPreviewLabel: (v) => {
      $("pan-x-val").textContent = `${Math.round(v)}%`;
      if (state.activeScreen === "highlight") renderCurrentVideoFrame();
    },
    onCommit: () => {
      if (state.activeScreen === "highlight") renderCurrentVideoFrame();
    },
  });

  // AI settings inside modal
  const syncDsCfg = () => {
    const saved = saveAiConfig({
      apiKey: $<HTMLInputElement>("ds-api-key").value,
      baseUrl: $<HTMLInputElement>("ds-base-url").value,
      model: $<HTMLInputElement>("ds-model").value,
      enableVision: $<HTMLInputElement>("ds-vision-enabled").checked,
    });
    $("ds-status").textContent = saved.apiKey ? "Đã lưu mã khóa Trợ lý AI" : "Chưa nhập mã khóa";
  };
  document.querySelectorAll<HTMLButtonElement>("#ai-preset-bar button[data-ai-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = AI_MODEL_PRESETS.find((x) => x.id === btn.dataset.aiPreset);
      document
        .querySelectorAll<HTMLButtonElement>("#ai-preset-bar button[data-ai-preset]")
        .forEach((b) => b.classList.toggle("active", b === btn));
      if (p && p.id !== "custom") {
        $<HTMLInputElement>("ds-base-url").value = p.baseUrl;
        $<HTMLInputElement>("ds-model").value = p.model;
      }
      syncDsCfg();
    });
  });
  $("btn-ds-test").addEventListener("click", async () => {
    const btn = $<HTMLButtonElement>("btn-ds-test");
    btn.disabled = true;
    try {
      syncDsCfg();
      const res = await testAiConnection(loadAiConfig());
      $("ds-status").textContent = res.message;
      showToast(res.message, !res.ok);
    } catch (err) {
      showToast((err as Error).message || "Không thể kiểm tra kết nối Trợ lý AI.", true);
    } finally {
      btn.disabled = false;
    }
  });
  $("btn-ds-direct").addEventListener("click", async () => {
    syncDsCfg();
    if (!state.dualTelemetry || !state.dualRecipe) {
      showToast("Hãy chọn nhạc trước khi nhờ Trợ lý AI!", true);
      return;
    }
    const btn = $<HTMLButtonElement>("btn-ds-direct");
    btn.disabled = true;
    try {
      const cfg = loadAiConfig();
      const imgs = cfg.enableVision ? compressImagesForVision([state.topBitmap, state.bottomBitmap], 512, 0.72) : [];
      const res = await directEditRecipeWithAi({
        cfg,
        telemetry: state.dualTelemetry,
        photoCount: Math.max(1, getDualPhotoCount() || 2),
        lyrics: $<HTMLTextAreaElement>("caption-input").value,
        imageDataUrls: imgs,
        offlineRecipe: state.dualRecipe,
        clipDur: timelineStore.getProject().durationSec,
        caseMode: $<HTMLSelectElement>("caption-case").value as CaptionCaseMode,
      });
      const matched = state.generatedTemplates.find((g) => g.blueprint.archetype === res.recipe.archetypeId);
      if (matched) applyGeneratedTemplate(matched);
      showToast(`Trợ lý AI đã gợi ý mẫu: ${matched?.blueprint.name || res.recipe.label}`);
    } catch (err) {
      showToast((err as Error).message || "Trợ lý AI gặp lỗi khi chọn mẫu.", true);
    } finally {
      btn.disabled = false;
    }
  });
  $("btn-dual-ai-scan").addEventListener("click", async () => {
    if (!state.musicAudio) {
      showToast("Hãy chọn nhạc trước khi quét bằng AI!", true);
      return;
    }
    const key = $<HTMLInputElement>("dual-ai-key").value.trim();
    if (!key) {
      showToast("Hãy nhập mã khóa mở rộng trước!", true);
      return;
    }
    const btn = $<HTMLButtonElement>("btn-dual-ai-scan");
    btn.disabled = true;
    try {
      const aiDir = await analyzeMusicWithGemini(
        audioBufferToMono(state.musicAudio),
        state.musicAudio.sampleRate,
        state.dualDurationSec,
        key
      );
      if (state.dualFullAnalysis) {
        state.dualFullAnalysis.aiDirection = aiDir;
        const offsetToUse =
          state.dualMusicLockMode === "manual" ? state.dualMusicStartOffset : aiDir.bestClipStartSec;
        applyDualWindowFromOffset(offsetToUse, aiDir.exactDropImpactSec);
        syncMusicLockBadgesUI();
      }
      showToast("Đã quét cấu trúc nhạc bằng AI.");
    } catch (err) {
      showToast((err as Error).message || "Không thể quét nhạc bằng AI lúc này.", true);
    } finally {
      btn.disabled = false;
    }
  });

  // Highlight Video Tab wiring (0s Live EDL Player + 60fps WebGL2 LUT + Live Music Sync)
  const video = $<HTMLVideoElement>("source-video");
  const getHlFallbackDur = () =>
    state.track?.durationSec || (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0);
  const updateHlTimecodeText = (rawSec: number) => {
    const effectiveKeep = getEffectiveHlKeepSegments();
    const fallbackDur = getHlFallbackDur();
    const kt = computeHlKeepTime(effectiveKeep, rawSec, fallbackDur);
    if (effectiveKeep.length > 0 && kt.totalKeep > 0) {
      $("timecode-text").textContent = `${formatTime(kt.virtualTime)} / ${formatTime(kt.totalKeep)}`;
    } else {
      $("timecode-text").textContent = formatTime(kt.virtualTime);
    }
  };
  const loop = () => {
    if (!video.paused && !video.ended && state.activeScreen === "highlight") {
      const effectiveKeep = getEffectiveHlKeepSegments();
      const fallbackDur = getHlFallbackDur();
      const kt = computeHlKeepTime(effectiveKeep, video.currentTime, fallbackDur);
      let virtualTime = kt.virtualTime;
      let forceJumpSync = false;
      if (effectiveKeep.length > 0) {
        if (!kt.insideKeep) {
          if (kt.nextKeepStart === null) {
            video.pause();
            pauseHlLiveMusic();
            video.currentTime = effectiveKeep[0].start;
            $<HTMLInputElement>("seek-bar").value = String(video.currentTime);
            updateHlTimecodeText(video.currentTime);
            drawCutMap();
            renderCurrentVideoFrame();
            state.hlLiveRafId = 0;
            return;
          }
          const now = performance.now();
          if (now - state.hlLastJumpAt > 80) {
            state.hlLastJumpAt = now;
            video.currentTime = kt.nextKeepStart;
            const nextKt = computeHlKeepTime(effectiveKeep, kt.nextKeepStart, fallbackDur);
            virtualTime = nextKt.virtualTime;
            forceJumpSync = true;
          }
        }
        $("timecode-text").textContent =
          kt.totalKeep > 0
            ? `${formatTime(virtualTime)} / ${formatTime(kt.totalKeep)}`
            : formatTime(virtualTime);
      } else {
        $("timecode-text").textContent = formatTime(virtualTime);
      }
      // Never spam audioEl.currentTime during normal frames; forceSeek only on red-cut jump
      syncHlMusicPlayback(virtualTime, true, forceJumpSync);
      renderCurrentVideoFrame();
      $<HTMLInputElement>("seek-bar").value = String(video.currentTime);
      drawCutMap();
      state.hlLiveRafId = requestAnimationFrame(loop);
    } else {
      state.hlLiveRafId = 0;
    }
  };
  video.addEventListener("play", () => {
    configureIosPlaybackAudioSession();
    if (state.hlMusicStandalone) {
      state.hlMusicStandalone = false;
      if (state.hlStandaloneTimer) clearTimeout(state.hlStandaloneTimer);
      const btnPrevMusic = document.getElementById("btn-preview-music");
      if (btnPrevMusic) btnPrevMusic.textContent = "Nghe thử 5s";
    }
    $("btn-play-pause").textContent = "|| Dừng";
    const effectiveKeep = getEffectiveHlKeepSegments();
    const fallbackDur = getHlFallbackDur();
    const kt = computeHlKeepTime(effectiveKeep, video.currentTime, fallbackDur);
    if (effectiveKeep.length > 0 && !kt.insideKeep) {
      const targetStart = kt.nextKeepStart !== null ? kt.nextKeepStart : effectiveKeep[0].start;
      video.currentTime = targetStart;
      const nextKt = computeHlKeepTime(effectiveKeep, targetStart, fallbackDur);
      syncHlMusicPlayback(nextKt.virtualTime, true, true);
    } else {
      syncHlMusicPlayback(kt.virtualTime, true, false);
    }
    if (state.hlLiveRafId) cancelAnimationFrame(state.hlLiveRafId);
    state.hlLiveRafId = requestAnimationFrame(loop);
  });
  video.addEventListener("pause", () => {
    if (state.hlLiveRafId) {
      cancelAnimationFrame(state.hlLiveRafId);
      state.hlLiveRafId = 0;
    }
    pauseHlLiveMusic();
    $("btn-play-pause").innerHTML = "&#9654; Phát";
  });
  video.addEventListener("ended", () => {
    if (state.hlLiveRafId) {
      cancelAnimationFrame(state.hlLiveRafId);
      state.hlLiveRafId = 0;
    }
    pauseHlLiveMusic();
    $("btn-play-pause").innerHTML = "&#9654; Phát";
  });
  video.addEventListener("seeked", () => {
    renderCurrentVideoFrame();
    updateHlTimecodeText(video.currentTime);
    drawCutMap();
    if (!video.paused && state.activeScreen === "highlight") {
      const kt = computeHlKeepTime(getEffectiveHlKeepSegments(), video.currentTime, getHlFallbackDur());
      syncHlMusicPlayback(kt.virtualTime, true, true);
    }
  });
  $("btn-play-pause").addEventListener("click", () => {
    if (!state.track && !state.sourceUrl) return;
    if (video.paused) {
      // Synchronously start audio inside the same user gesture (before any await)
      configureIosPlaybackAudioSession();
      syncHlAudioVolumes();
      const effectiveKeep = getEffectiveHlKeepSegments();
      const fallbackDur = getHlFallbackDur();
      const kt = computeHlKeepTime(effectiveKeep, video.currentTime, fallbackDur);
      if (effectiveKeep.length > 0 && !kt.insideKeep) {
        const targetStart = kt.nextKeepStart !== null ? kt.nextKeepStart : effectiveKeep[0].start;
        video.currentTime = targetStart;
        const nextKt = computeHlKeepTime(effectiveKeep, targetStart, fallbackDur);
        syncHlMusicPlayback(nextKt.virtualTime, true, true);
      } else {
        syncHlMusicPlayback(kt.virtualTime, true, true);
      }
      void video.play()?.catch(() => {});
    } else {
      video.pause();
    }
  });
  $<HTMLInputElement>("seek-bar").addEventListener("input", () => {
    if (state.track) video.currentTime = Number($<HTMLInputElement>("seek-bar").value);
  });
  $("cutmap-canvas").addEventListener("click", (e) => {
    if (!state.track) return;
    const rect = $("cutmap-canvas").getBoundingClientRect();
    const clickTime = ((e.clientX - rect.left) / Math.max(1, rect.width)) * state.track.durationSec;
    video.currentTime = clickTime;
    const hitIdx = state.segments.findIndex((s) => clickTime >= s.start && clickTime <= s.end);
    if (hitIdx >= 0) {
      state.selectedSegmentIdx = hitIdx;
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
    state.segments = nudgeSegmentEdge(state.segments, state.selectedSegmentIdx, edge, delta, state.track.durationSec);
    syncSegmentsToKeepBad();
    drawCutMap();
  };
  $("btn-seg-start-minus").addEventListener("click", () => applyEdgeNudge("start", -0.2));
  $("btn-seg-start-plus").addEventListener("click", () => applyEdgeNudge("start", 0.2));
  $("btn-seg-end-minus").addEventListener("click", () => applyEdgeNudge("end", -0.2));
  $("btn-seg-end-plus").addEventListener("click", () => applyEdgeNudge("end", 0.2));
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
      showToast(`Giữ ${res.keepSegments.length} đoạn sạch, bỏ ${res.badSegments.length} đoạn thừa.`);
    } catch (err) {
      showToast((err as Error).message || "Không thể quét video lúc này.", true);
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
      const res = await estimateAutoSyncHardware(state.track, state.gameAudio, state.keepSegments[0]?.start || 0, (m) =>
        setProgress(50, m)
      );
      if (res.reliable) {
        $<HTMLInputElement>("game-offset-ms").value = String(res.recommendedOffsetMs);
        $("game-offset-ms-val").textContent = `${res.recommendedOffsetMs}ms`;
      }
      showToast(res.message, !res.reliable);
    } catch (err) {
      showToast((err as Error).message || "Không thể tự khớp tiếng súng.", true);
    } finally {
      btn.disabled = false;
    }
  });
  $("btn-sync-5s").addEventListener("click", () => {
    if (!state.track) return;
    if (state.syncStopFn) {
      state.syncStopFn();
      state.syncStopFn = null;
      return;
    }
    state.syncStopFn = playSyncTest5s(
      video,
      state.gameAudio,
      state.keepSegments[0]?.start || 0,
      Number($<HTMLInputElement>("game-offset-ms").value || 0),
      Number($<HTMLInputElement>("vol-game").value) / 100
    );
    setTimeout(() => {
      state.syncStopFn = null;
    }, 5200);
  });

  // Export lock + result handler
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
    $("btn-dual-save-album").classList.remove("hidden");
    $("dual-export-status-bar").classList.remove("hidden");
    $("dual-export-status-msg").textContent = `Đã lưu xong (${result.width}×${result.height}, ${(result.blob.size / 1048576).toFixed(1)} MB)`;
    playExportDoneChime();
    showToast("Đã tạo video xong! Bạn có thể tải về máy ngay.");
  };

  const runWithExportLock = async (
    task: (signal: AbortSignal) => Promise<{ res: Awaited<ReturnType<typeof exportHardwareMp4>>; filename: string }>
  ) => {
    const btnHl = $<HTMLButtonElement>("btn-export");
    const btnDual = $<HTMLButtonElement>("btn-dual-export");
    const btnCancel = $<HTMLButtonElement>("btn-cancel");
    const btnCancelHl = document.getElementById("btn-cancel-hl");
    const ac = new AbortController();
    state.exportAbort = ac;
    setProgress(0, "Đang chuẩn bị video...");
    btnHl.disabled = true;
    btnDual.disabled = true;
    btnCancel.classList.remove("hidden");
    btnCancelHl?.classList.remove("hidden");
    const wake = await acquireWakeLock();
    try {
      const { res, filename } = await task(ac.signal);
      handleExportResult(res, filename);
    } catch (err) {
      const msg = ac.signal.aborted ? "Đã hủy quá trình xử lý" : (err as Error).message;
      setProgress(0, msg);
      showToast(msg, !ac.signal.aborted);
    } finally {
      releaseWakeLock(wake);
      btnHl.disabled = false;
      btnDual.disabled = false;
      btnCancel.classList.add("hidden");
      btnCancelHl?.classList.add("hidden");
      state.exportAbort = null;
    }
  };

  const triggerDualExport = () => {
    const effTop = state.topBitmap ?? state.bottomBitmap;
    const effBot = state.bottomBitmap ?? state.topBitmap;
    if (!effTop || !effBot) {
      showToast("Hãy chọn ít nhất 1 ảnh trước khi lưu video!", true);
      return;
    }
    stopDualPreview();
    void runWithExportLock(async (signal) => {
      const readyMusicAudio = await ensureMusicBufferReadyForExport();
      const project = timelineStore.getProject();
      const expectMusicAudio = Boolean(
        state.musicSourceFile || state.musicRawFile || state.musicObjectUrl || readyMusicAudio
      );
      const res = await exportDualPhotoVideo({
        topImage: effTop,
        bottomImage: effBot,
        topTransform: { ...(state.topBitmap ? state.topTransform : state.bottomTransform) },
        bottomTransform: { ...(state.bottomBitmap ? state.bottomTransform : state.topTransform) },
        musicAudio: readyMusicAudio,
        expectMusicAudio,
        musicStartSec: project.audioTrack.musicStartOffset,
        musicStartMode: state.dualMusicLockMode,
        respectExactMusicStart: true,
        musicVolume: Number.isFinite(project.audioTrack.volume)
          ? project.audioTrack.volume
          : getSafeVolumeScale("dual-vol-music", 1.0, 1.5),
        loopShortMusic: project.audioTrack.loopShortMusic,
        forceFallbackAudio,
        durationSec: project.durationSec,
        beatTimes: state.dualBeatTimes,
        photo1KeyTimes: project.audioTrack.motionGridTimes,
        photo2BeatTimes: state.dualPhoto2BeatTimes,
        motionGridTimes: project.audioTrack.motionGridTimes,
        kickTimes: project.audioTrack.kickTimes,
        bpm: project.audioTrack.bpm,
        dropTime: project.audioTrack.dropTime,
        pulseStrength: project.pulseStrength,
        flashIntensity: project.flashIntensity,
        photo2KeepOriginalColor: project.photo2KeepOriginalColor,
        photo2SmoothTilt: project.photo2SmoothTilt,
        vignetteEnabled: project.vignetteEnabled,
        transitionStyle: project.transitionStyle,
        photo1MotionStrength: project.photo1Motion,
        quality: $<HTMLSelectElement>("dual-quality").value as DualPhotoQuality,
        colorFilter: project.mediaClips[0]?.colorFilter ?? "ig_plum_rose_matte",
        colorIntensity: project.mediaClips[0]?.colorIntensity ?? 0.78,
        customLutContent: state.customLutContent,
        extraImages: state.extraBitmaps,
        photoCount: Math.max(1, getDualPhotoCount() || 2),
        recipe: project.recipe,
        captions: state.dualCaptions,
        fxToggles: getCurrentFxToggles(),
        studioProject: project,
        signal,
        onProgress: (p) => setProgress(p.percent, p.message, p.speedX),
      });
      return { res, filename: "BeatCut_Studio.mp4" };
    });
  };

  $("btn-dual-export").addEventListener("click", triggerDualExport);
  $("btn-export").addEventListener("click", () => {
    if (!state.track || !state.keepSegments.length) {
      showToast("Hãy chọn Video Game trước!", true);
      return;
    }
    void runWithExportLock(async (signal) => {
      const readyMusicAudio = await ensureMusicBufferReadyForExport();
      const expectMusicAudio = Boolean(
        state.musicSourceFile || state.musicRawFile || state.musicObjectUrl || readyMusicAudio
      );
      const res = await exportHardwareMp4({
        track: state.track!,
        keepSegments: state.keepSegments,
        cutTimestamps: computeCutTimestamps(state.keepSegments),
        impactMode: $<HTMLSelectElement>("impact-mode").value as ImpactMode,
        panX: Number($<HTMLInputElement>("pan-x").value || 0) / 100,
        gameAudio: state.gameAudio,
        musicAudio: readyMusicAudio,
        expectMusicAudio,
        musicStartSec: state.musicStartSec,
        musicStartMode: state.hlMusicLockMode,
        respectExactMusicStart: state.hlMusicLockMode === "manual",
        gameVolume: getSafeVolumeScale("vol-game", 0.35, 1.5),
        musicVolume: getSafeVolumeScale("vol-music", 1.0, 1.5),
        gameAudioOffsetMs: Number($<HTMLInputElement>("game-offset-ms").value || 0),
        loopShortMusic: $<HTMLInputElement>("loop-short-music").checked,
        forceFallbackAudio,
        aspectMode: $<HTMLSelectElement>("aspect-mode").value as AspectMode,
        quality: $<HTMLSelectElement>("quality-preset").value as QualityPreset,
        colorFilter: colorFilter.value as ColorFilterId,
        colorIntensity: Number($<HTMLInputElement>("color-intensity").value) / 100,
        customLutContent: state.customLutContent,
        signal,
        onProgress: (p) => setProgress(p.percent, p.message, p.speedX),
      });
      return { res, filename: "BeatCut_Highlight.mp4" };
    });
  });

  $("btn-cancel").addEventListener("click", () => state.exportAbort?.abort());
  document.getElementById("btn-cancel-hl")?.addEventListener("click", () => state.exportAbort?.abort());
  const triggerDownload = () => {
    if (!state.exportedBlob || !state.exportedUrl) return;
    const a = document.createElement("a");
    a.href = state.exportedUrl;
    a.download = state.exportedFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  $("btn-save-album").addEventListener("click", triggerDownload);
  $("btn-dual-save-album").addEventListener("click", triggerDownload);

  $("tab-live").addEventListener("click", () => switchTab("live"));
  $("tab-exported").addEventListener("click", () => switchTab("exported"));

  // Timeline Editor UI + keyboard shortcuts (Space, Ctrl+B, Del, Ctrl+Z, Ctrl+Y)
  editorUi = new StudioEditorUI(timelineStore, {
    onSeek: (t) => {
      stopDualPreview();
      renderDualPreviewFrame(t);
    },
    onTogglePlay: startDualPreview,
    onRescanBeats: () => recomputeDualDurationAndBeats(),
    onOpenSaveTemplate: openSaveTemplateModal,
    onOpenAiLyrics: () => capModal.classList.remove("hidden"),
    onAddMorePhotos: () => $("photo-extra-input").click(),
    onExportNow: triggerDualExport,
  });

  timelineStore.subscribe(() => {
    if (state.activeScreen === "editor") {
      renderDualPreviewFrame(timelineStore.getPlayheadSec());
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      advDrawer.classList.add("hidden");
      capModal.classList.add("hidden");
      tplModal.classList.add("hidden");
      return;
    }
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if (state.activeScreen === "highlight") return;

    if (e.code === "Space") {
      e.preventDefault();
      startDualPreview();
    } else if (state.activeScreen === "editor") {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) timelineStore.redo();
        else timelineStore.undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        timelineStore.redo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        timelineStore.splitClipAt(timelineStore.getPlayheadSec());
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        timelineStore.deleteSelected();
      }
    }
  });
}

setupEnvironmentAndPWA();
initGpuProcessors();
wireEvents();
regenerateTemplatesForCurrentMusic();
drawCutMap();
void refreshVaultUI();
void syncUserTemplatesFromPc().then((merged) => {
  state.userTemplates = merged;
  regenerateTemplatesForCurrentMusic();
});
