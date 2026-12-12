import "./ui/styles.css";
import { parseCubeLut } from "./gpu/cubeParser";
import { COLOR_PRESETS, WebGL2ColorProcessor } from "./gpu/colorShader";
import { demuxMp4File } from "./engine/demuxer";
import { scanBannersHardware } from "./engine/bannerDetector";
import {
  audioBufferToMono,
  decodeAudioFromFile,
  estimateAutoSyncHardware,
  playSyncTest5s,
  scanMusicPCM,
} from "./engine/audioEngine";
import { exportHardwareMp4 } from "./engine/exporter";
import type {
  AspectMode,
  ColorFilterId,
  DemuxedVideoTrack,
  MusicScanResult,
  QualityPreset,
  TimeInterval,
} from "./engine/types";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

interface AppState {
  track: DemuxedVideoTrack | null;
  sourceUrl: string | null;
  exportedBlob: Blob | null;
  exportedUrl: string | null;
  keepSegments: TimeInterval[];
  badSegments: TimeInterval[];
  gameAudio: AudioBuffer | null;
  musicAudio: AudioBuffer | null;
  musicScan: MusicScanResult | null;
  musicStartSec: number;
  customLutContent: string | null;
  gpu: WebGL2ColorProcessor | null;
  exportAbort: AbortController | null;
  syncStopFn: (() => void) | null;
  musicAudioEl: HTMLAudioElement | null;
  deferredPrompt: Event & { prompt?: () => Promise<void> } | null;
}

const state: AppState = {
  track: null,
  sourceUrl: null,
  exportedBlob: null,
  exportedUrl: null,
  keepSegments: [],
  badSegments: [],
  gameAudio: null,
  musicAudio: null,
  musicScan: null,
  musicStartSec: 0,
  customLutContent: null,
  gpu: null,
  exportAbort: null,
  syncStopFn: null,
  musicAudioEl: null,
  deferredPrompt: null,
};

function showToast(msg: string, isError = false): void {
  const box = $("toast-box");
  const el = document.createElement("div");
  el.className = `toast${isError ? " error" : ""}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function setProgress(pct: number, msg: string, speedX = 0): void {
  $("progress-fill").style.width = `${Math.max(0, Math.min(100, pct))}%`;
  $("progress-msg").textContent = msg;
  $("progress-stat").textContent =
    speedX > 0.1 ? `${Math.round(pct)}% · ${speedX.toFixed(1)}x` : `${Math.round(pct)}%`;
}

function formatTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${String(m).padStart(2, "0")}:${r < 10 ? "0" : ""}${r.toFixed(2)}`;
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
    navigator.serviceWorker.register("/sw.js").catch(() => {});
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

const forceFallbackAudio =
  new URLSearchParams(window.location.search).get("forceFallbackAudio") === "1";

function initGpuPreview(): void {
  const canvas = $<HTMLCanvasElement>("preview-canvas");
  try {
    state.gpu = new WebGL2ColorProcessor(canvas);
    state.gpu.resize(640, 360);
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
  if (aspect === "9_16_tiktok") return { w: 450, h: 800 };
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
  state.gpu.render(video, state.track.width, state.track.height, {
    preset: $<HTMLSelectElement>("color-filter").value as ColorFilterId,
    intensity: Number($<HTMLInputElement>("color-intensity").value) / 100,
    aspectMode: $<HTMLSelectElement>("aspect-mode").value as AspectMode,
    flipSourceY: true,
  });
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

  for (const s of state.keepSegments) {
    const x0 = (s.start / dur) * w;
    const x1 = (s.end / dur) * w;
    ctx.fillStyle = "rgba(0, 229, 160, 0.35)";
    ctx.strokeStyle = "#00e5a0";
    ctx.fillRect(x0, 6, Math.max(2, x1 - x0), h - 12);
    ctx.strokeRect(x0, 6, Math.max(2, x1 - x0), h - 12);
  }
  for (const b of state.badSegments) {
    const x0 = (b.start / dur) * w;
    const x1 = (b.end / dur) * w;
    ctx.fillStyle = "rgba(255, 59, 92, 0.60)";
    ctx.strokeStyle = "#ff3b5c";
    ctx.fillRect(x0, 6, Math.max(3, x1 - x0), h - 12);
    ctx.strokeRect(x0, 6, Math.max(3, x1 - x0), h - 12);
  }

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

function switchTab(tab: "live" | "exported"): void {
  const isLive = tab === "live";
  $("tab-live").classList.toggle("active", isLive);
  $("tab-exported").classList.toggle("active", !isLive);
  $("preview-canvas").classList.toggle("hidden", !isLive);
  $("play-bar").classList.toggle("hidden", !isLive);
  $("exported-video").classList.toggle("hidden", isLive);
}

async function handleVideoFile(file: File): Promise<void> {
  setProgress(5, `Đang nạp ${file.name}...`);
  try {
    const track = await demuxMp4File(file, (pct, msg) => setProgress(pct, msg));
    state.track = track;
    state.keepSegments = [{ start: 0, end: Math.max(0.25, track.durationSec - 0.001), label: "clean" }];
    state.badSegments = [];
    state.exportedBlob = null;
    $("btn-save-album").classList.add("hidden");
    $("tab-exported").setAttribute("disabled", "true");

    if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
    state.sourceUrl = URL.createObjectURL(file);

    const video = $<HTMLVideoElement>("source-video");
    video.src = state.sourceUrl;
    await new Promise<void>((resolve) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => resolve();
    });

    $("empty-hint").classList.add("hidden");
    $("video-dropzone").classList.add("loaded");
    $("video-label").textContent = file.name;
    $("video-meta").textContent = `${track.width}x${track.height} @ ${track.fps.toFixed(1)}fps · ${track.durationSec.toFixed(1)}s`;

    $<HTMLInputElement>("seek-bar").max = String(track.durationSec);
    switchTab("live");
    renderCurrentVideoFrame();
    drawCutMap();

    setProgress(15, "Đang giải mã track âm thanh game...");
    if (track.hasAudio) {
      try {
        state.gameAudio = await decodeAudioFromFile(file);
      } catch (audErr) {
        state.gameAudio = null;
        showToast(
          `Không giải mã được tiếng game: ${(audErr as Error).message}. Kiểm tra định dạng AAC/MP4.`,
          true
        );
      }
    } else {
      state.gameAudio = null;
    }
    if (track.hasAudio && !state.gameAudio) {
      showToast("Track tiếng game trống hoặc không hỗ trợ giải mã trên trình duyệt.", true);
    }
    setProgress(100, `Đã sẵn sàng ${file.name}`);
  } catch (err) {
    setProgress(0, "Lỗi đọc video");
    showToast((err as Error).message, true);
  }
}

async function handleAudioFile(file: File): Promise<void> {
  setProgress(10, `Đang giải mã nhạc ${file.name}...`);
  try {
    const buf = await decodeAudioFromFile(file);
    if (!buf) throw new Error("Không tìm thấy track âm thanh hợp lệ.");
    state.musicAudio = buf;
    const mono = audioBufferToMono(buf);
    const targetDur = state.track?.durationSec || 0;
    state.musicScan = scanMusicPCM(mono, buf.sampleRate, targetDur);
    state.musicStartSec = state.musicScan.hypeDropStartSec;

    $("audio-dropzone").classList.add("loaded");
    $("audio-label").textContent = file.name;
    $("audio-meta").textContent = `Đã bắt đoạn sung tại ${state.musicStartSec.toFixed(1)}s`;
    $("music-box").classList.remove("hidden");
    drawMusicWaveform();
    setProgress(100, "Đã quét nhạc Smart Music Scanner xong!");
  } catch (err) {
    showToast((err as Error).message, true);
  }
}

function wireEvents(): void {
  // Populate WebGL2 filter presets (#1 = IG Hồng Mận Mờ)
  const filterSel = $<HTMLSelectElement>("color-filter");
  filterSel.innerHTML = COLOR_PRESETS.map(
    (p, i) => `<option value="${p.id}"${i === 0 ? " selected" : ""}>${p.label}</option>`
  ).join("");

  filterSel.addEventListener("change", () => {
    const meta = COLOR_PRESETS.find((p) => p.id === filterSel.value);
    if (meta) {
      $<HTMLInputElement>("color-intensity").value = String(meta.defaultIntensity);
      $("color-intensity-val").textContent = `${meta.defaultIntensity}%`;
    }
    $("custom-lut-row").classList.toggle("hidden", filterSel.value !== "custom_cube");
    renderCurrentVideoFrame();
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
      $("lut-filename").textContent = `${parsed.title} (${parsed.size}³)`;
      filterSel.value = "custom_cube";
      renderCurrentVideoFrame();
      showToast(`Đã nạp 3D LUT ${file.name} lên GPU!`);
    } catch (err) {
      showToast((err as Error).message, true);
    }
  });

  $("color-intensity").addEventListener("input", () => {
    $("color-intensity-val").textContent = `${$<HTMLInputElement>("color-intensity").value}%`;
    renderCurrentVideoFrame();
  });
  $("aspect-mode").addEventListener("change", renderCurrentVideoFrame);

  [
    ["vol-game", "vol-game-val", "%"],
    ["vol-music", "vol-music-val", "%"],
    ["game-offset-ms", "game-offset-ms-val", "ms"],
  ].forEach(([sid, vid, unit]) => {
    $(sid).addEventListener("input", () => {
      $(vid).textContent = `${$<HTMLInputElement>(sid).value}${unit}`;
    });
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
  $("audio-input").addEventListener("change", (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) void handleAudioFile(f);
  });

  // Live WebGL2 playback loop
  const video = $<HTMLVideoElement>("source-video");
  const loop = () => {
    if (!video.paused && !video.ended) {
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

  $("cutmap-canvas").addEventListener("click", (e) => {
    if (!state.track) return;
    const rect = $("cutmap-canvas").getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    video.currentTime = ratio * state.track.durationSec;
    switchTab("live");
  });

  $("music-canvas").addEventListener("click", (e) => {
    if (!state.musicScan) return;
    const rect = $("music-canvas").getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    state.musicStartSec = Number((ratio * state.musicScan.durationSec).toFixed(2));
    drawMusicWaveform();
  });

  $("btn-preview-music").addEventListener("click", () => {
    const audioInput = $<HTMLInputElement>("audio-input").files?.[0];
    if (!audioInput) return;
    if (state.musicAudioEl && !state.musicAudioEl.paused) {
      state.musicAudioEl.pause();
      $("btn-preview-music").textContent = "Nghe thử 5s";
      return;
    }
    const url = URL.createObjectURL(audioInput);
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

  // Scan banners on GPU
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
      drawCutMap();
      showToast(`Xong! Giữ ${res.keepSegments.length} đoạn sạch, loại ${res.badSegments.length} banner.`);
    } catch (err) {
      showToast((err as Error).message, true);
    } finally {
      btn.disabled = false;
    }
  });

  // Auto-Sync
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

  // Instant 5s Web Audio sync test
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

  // Export Hardware MP4
  $("btn-export").addEventListener("click", async () => {
    if (!state.track) {
      showToast("Hãy chọn Video Game trước!", true);
      return;
    }
    const btnExport = $<HTMLButtonElement>("btn-export");
    const btnCancel = $<HTMLButtonElement>("btn-cancel");
    btnExport.disabled = true;
    btnCancel.classList.remove("hidden");
    const ac = new AbortController();
    state.exportAbort = ac;
    const diagEl = $("audio-diag");
    diagEl.classList.add("hidden");
    diagEl.classList.remove("error");

    try {
      const result = await exportHardwareMp4({
        track: state.track,
        keepSegments: state.keepSegments,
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
        signal: ac.signal,
        onProgress: (p) => setProgress(p.percent, p.message, p.speedX),
      });

      state.exportedBlob = result.blob;
      if (state.exportedUrl) URL.revokeObjectURL(state.exportedUrl);
      state.exportedUrl = URL.createObjectURL(result.blob);

      const expVideo = $<HTMLVideoElement>("exported-video");
      expVideo.src = state.exportedUrl;
      $("tab-exported").removeAttribute("disabled");
      switchTab("exported");
      $("btn-save-album").classList.remove("hidden");

      const pktCount = (result.audioPacketCount ?? 0).toLocaleString("vi-VN");
      diagEl.textContent =
        result.audioCodec === "aac"
          ? `Audio: ${result.audioEngineLabel || "AAC"} · ${pktCount} gói`
          : `Audio: Không có track tiếng`;
      diagEl.classList.remove("hidden");

      if (result.warning) showToast(result.warning);
      showToast(`Xuất xong ${result.width}x${result.height} @ ${result.fps}fps (${(result.blob.size / 1048576).toFixed(1)}MB)!`);
    } catch (err) {
      const msg = (err as Error).message;
      diagEl.textContent = `Lỗi Audio/Export: ${msg}`;
      diagEl.classList.add("error");
      diagEl.classList.remove("hidden");
      setProgress(0, msg);
      showToast(msg, true);
    } finally {
      btnExport.disabled = false;
      btnCancel.classList.add("hidden");
      state.exportAbort = null;
    }
  });

  $("btn-cancel").addEventListener("click", () => {
    state.exportAbort?.abort();
  });

  $("btn-save-album").addEventListener("click", async () => {
    if (!state.exportedBlob || !state.exportedUrl) return;
    const file = new File([state.exportedBlob], "BeatCut_HW.mp4", { type: "video/mp4" });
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
    a.download = "BeatCut_HW.mp4";
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  $("tab-live").addEventListener("click", () => switchTab("live"));
  $("tab-exported").addEventListener("click", () => switchTab("exported"));
}

setupEnvironmentAndPWA();
initGpuPreview();
wireEvents();
drawCutMap();
