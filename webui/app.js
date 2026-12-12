/* BeatCut Studio Main UI Controller (Mobile PWA + Multi-Session + Tunnel QR + Ăn Ngay 1.0x) */
(() => {
  const SESSION_KEY = "beatcut_session_id";
  function getOrCreateSessionId() {
    let sid = localStorage.getItem(SESSION_KEY);
    if (!sid || !/^[a-zA-Z0-9_-]{8,40}$/.test(sid)) {
      const rnd = (crypto && crypto.randomUUID)
        ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
        : Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
      sid = `bc_${rnd}`;
      localStorage.setItem(SESSION_KEY, sid);
    }
    document.cookie = `beatcut_sid=${sid}; path=/; SameSite=Lax`;
    return sid;
  }

  const appState = {
    sessionId: getOrCreateSessionId(),
    videoId: null,
    videoUrl: null,
    videoFps: 60,
    videoDuration: 10,
    audioId: null,
    audioUrl: null,
    musicScan: null,
    musicStartSec: 0,
    musicPreviewTimer: null,
    previewId: null,
    previewUrl: null,
    downloadUrl: null,
    timeline: null,
    activeTab: "source",
    ws: null,
    deferredPrompt: null,
    framePreviewUrl: null,
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg, isError = false) {
    const box = $("toast-container");
    const el = document.createElement("div");
    el.className = `toast${isError ? " error" : ""}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 5000);
  }

  function formatTC(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const rem = s - m * 60;
    return `${String(m).padStart(2, "0")}:${rem.toFixed(3).padStart(6, "0")}`;
  }

  function renderLogs(logs) {
    const box = $("log-box");
    box.innerHTML = "";
    for (const item of logs || []) {
      const row = document.createElement("div");
      row.className = "log-line";
      const ts = document.createElement("span");
      ts.className = "log-time";
      ts.textContent = `[${item.time}]`;
      row.appendChild(ts);
      row.appendChild(document.createTextNode(item.message));
      box.appendChild(row);
    }
    box.scrollTop = box.scrollHeight;
  }

  function connectWebSocket() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws/status?sid=${encodeURIComponent(appState.sessionId)}`);
    appState.ws = ws;

    ws.onopen = () => $("ws-dot").classList.remove("offline");
    ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (data.type === "telemetry") {
          $("ram-text").textContent = `RAM: ${data.ram_mb} MB`;
          if ($("watch-toggle")) $("watch-toggle").checked = Boolean(data.watch_folder_enabled);
          if (data.progress) {
            $("progress-msg").textContent = data.progress.message || "Sẵn sàng";
            $("progress-pct").textContent = `${Math.round(data.progress.pct || 0)}%`;
            $("progress-fill").style.width = `${Math.min(100, Math.max(0, data.progress.pct || 0))}%`;
          }
          if (Array.isArray(data.logs)) {
            renderLogs(data.logs);
          }
        }
      } catch (_) {}
    };
    ws.onclose = () => {
      $("ws-dot").classList.add("offline");
      setTimeout(connectWebSocket, 1500);
    };
  }

  let pingIntervalStarted = false;
  function startHeartbeatPing() {
    if (pingIntervalStarted) return;
    pingIntervalStarted = true;
    setInterval(() => {
      if (appState.ws && appState.ws.readyState === WebSocket.OPEN) {
        appState.ws.send(JSON.stringify({ type: "ping" }));
      }
    }, 1500);
  }

  async function apiJson(url, opts = {}) {
    const headers = Object.assign({ "X-Session-ID": appState.sessionId }, opts.headers || {});
    const res = await fetch(url, Object.assign({}, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      $("pin-modal").classList.remove("hidden");
    }
    if (!res.ok) {
      throw new Error(data.detail || `Lỗi HTTP ${res.status}`);
    }
    return data;
  }

  function applyLiveColorPreview() {
    const video = $("preview-video");
    const overlay = $("color-preview-overlay");
    if (!video || !overlay) return;

    const preset = $("color-filter").value;
    const a = Math.max(0, Math.min(1, Number($("color-intensity").value) / 100));

    if (preset === "none" || a <= 0.01) {
      video.style.filter = "none";
      overlay.style.opacity = "0";
      overlay.style.background = "none";
      return;
    }

    if (preset === "ig_plum_rose_matte") {
      const bright = 1 - 0.04 * a;
      const contrast = 1 - 0.08 * a;
      const sat = 1 - 0.22 * a;
      video.style.filter = `brightness(${bright.toFixed(3)}) contrast(${contrast.toFixed(3)}) saturate(${sat.toFixed(3)}) sepia(${(0.14 * a).toFixed(3)}) hue-rotate(${(-12 * a).toFixed(1)}deg)`;
      overlay.style.background = `radial-gradient(circle, rgba(212, 130, 168, ${(0.18 * a).toFixed(3)}) 32%, rgba(34, 18, 31, ${(0.45 * a).toFixed(3)}) 100%)`;
      overlay.style.opacity = "1";
    } else if (preset === "ig_dark_pink") {
      const bright = 1 - 0.09 * a;
      const contrast = 1 + 0.14 * a;
      const sat = 1 - 0.10 * a;
      video.style.filter = `brightness(${bright.toFixed(3)}) contrast(${contrast.toFixed(3)}) saturate(${sat.toFixed(3)}) hue-rotate(${(-6 * a).toFixed(1)}deg)`;
      overlay.style.background = `radial-gradient(circle, rgba(215, 70, 150, ${(0.12 * a).toFixed(3)}) 35%, rgba(18, 6, 20, ${(0.55 * a).toFixed(3)}) 100%)`;
      overlay.style.opacity = "1";
    } else if (preset === "ig_moody_rose") {
      const bright = 1 - 0.14 * a;
      const contrast = 1 + 0.22 * a;
      const sat = 1 - 0.06 * a;
      video.style.filter = `brightness(${bright.toFixed(3)}) contrast(${contrast.toFixed(3)}) saturate(${sat.toFixed(3)}) hue-rotate(${(-9 * a).toFixed(1)}deg)`;
      overlay.style.background = `radial-gradient(circle, rgba(225, 55, 165, ${(0.18 * a).toFixed(3)}) 30%, rgba(12, 4, 18, ${(0.68 * a).toFixed(3)}) 100%)`;
      overlay.style.opacity = "1";
    } else {
      const bright = 1 - 0.13 * a;
      const contrast = 1 + 0.18 * a;
      const sat = 1 - 0.18 * a;
      video.style.filter = `brightness(${bright.toFixed(3)}) contrast(${contrast.toFixed(3)}) saturate(${sat.toFixed(3)})`;
      overlay.style.background = `radial-gradient(circle, rgba(10, 14, 22, 0) 45%, rgba(4, 6, 10, ${(0.58 * a).toFixed(3)}) 100%)`;
      overlay.style.opacity = "1";
    }
  }

  function updateMusicStartFromMode() {
    const scan = appState.musicScan;
    if (!scan) return;
    const mode = $("music-start-mode").value;
    if (mode === "hype_drop") {
      appState.musicStartSec = Number(scan.hype_drop_start_sec || 0);
    } else if (mode === "skip_silence") {
      appState.musicStartSec = Number(scan.vocal_or_beat_in_sec || scan.silence_end_sec || 0);
    }
    $("music-start-label").textContent = `Vào nhạc: ${appState.musicStartSec.toFixed(1)}s / ${Number(scan.duration_sec || 0).toFixed(1)}s`;
  }

  function drawMusicScanner() {
    const canvas = $("music-scan-canvas");
    const scan = appState.musicScan;
    if (!canvas || !scan) return;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    const dur = Math.max(0.1, Number(scan.duration_sec) || 1);

    ctx.fillStyle = "#0a0c10";
    ctx.fillRect(0, 0, w, h);

    const hz0 = (Number(scan.hype_zone_start_sec || 0) / dur) * w;
    const hz1 = (Number(scan.hype_zone_end_sec || 0) / dur) * w;
    if (hz1 > hz0) {
      ctx.fillStyle = "rgba(255, 145, 0, 0.24)";
      ctx.fillRect(hz0, 0, Math.max(4, hz1 - hz0), h);
    }

    const peaks = scan.waveform_peaks || [];
    if (peaks.length > 0) {
      const step = Math.max(1, Math.floor(peaks.length / w));
      ctx.fillStyle = "rgba(79, 140, 255, 0.72)";
      const mid = h / 2;
      for (let i = 0; i < peaks.length; i += step) {
        const x = (i / peaks.length) * w;
        const bh = Math.max(2, peaks[i] * (h * 0.85));
        ctx.fillRect(x, mid - bh / 2, Math.max(1, (step / peaks.length) * w), bh);
      }
    }

    const sx = (Number(scan.silence_end_sec || 0) / dur) * w;
    ctx.strokeStyle = "#00e5a0";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, h);
    ctx.stroke();

    const mx = (Math.max(0, Math.min(dur, appState.musicStartSec)) / dur) * w;
    ctx.strokeStyle = "#ff9100";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(mx, 0);
    ctx.lineTo(mx, h);
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(mx - 3, 0, 6, 8);

    $("music-start-label").textContent = `Vào nhạc: ${appState.musicStartSec.toFixed(1)}s / ${dur.toFixed(1)}s`;
  }

  function uploadFileWithProgress(file, kind) {
    return new Promise((resolve, reject) => {
      const fd = new FormData();
      fd.append("kind", kind);
      fd.append("file", file);

      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload", true);
      xhr.setRequestHeader("X-Session-ID", appState.sessionId);

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          const pct = Math.round((evt.loaded / evt.total) * 100);
          $("progress-msg").textContent = `Đang tải lên ${file.name} (${pct}%)...`;
          $("progress-pct").textContent = `${pct}%`;
          $("progress-fill").style.width = `${pct}%`;
        }
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || "{}");
        } catch (_) {}
        if (xhr.status === 401) {
          $("pin-modal").classList.remove("hidden");
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
        } else {
          reject(new Error(data.detail || `Lỗi upload HTTP ${xhr.status}`));
        }
      };

      xhr.onerror = () => reject(new Error("Mất kết nối mạng khi tải file lên."));
      xhr.send(fd);
    });
  }

  async function uploadFile(file, kind) {
    const data = await uploadFileWithProgress(file, kind);
    $("progress-msg").textContent = "Tải lên hoàn tất!";
    $("progress-pct").textContent = "100%";
    $("progress-fill").style.width = "100%";

    if (kind === "video") {
      appState.videoId = data.media_id;
      appState.videoUrl = data.media_url;
      const rawFps = Number(data.info.fps);
      appState.videoFps = rawFps > 0 && rawFps <= 240 ? rawFps : 60;
      appState.videoDuration = Number(data.info.duration_sec) || 10;
      $("video-dropzone").classList.add("loaded");
      $("video-label").textContent = data.filename;
      const proxyTag = data.proxy_generated ? " • Proxy H.264" : "";
      $("video-meta").textContent = `${data.info.width}x${data.info.height} @ ${appState.videoFps.toFixed(1)}fps (${appState.videoDuration.toFixed(1)}s${proxyTag})`;
      window.BeatCutTimeline.setCutMap({ durationSec: appState.videoDuration, keep: [], bad: [] });
      switchStageTab("source", { forceReload: true, autoPlay: false });
    } else {
      appState.audioId = data.media_id;
      appState.audioUrl = data.media_url;
      appState.musicScan = data.music_scan || null;
      if (appState.musicScan) {
        updateMusicStartFromMode();
        $("music-scan-box").classList.remove("hidden");
        drawMusicScanner();
      }
      $("audio-dropzone").classList.add("loaded");
      $("audio-label").textContent = data.filename;
      $("audio-meta").textContent = data.extracted_from_video
        ? `Đã tách WAV từ video • ${Number(data.info.duration_sec).toFixed(1)}s`
        : `Thời lượng: ${Number(data.info.duration_sec).toFixed(1)}s`;
    }
    showToast(
      data.extracted_from_video
        ? `Đã tách nhạc từ video: ${data.filename}`
        : `Đã nạp ${kind === "video" ? "video" : "nhạc"}: ${data.filename}`
    );
  }

  function setupDropzone(zoneId, inputId, kind) {
    const zone = $(zoneId);
    const input = $(inputId);
    zone.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      if (input.files && input.files[0]) {
        uploadFile(input.files[0], kind).catch((e) => showToast(e.message, true));
      }
    });
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("dragover");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("dragover");
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        uploadFile(e.dataTransfer.files[0], kind).catch((err) => showToast(err.message, true));
      }
    });
  }

  function switchStageTab(tab, opts = {}) {
    const { forceReload = false, autoPlay = false } = opts;
    appState.activeTab = tab;
    $("tab-source").classList.toggle("active", tab === "source");
    $("tab-preview").classList.toggle("active", tab === "preview");
    const video = $("preview-video");
    const targetUrl = tab === "preview" ? appState.previewUrl : appState.videoUrl;
    if (targetUrl) {
      $("empty-stage").classList.add("hidden");
      if (forceReload || video.getAttribute("src") !== targetUrl) {
        video.src = targetUrl;
        video.load();
      }
      if (autoPlay) {
        video.play().catch(() => {});
      }
    }
    applyLiveColorPreview();
  }

  function revealSaveButtons() {
    $("btn-save-video").classList.remove("hidden");
    $("btn-mobile-save").classList.remove("hidden");
  }

  async function saveVideoToDevice() {
    const url = appState.downloadUrl || appState.previewUrl;
    if (!url) {
      showToast("Chưa có video Preview MP4 để lưu!", true);
      return;
    }
    const cleanName = `${($("project-name").value || "BeatCut_Highlight").replace(/[^\w\-]+/g, "_")}.mp4`;
    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

    if (isMobile && navigator.share && navigator.canShare) {
      try {
        showToast("Đang chuẩn bị chia sẻ vào Thư viện ảnh...");
        const resp = await fetch(url, { headers: { "X-Session-ID": appState.sessionId } });
        const blob = await resp.blob();
        const file = new File([blob], cleanName, { type: "video/mp4" });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: "BeatCut Studio" });
          return;
        }
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
    }

    const a = document.createElement("a");
    a.href = url;
    a.download = cleanName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast("Đang tải video MP4 về máy...");
  }

  async function analyzeInstantCut() {
    if (!appState.videoId) {
      showToast("Vui lòng nạp Video Game trước!", true);
      return;
    }
    const btn = $("btn-analyze-all");
    btn.disabled = true;
    try {
      const res = await apiJson("/api/instant/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          video_id: appState.videoId,
          audio_id: appState.audioId,
          project_name: $("project-name").value || "BeatCut_AnNgay",
          game_volume: Number($("vol-game").value) / 100,
          music_volume: Number($("vol-music").value) / 100,
          aspect_mode: $("aspect-mode").value || "original",
          color_filter: $("color-filter").value || "none",
          color_intensity: Number($("color-intensity").value) / 100,
          game_audio_offset_ms: Number($("game-offset-ms").value || 0),
          music_start_mode: $("music-start-mode").value || "hype_drop",
          music_start_sec: appState.musicStartSec,
        }),
      });
      appState.timeline = res.timeline;
      if (res.music_scan) {
        appState.musicScan = res.music_scan;
        updateMusicStartFromMode();
        drawMusicScanner();
      }
      $("cnt-keep").textContent = String((res.keep_segments || []).length);
      $("cnt-bad").textContent = String((res.bad_segments || []).length);
      $("badge-keep-dur").textContent = `Tổng sạch: ${Number(res.timeline.total_duration_sec).toFixed(1)}s`;
      window.BeatCutTimeline.setCutMap({
        durationSec: appState.videoDuration,
        keep: res.keep_segments || [],
        bad: res.bad_segments || [],
      });
      showToast(
        `Xong Ăn Ngay 1.0x! Giữ ${res.timeline.segments.length} đoạn sạch (${Number(res.timeline.total_duration_sec).toFixed(1)}s).`
      );
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function exportPreview() {
    if (!appState.timeline || !appState.timeline.segments.length) {
      showToast("Chưa quét cắt banner, hãy bấm '3. Xử lý Video' trước!", true);
      return;
    }
    const btn = $("btn-export-preview");
    const mBtn = $("btn-mobile-export");
    const origText = btn.textContent;
    btn.disabled = true;
    mBtn.disabled = true;
    btn.textContent = "Đang render Preview...";
    mBtn.textContent = "Đang render MP4...";
    $("progress-msg").textContent = "Đang render Preview MP4 (1.0x)...";
    $("progress-pct").textContent = "5%";
    $("progress-fill").style.width = "5%";
    try {
      const res = await apiJson("/api/export/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resolution: $("export-quality") ? $("export-quality").value : "720p_fast",
          game_audio_offset_ms: Number($("game-offset-ms").value || 0),
          game_volume: Number($("vol-game").value) / 100,
          music_volume: Number($("vol-music").value) / 100,
          aspect_mode: $("aspect-mode").value || "original",
          color_filter: $("color-filter").value || "none",
          color_intensity: Number($("color-intensity").value) / 100,
        }),
      });
      appState.previewId = res.preview_id;
      appState.previewUrl = `${res.preview_url}?t=${Date.now()}`;
      appState.downloadUrl = res.download_url || `${res.preview_url}?download=1`;
      $("tab-preview").disabled = false;
      $("progress-msg").textContent = "Render Preview MP4 hoàn tất!";
      $("progress-pct").textContent = "100%";
      $("progress-fill").style.width = "100%";
      switchStageTab("preview", { forceReload: true, autoPlay: true });
      revealSaveButtons();
      showToast("Đã render xong Preview MP4! Có thể Lưu video về máy.");
    } catch (err) {
      const msg = `Lỗi xuất Preview MP4: ${err.message}`;
      $("progress-msg").textContent = msg;
      showToast(msg, true);
    } finally {
      btn.disabled = false;
      mBtn.disabled = false;
      btn.textContent = origText;
      mBtn.textContent = "Xuất MP4 Chuẩn iOS/Android";
    }
  }

  async function exportCapCut() {
    if (!appState.timeline || !appState.timeline.segments.length) {
      showToast("Chưa quét cắt banner để xuất sang CapCut PC!", true);
      return;
    }
    const btn = $("btn-export-capcut");
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Đang xuất CapCut...";
    $("progress-msg").textContent = "Đang sao lưu và tạo Project CapCut PC...";
    $("progress-pct").textContent = "25%";
    $("progress-fill").style.width = "25%";
    try {
      const res = await apiJson("/api/export/capcut", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_name: $("project-name").value || "BeatCut_AnNgay" }),
      });
      $("progress-msg").textContent = `Đã xuất Project CapCut: "${res.draft_name}"`;
      $("progress-pct").textContent = "100%";
      $("progress-fill").style.width = "100%";
      showToast(`Đã xuất Project CapCut PC: "${res.draft_name}"`);
    } catch (err) {
      const msg = `Lỗi xuất CapCut PC: ${err.message}`;
      $("progress-msg").textContent = msg;
      showToast(msg, true);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }

  function renderTunnelUI(data) {
    if (!data) return;
    $("btn-tunnel-toggle").textContent = data.running ? "Tắt Tunnel QR" : "Bật Tunnel QR";
    $("pin-enable-toggle").checked = Boolean(data.pin_enabled);
    if (data.pin_code) $("pin-code-input").value = data.pin_code;
    $("tunnel-lan-url").textContent = data.lan_url || "--";
    $("tunnel-public-url").textContent = data.public_url || "(Chưa bật Cloudflare Tunnel)";
    if (data.qr_svg) {
      $("tunnel-qr-svg").innerHTML = data.qr_svg;
      $("tunnel-qr-box").classList.remove("hidden");
    }
  }

  function setupPWAInstall() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    if (isStandalone) return;

    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (isIOS) {
      $("pwa-banner-text").textContent = "Cài BeatCut ra màn hình iPhone: Bấm Chia sẻ (↑) -> Thêm vào MH chính";
      $("pwa-install-banner").classList.remove("hidden");
    }

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      appState.deferredPrompt = e;
      $("pwa-banner-text").textContent = "Cài BeatCut Studio ra màn hình chính Android để dùng như app";
      $("btn-pwa-install").classList.remove("hidden");
      $("pwa-install-banner").classList.remove("hidden");
    });

    $("btn-pwa-install").addEventListener("click", async () => {
      if (!appState.deferredPrompt) return;
      appState.deferredPrompt.prompt();
      await appState.deferredPrompt.userChoice.catch(() => {});
      appState.deferredPrompt = null;
      $("pwa-install-banner").classList.add("hidden");
    });

    $("btn-pwa-dismiss").addEventListener("click", () => {
      $("pwa-install-banner").classList.add("hidden");
    });
  }

  async function init() {
    setupPWAInstall();
    connectWebSocket();
    startHeartbeatPing();
    setupDropzone("video-dropzone", "video-input", "video");
    setupDropzone("audio-dropzone", "audio-input", "audio");

    const isMobileUA = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (isMobileUA) document.body.classList.add("mobile-client");

    const health = await apiJson("/api/health").catch(() => ({}));
    if (health.mode === "cloud" || health.is_external) {
      document.body.classList.add("cloud-mode");
    }
    if ($("export-quality")) {
      const isDesktopPC = !isMobileUA && health.mode !== "cloud" && window.innerWidth > 768;
      $("export-quality").value = isDesktopPC ? "original" : "720p_fast";
    }
    if (health.pin_required) {
      $("pin-modal").classList.remove("hidden");
    }
    $("settings-session-info").textContent = `Phiên: ${appState.sessionId} • Giới hạn upload: ${health.max_upload_mb || 250} MB`;
    $("settings-capcut-path").textContent = health.capcut_root || "Không khả dụng";

    const wStatus = await apiJson("/api/watcher/status").catch(() => ({}));
    $("settings-drop-path").textContent = wStatus.drop_dir || "./drop_zone/";
    if ($("watch-toggle")) $("watch-toggle").checked = Boolean(wStatus.enabled);

    // PIN Unlock
    $("btn-pin-unlock").addEventListener("click", async () => {
      try {
        await apiJson("/api/auth/pin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pin: $("pin-unlock-input").value.trim() }),
        });
        $("pin-modal").classList.add("hidden");
        showToast("Mở khóa PIN thành công!");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Sliders & live color preview
    [["vol-game", "vol-game-val"], ["vol-music", "vol-music-val"], ["color-intensity", "color-intensity-val"]].forEach(([sid, vid]) => {
      $(sid).addEventListener("input", () => {
        $(vid).textContent = `${$(sid).value}%`;
        if (sid === "color-intensity") applyLiveColorPreview();
      });
    });
    $("color-filter").addEventListener("change", () => {
      if ($("color-filter").value === "ig_plum_rose_matte") {
        $("color-intensity").value = "85";
        $("color-intensity-val").textContent = "85%";
      }
      applyLiveColorPreview();
    });

    const hideFramePreview = () => {
      const box = $("frame-preview-box");
      if (box) box.classList.add("hidden");
    };
    if ($("btn-close-frame-preview")) {
      $("btn-close-frame-preview").addEventListener("click", hideFramePreview);
    }
    $("preview-video").addEventListener("play", hideFramePreview);

    if ($("btn-preview-frame")) {
      $("btn-preview-frame").addEventListener("click", async () => {
        if (!appState.videoId) {
          showToast("Hãy nạp Video Game trước khi xem màu thật!", true);
          return;
        }
        const btn = $("btn-preview-frame");
        btn.disabled = true;
        btn.textContent = "Đang trích LUT...";
        try {
          const video = $("preview-video");
          const res = await fetch("/api/preview-frame", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Session-ID": appState.sessionId,
            },
            body: JSON.stringify({
              video_id: appState.videoId,
              timestamp_sec: Number(video.currentTime || 0),
              color_filter: $("color-filter").value || "ig_plum_rose_matte",
              color_intensity: Number($("color-intensity").value) / 100,
            }),
          });
          if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            throw new Error(errJson.detail || `Lỗi HTTP ${res.status}`);
          }
          const blob = await res.blob();
          if (appState.framePreviewUrl) URL.revokeObjectURL(appState.framePreviewUrl);
          appState.framePreviewUrl = URL.createObjectURL(blob);
          $("frame-preview-img").src = appState.framePreviewUrl;
          $("frame-preview-box").classList.remove("hidden");
        } catch (err) {
          showToast(err.message, true);
        } finally {
          btn.disabled = false;
          btn.textContent = "Xem màu thật (1 khung hình)";
        }
      });
    }

    const setOffsetMs = (val) => {
      const n = Math.max(-600, Math.min(600, Number(val) || 0));
      $("game-offset-ms").value = String(n);
      $("game-offset-ms-val").textContent = `${n}ms`;
      document.querySelectorAll(".offset-chip").forEach((c) => {
        c.classList.toggle("active", Number(c.dataset.offset) === n);
      });
    };
    $("game-offset-ms").addEventListener("input", () => setOffsetMs($("game-offset-ms").value));
    document.querySelectorAll(".offset-chip").forEach((chip) => {
      chip.addEventListener("click", () => setOffsetMs(chip.dataset.offset));
    });

    $("btn-auto-sync").addEventListener("click", async () => {
      if (!appState.videoId) {
        showToast("Hãy nạp Video Game trước khi Tự canh chỉnh!", true);
        return;
      }
      const btn = $("btn-auto-sync");
      btn.disabled = true;
      btn.textContent = "Đang đo sync...";
      try {
        const startSec = appState.timeline && appState.timeline.segments.length
          ? appState.timeline.segments[0].source_start_sec
          : 0;
        const est = await apiJson("/api/audio/auto-sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ video_id: appState.videoId, start_sec: startSec }),
        });
        if (est.reliable) setOffsetMs(est.recommended_offset_ms);
        showToast(est.message, !est.reliable);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = "Tự canh chỉnh (Auto-Sync)";
      }
    });

    $("btn-sync-test-5s").addEventListener("click", async () => {
      if (!appState.videoId) {
        showToast("Hãy nạp Video Game trước khi Thử Sync 5s!", true);
        return;
      }
      const btn = $("btn-sync-test-5s");
      btn.disabled = true;
      btn.textContent = "Đang cắt 5s...";
      try {
        const res = await apiJson("/api/export/sync-test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            game_audio_offset_ms: Number($("game-offset-ms").value || 0),
            game_volume: Number($("vol-game").value) / 100,
            music_volume: Number($("vol-music").value) / 100,
            aspect_mode: $("aspect-mode").value || "original",
            color_filter: $("color-filter").value || "none",
            color_intensity: Number($("color-intensity").value) / 100,
          }),
        });
        appState.previewId = res.preview_id;
        appState.previewUrl = `${res.preview_url}?t=${Date.now()}`;
        appState.downloadUrl = res.download_url || `${res.preview_url}?download=1`;
        $("tab-preview").disabled = false;
        switchStageTab("preview", { forceReload: true, autoPlay: true });
        revealSaveButtons();
        showToast(`Xong Thử Sync 5s (${Number($("game-offset-ms").value)}ms)!`);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = "Thử Sync 5s";
      }
    });

    // Smart Music Scanner controls + 5s preview
    $("music-start-mode").addEventListener("change", () => {
      updateMusicStartFromMode();
      drawMusicScanner();
    });
    const scanCanvas = $("music-scan-canvas");
    let draggingMusic = false;
    const pickMusicTime = (evt) => {
      if (!appState.musicScan) return;
      const rect = scanCanvas.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (evt.clientX - rect.left) / Math.max(1, rect.width)));
      appState.musicStartSec = Number((ratio * appState.musicScan.duration_sec).toFixed(2));
      $("music-start-mode").value = "manual";
      drawMusicScanner();
    };
    scanCanvas.addEventListener("mousedown", (e) => { draggingMusic = true; pickMusicTime(e); });
    window.addEventListener("mousemove", (e) => { if (draggingMusic) pickMusicTime(e); });
    window.addEventListener("mouseup", () => { draggingMusic = false; });

    $("btn-preview-music-5s").addEventListener("click", () => {
      if (!appState.audioUrl) return;
      const player = $("music-preview-audio");
      const btn = $("btn-preview-music-5s");
      if (!player.paused) {
        player.pause();
        clearTimeout(appState.musicPreviewTimer);
        btn.textContent = "Nghe thử 5s";
        return;
      }
      if (player.getAttribute("src") !== appState.audioUrl) player.src = appState.audioUrl;
      player.currentTime = Math.max(0, appState.musicStartSec || 0);
      player.volume = Math.min(1, Math.max(0, Number($("vol-music").value) / 100));
      player.play().then(() => {
        btn.textContent = "Dừng nghe";
        clearTimeout(appState.musicPreviewTimer);
        appState.musicPreviewTimer = setTimeout(() => {
          player.pause();
          btn.textContent = "Nghe thử 5s";
        }, 5000);
      }).catch(() => {});
    });

    // Main Actions
    $("btn-analyze-all").addEventListener("click", analyzeInstantCut);
    $("btn-export-preview").addEventListener("click", exportPreview);
    $("btn-mobile-export").addEventListener("click", exportPreview);
    $("btn-save-video").addEventListener("click", saveVideoToDevice);
    $("btn-mobile-save").addEventListener("click", saveVideoToDevice);
    $("btn-export-capcut").addEventListener("click", exportCapCut);
    $("btn-open-capcut").addEventListener("click", async () => {
      try {
        await apiJson("/api/capcut/open", { method: "POST" });
        showToast("Đang mở CapCut PC...");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $("watch-toggle").addEventListener("change", async () => {
      try {
        const res = await apiJson("/api/watcher/toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            enabled: $("watch-toggle").checked,
            style_preset: "instant_clean_cut",
            game_preset: "zero_setup_auto",
          }),
        });
        showToast(res.enabled ? "Đã BẬT Watch Folder" : "Đã TẮT Watch Folder");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Settings + Tunnel QR + PIN
    $("btn-settings").addEventListener("click", async () => {
      $("settings-modal").classList.remove("hidden");
      if (health.mode !== "cloud" && !health.is_external) {
        const st = await apiJson("/api/tunnel/status").catch(() => null);
        if (st) renderTunnelUI(st);
      }
    });
    $("btn-close-settings").addEventListener("click", () => $("settings-modal").classList.add("hidden"));
    $("btn-create-shortcut").addEventListener("click", async () => {
      try {
        const res = await apiJson("/api/settings/shortcut", { method: "POST" });
        showToast(`Đã tạo shortcut: ${res.shortcut_path}`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $("btn-tunnel-toggle").addEventListener("click", async () => {
      const btn = $("btn-tunnel-toggle");
      const enable = btn.textContent.includes("Bật");
      btn.disabled = true;
      btn.textContent = enable ? "Đang mở Tunnel..." : "Đang tắt...";
      try {
        const st = await apiJson("/api/tunnel/toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: enable }),
        });
        renderTunnelUI(st);
        showToast(st.running ? `Đã bật Tunnel: ${st.public_url}` : "Đã tắt Tunnel");
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    const savePinConfig = async () => {
      try {
        const st = await apiJson("/api/tunnel/pin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            enabled: $("pin-enable-toggle").checked,
            pin: $("pin-code-input").value.trim() || null,
          }),
        });
        renderTunnelUI(st);
        showToast(st.pin_enabled ? `Đã bật khóa PIN: ${st.pin_code}` : "Đã tắt khóa PIN");
      } catch (err) {
        showToast(err.message, true);
      }
    };
    $("pin-enable-toggle").addEventListener("change", savePinConfig);
    $("btn-pin-save").addEventListener("click", savePinConfig);

    // Stage tabs & frame stepping
    const video = $("preview-video");
    $("tab-source").addEventListener("click", () => switchStageTab("source"));
    $("tab-preview").addEventListener("click", () => switchStageTab("preview"));
    $("btn-step-back").addEventListener("click", () => {
      video.pause();
      const fps = appState.activeTab === "preview" ? 60 : (appState.videoFps || 60);
      video.currentTime = Math.max(0, video.currentTime - 1 / fps);
    });
    $("btn-step-fwd").addEventListener("click", () => {
      video.pause();
      const fps = appState.activeTab === "preview" ? 60 : (appState.videoFps || 60);
      video.currentTime = Math.min(video.duration || 9999, video.currentTime + 1 / fps);
    });
    video.addEventListener("error", () => {
      if (video.getAttribute("src")) {
        showToast("Trình duyệt không phát được định dạng video này.", true);
      }
    });
    video.addEventListener("timeupdate", () => {
      $("timecode-display").textContent = formatTC(video.currentTime);
      window.BeatCutTimeline.setPlayhead(video.currentTime);
    });

    window.BeatCutTimeline.init($("timeline-wrap"), $("timeline-canvas"), {
      onSeek: (sec) => {
        if (video.src) {
          video.currentTime = Math.min(video.duration || sec, Math.max(0, sec));
        }
        $("timecode-display").textContent = formatTC(sec);
      },
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
