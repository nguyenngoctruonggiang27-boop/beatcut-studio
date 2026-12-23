/* BeatCut Studio PC Controller (Highlight 1.0x + 2 Ảnh Giật Mờ Hybrid WebCodecs/FFmpeg + Vault + Interactive Cut-Map) */
(() => {
  const SESSION_KEY = "beatcut_session_id";
  const PC_SETTINGS_KEY = "beatcut_pc_settings_v1";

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
    activeMode: "dual", // "dual" | "highlight"
    videoId: null,
    videoUrl: null,
    videoFps: 60,
    videoDuration: 10,
    audioId: null,
    audioUrl: null,
    audioSourceMediaId: null,
    audioTracks: [],
    audioAudibleIndices: [],
    selectedAudioTrack: 0,
    musicAudioBuffer: null,
    musicRawBuffer: null,
    musicFilename: "",
    musicMimeType: "audio/mpeg",
    musicScan: null,
    musicStartSec: 0,
    hlMusicLockMode: "auto",
    musicPreviewTimer: null,
    musicPreviewStandalone: false,
    hlLiveRafId: 0,
    hlGlPreview: null,
    hlGlUnavailable: false,
    hlLastSeekJumpAt: 0,
    previewId: null,
    previewUrl: null,
    downloadUrl: null,
    timeline: null,
    activeTab: "source",
    ws: null,
    deferredPrompt: null,
    framePreviewUrl: null,
    bypassColor: false,
    isBakedPreview: false,
    // Tab 2 state
    splitGpu: null,
    topFile: null,
    bottomFile: null,
    topBitmap: null,
    bottomBitmap: null,
    extraBitmaps: [],
    topTransform: { panX: 0, panY: 0, zoom: 1.0 },
    bottomTransform: { panX: 0, panY: 0, zoom: 1.0 },
    dualDurationSec: 20.0,
    dualDurationMode: "20",
    dualCustomDurationSec: 20.0,
    dualBeatTimes: [],
    dualPhoto1KeyTimes: [],
    dualPhoto2BeatTimes: [],
    dualKickTimes: [],
    dualBpm: 124,
    dualDropTime: 6.0,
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
    customLutContent: null,
    dualActiveCandIdx: 0,
    dualPlay: null,
    userTemplates: [],
    generatedTemplates: [],
    selectedTemplateId: "double_flash_bass",
    templateCategory: "all",
    timelineStore: null,
    activeAssetTab: "media",
    dragTl: null,
  };

  const $ = (id) => document.getElementById(id);
  const setText = (id, text) => {
    const el = $(id);
    if (el) el.textContent = text;
  };
  const getVal = (id, fallback = "") => {
    const el = $(id);
    return el && "value" in el ? el.value : fallback;
  };
  const getChecked = (id, fallback = false) => {
    const el = $(id);
    return el && "checked" in el ? Boolean(el.checked) : fallback;
  };
  const getNum = (id, fallback = 0) => {
    const n = Number(getVal(id, String(fallback)));
    return Number.isFinite(n) ? n : fallback;
  };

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

  function toGpuPreset(pcFilterId) {
    switch (pcFilterId) {
      case "ig_dark_pink":
        return "ig_mist_pink";
      case "ig_moody_rose":
        return "ig_dark_ff";
      case "dark_moody":
        return "ig_vintage_film";
      default:
        return pcFilterId || "film_vintage_sharp";
    }
  }

  function playExportChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
      g.connect(ctx.destination);
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.setValueAtTime(1174.66, now + 0.09);
      osc.connect(g);
      osc.start(now);
      osc.stop(now + 0.36);
      setTimeout(() => ctx.close().catch(() => {}), 500);
    } catch (_) {}
  }

  function savePcSettings() {
    try {
      const payload = {
        aspectMode: $("aspect-mode").value,
        panX: $("pan-x").value,
        impactMode: $("impact-mode").value,
        exportQuality: $("export-quality").value,
        colorFilter: $("color-filter").value,
        colorIntensity: $("color-intensity").value,
        musicStartMode: $("music-start-mode").value,
        gameVolume: $("vol-game").value,
        musicVolume: $("vol-music").value,
        dualDurationMode: appState.dualDurationMode,
        dualCustomDurationSec: appState.dualCustomDurationSec,
        dualQuality: $("dual-quality").value,
        dualEngine: $("dual-export-engine").value,
        dualColorFilter: $("dual-color-filter").value,
        dualColorIntensity: $("dual-color-intensity").value,
        dualPulseStrength: $("dual-pulse-strength").value,
        dualMusicStartMode: $("dual-music-mode").value,
        dualBeatDensity: appState.dualBeatDensity,
        dualFlashPercent: appState.dualFlashPercent,
        dualPhoto2KeepOriginal: Boolean($("dual-p2-clean")?.checked ?? true),
        dualPhoto2SmoothTilt: Boolean($("dual-p2-tilt")?.checked ?? true),
        dualVignetteEnabled: Boolean($("dual-vignette")?.checked ?? true),
        dualTransitionStyle: $("dual-transition-style")?.value || "double_flash",
        dualPhoto1Motion: $("dual-p1-motion")?.value || "medium",
        dualAiEnabled: Boolean($("dual-ai-enabled")?.checked ?? false),
        dualAiApiKey: $("dual-ai-key")?.value || "",
        dualArchetype: $("dual-archetype")?.value || "auto",
        fxLightLeak: Boolean($("fx-light-leak")?.checked ?? true),
        fxDust: Boolean($("fx-dust")?.checked ?? true),
        fxCaption: Boolean($("fx-caption")?.checked ?? true),
        captionCase: $("caption-case")?.value || "upper_no_accent",
      };
      localStorage.setItem(PC_SETTINGS_KEY, JSON.stringify(payload));
    } catch (_) {}
  }

  function loadPcSettings() {
    try {
      const raw = localStorage.getItem(PC_SETTINGS_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      const setIfOpt = (id, val) => {
        const el = $(id);
        if (!el || val == null) return;
        if (el.tagName === "SELECT") {
          const ok = Array.from(el.options).some((o) => o.value === String(val));
          if (ok) el.value = String(val);
        } else {
          el.value = String(val);
        }
      };
      setIfOpt("aspect-mode", s.aspectMode);
      setIfOpt("pan-x", s.panX);
      setIfOpt("impact-mode", s.impactMode);
      setIfOpt("export-quality", s.exportQuality);
      setIfOpt("color-filter", s.colorFilter);
      setIfOpt("color-intensity", s.colorIntensity);
      setIfOpt("music-start-mode", s.musicStartMode);
      setIfOpt("vol-game", s.gameVolume);
      setIfOpt("vol-music", s.musicVolume);
      setIfOpt("dual-vol-music", s.musicVolume);
      if (["auto", "full", "15", "20", "25", "30", "custom"].includes(s.dualDurationMode)) {
        appState.dualDurationMode = s.dualDurationMode === "auto" ? "20" : s.dualDurationMode;
      } else if (["15", "20", "full"].includes(s.dualDuration)) {
        appState.dualDurationMode = s.dualDuration;
      }
      if (s.dualCustomDurationSec != null) {
        const cv = Number(s.dualCustomDurationSec);
        if (Number.isFinite(cv) && cv >= 3 && cv <= 60) appState.dualCustomDurationSec = cv;
      }
      appState.dualDurationSec = resolvePcSelectedDualDurationSec();
      syncPcDurationBarUI();
      setIfOpt("dual-quality", s.dualQuality);
      setIfOpt("dual-export-engine", s.dualEngine);
      setIfOpt("dual-color-filter", s.dualColorFilter);
      setIfOpt("dual-color-intensity", s.dualColorIntensity);
      setIfOpt("dual-pulse-strength", s.dualPulseStrength);
      setIfOpt("dual-transition-style", s.dualTransitionStyle);
      setIfOpt("dual-p1-motion", s.dualPhoto1Motion);
      setIfOpt("dual-music-mode", s.dualMusicStartMode);
      if (s.dualBeatDensity && ["0.5x", "1x", "2x"].includes(s.dualBeatDensity)) {
        appState.dualBeatDensity = s.dualBeatDensity;
      }
      const isLegacyPreV3 = typeof s.dualVignetteEnabled !== "boolean";
      const isLegacyPreV4 = typeof s.dualPhoto1Motion !== "string";
      if (s.dualFlashPercent != null) {
        const rawFp =
          (isLegacyPreV3 && Number(s.dualFlashPercent) === 15) ||
          (isLegacyPreV4 && Number(s.dualFlashPercent) === 24)
            ? 19
            : Number(s.dualFlashPercent);
        const fp = Math.max(0, Math.min(40, Math.round(rawFp || 0)));
        appState.dualFlashPercent = fp;
        if ($("dual-flash-pct")) $("dual-flash-pct").value = String(fp);
        if ($("dual-flash-pct-val")) $("dual-flash-pct-val").textContent = `${fp}%`;
      }
      if ($("dual-ai-enabled") && typeof s.dualAiEnabled === "boolean") {
        $("dual-ai-enabled").checked = s.dualAiEnabled;
      }
      if ($("dual-ai-key") && typeof s.dualAiApiKey === "string") {
        $("dual-ai-key").value = s.dualAiApiKey;
      }
      if ($("dual-ai-status")) {
        $("dual-ai-status").textContent =
          $("dual-ai-enabled")?.checked && $("dual-ai-key")?.value?.trim()
            ? "AI Gemini Ready"
            : "Offline Quantized Grid";
      }
      if ($("dual-p2-clean") && typeof s.dualPhoto2KeepOriginal === "boolean") {
        $("dual-p2-clean").checked = s.dualPhoto2KeepOriginal;
      }
      if ($("dual-p2-tilt") && typeof s.dualPhoto2SmoothTilt === "boolean") {
        $("dual-p2-tilt").checked = s.dualPhoto2SmoothTilt;
      }
      if ($("dual-vignette") && typeof s.dualVignetteEnabled === "boolean") {
        $("dual-vignette").checked = s.dualVignetteEnabled;
      }
      setIfOpt("dual-archetype", s.dualArchetype);
      setIfOpt("caption-case", s.captionCase);
      if ($("fx-light-leak") && typeof s.fxLightLeak === "boolean") $("fx-light-leak").checked = s.fxLightLeak;
      if ($("fx-dust") && typeof s.fxDust === "boolean") $("fx-dust").checked = s.fxDust;
      if ($("fx-caption") && typeof s.fxCaption === "boolean") $("fx-caption").checked = s.fxCaption;

      $("pan-x-val").textContent = `${$("pan-x").value}%`;
      $("color-intensity-val").textContent = `${$("color-intensity").value}%`;
      $("vol-game-val").textContent = `${$("vol-game").value}%`;
      $("vol-music-val").textContent = `${$("vol-music").value}%`;
      $("dual-vol-music-val").textContent = `${$("dual-vol-music").value}%`;
      $("dual-color-intensity-val").textContent = `${$("dual-color-intensity").value}%`;
    } catch (_) {}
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

  function getLiveFilterDecision(forDualCanvas = false) {
    const preset = forDualCanvas
      ? toGpuPreset($("dual-color-filter")?.value || "none")
      : ($("color-filter")?.value || "none");
    const rawInt = forDualCanvas
      ? Number($("dual-color-intensity")?.value || 0) / 100
      : Number($("color-intensity")?.value || 0) / 100;
    const isBaked = appState.activeTab === "preview";
    const isDualLive = appState.activeMode === "dual" && appState.activeTab === "source";
    const resolver = window.BeatCutDualHW?.resolveLiveFilterState;
    if (typeof resolver === "function") {
      return resolver({
        isBakedPreview: isBaked,
        bypassColor: Boolean(appState.bypassColor),
        preset,
        intensity01: rawInt,
        isDualCanvasLive: forDualCanvas || isDualLive,
      });
    }
    const clamped = Number.isFinite(rawInt) ? Math.max(0, Math.min(1, rawInt)) : 0;
    const active = Boolean(!isBaked && !appState.bypassColor && preset !== "none" && clamped > 0.01);
    return {
      applyLiveFilter: active,
      isBakedPreview: isBaked,
      effectiveIntensity: active ? clamped : 0,
      cssFilterAllowed: active && !(forDualCanvas || isDualLive),
      shaderFilterAllowed: active,
    };
  }

  function configurePcAudioSession() {
    try {
      if (typeof navigator !== "undefined" && "audioSession" in navigator) {
        navigator.audioSession.type = "playback";
      }
    } catch {
      // ignore unsupported audioSession
    }
  }

  function ensureHlLiveGl() {
    if (appState.hlGlPreview) return appState.hlGlPreview;
    if (appState.hlGlUnavailable) return null;
    const canvas = $("hl-live-gl-canvas");
    const factory = window.BeatCutDualHW?.createLiveColorGlPreview;
    if (!canvas || typeof factory !== "function") {
      return null;
    }
    const inst = factory(canvas);
    if (!inst) {
      appState.hlGlUnavailable = true;
      return null;
    }
    appState.hlGlPreview = inst;
    return inst;
  }

  function getHlKeepSegments() {
    const tlSegs = window.BeatCutTimeline?.getSegments?.();
    if (Array.isArray(tlSegs) && tlSegs.length > 0) {
      return tlSegs
        .filter((s) => s && s.keep && Number(s.end) > Number(s.start) + 0.02)
        .map((s) => ({ start: Number(s.start), end: Number(s.end) }))
        .sort((a, b) => a.start - b.start);
    }
    const rawSegs = appState.timeline?.segments;
    if (Array.isArray(rawSegs) && rawSegs.length > 0) {
      return rawSegs
        .filter((s) => s && Number(s.source_end_sec) > Number(s.source_start_sec) + 0.02)
        .map((s) => ({ start: Number(s.source_start_sec), end: Number(s.source_end_sec) }))
        .sort((a, b) => a.start - b.start);
    }
    return [];
  }

  function computeVirtualKeepTime(keepSegs, rawSec) {
    if (!keepSegs || !keepSegs.length) {
      return { virtualTime: Math.max(0, rawSec || 0), totalKeep: 0, insideKeep: true, activeSegIdx: -1, nextKeepStart: null };
    }
    let totalKeep = 0;
    for (let i = 0; i < keepSegs.length; i++) {
      totalKeep += Math.max(0, keepSegs[i].end - keepSegs[i].start);
    }
    const t = Math.max(0, Number(rawSec) || 0);
    let acc = 0;
    for (let i = 0; i < keepSegs.length; i++) {
      const s = keepSegs[i];
      if (t < s.start - 0.02) {
        return { virtualTime: acc, totalKeep, insideKeep: false, activeSegIdx: -1, nextKeepStart: s.start };
      }
      if (t <= s.end - 0.015) {
        const local = Math.max(0, Math.min(s.end - s.start, t - s.start));
        return { virtualTime: acc + local, totalKeep, insideKeep: true, activeSegIdx: i, nextKeepStart: null };
      }
      acc += Math.max(0, s.end - s.start);
    }
    return { virtualTime: totalKeep, totalKeep, insideKeep: false, activeSegIdx: -1, nextKeepStart: null };
  }

  function layoutHlLiveGlCanvas(video, canvas, aspectMode) {
    const vp = $("video-viewport");
    if (!vp || !video || !canvas) return { w: 480, h: 270 };
    const vpRect = vp.getBoundingClientRect();
    const vidRect = video.getBoundingClientRect();
    const srcW = Math.max(2, video.videoWidth || 1280);
    const srcH = Math.max(2, video.videoHeight || 720);
    if (vidRect.width < 10 || vidRect.height < 10) return { w: 480, h: 270 };

    // Reserve subtle space at bottom so native video controls stay unobstructed
    const controlsPad = video.controls ? 44 : 0;
    const availW = Math.max(20, vidRect.width);
    const availH = Math.max(20, vidRect.height - controlsPad);
    const isVert = aspectMode === "9_16_tiktok" || aspectMode === "9_16_blur_bg";
    const targetAspect = isVert ? 9 / 16 : srcW / srcH;

    let drawW = availW;
    let drawH = drawW / targetAspect;
    if (drawH > availH) {
      drawH = availH;
      drawW = drawH * targetAspect;
    }
    const left = vidRect.left - vpRect.left + (vidRect.width - drawW) * 0.5;
    const top = vidRect.top - vpRect.top + (availH - drawH) * 0.5;

    canvas.style.left = `${Math.round(left)}px`;
    canvas.style.top = `${Math.round(top)}px`;
    canvas.style.width = `${Math.round(drawW)}px`;
    canvas.style.height = `${Math.round(drawH)}px`;

    if (isVert) return { w: 450, h: 800 };
    const maxSide = 720;
    if (srcW >= srcH) {
      const h = Math.max(2, Math.min(srcH, maxSide) & ~1);
      const w = Math.max(2, Math.round((srcW * h) / srcH) & ~1);
      return { w, h };
    }
    const w = Math.max(2, Math.min(srcW, maxSide) & ~1);
    const h = Math.max(2, Math.round((srcH * w) / srcW) & ~1);
    return { w, h };
  }

  function renderHlLiveGlFrame() {
    const video = $("preview-video");
    const canvas = $("hl-live-gl-canvas");
    if (!video || !canvas) return false;
    const isHlSource = appState.activeMode === "highlight" && appState.activeTab === "source" && Boolean(appState.videoUrl);
    if (!isHlSource || appState.isBakedPreview) {
      canvas.classList.add("hidden");
      $("video-viewport")?.classList.remove("has-gl-vert");
      return false;
    }
    const glPrev = ensureHlLiveGl();
    if (!glPrev) {
      canvas.classList.add("hidden");
      $("video-viewport")?.classList.remove("has-gl-vert");
      return false;
    }
    const decision = getLiveFilterDecision(false);
    const aspectMode = $("aspect-mode")?.value || "original";
    const isVert = aspectMode === "9_16_tiktok" || aspectMode === "9_16_blur_bg";
    const needGl = decision.shaderFilterAllowed || isVert;
    if (!needGl) {
      canvas.classList.add("hidden");
      $("video-viewport")?.classList.remove("has-gl-vert");
      canvas.dataset.shaderFilterIntensity = "0";
      return true;
    }
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      canvas.classList.add("hidden");
      $("video-viewport")?.classList.remove("has-gl-vert");
      return true;
    }
    const sz = layoutHlLiveGlCanvas(video, canvas, aspectMode);
    glPrev.resize(sz.w, sz.h);
    const gpuPreset = toGpuPreset($("color-filter")?.value || "none");
    canvas.dataset.bakedPreview = decision.isBakedPreview ? "1" : "0";
    canvas.dataset.shaderFilterIntensity = String(decision.effectiveIntensity);
    glPrev.render(video, video.videoWidth, video.videoHeight, {
      preset: gpuPreset,
      intensity: decision.effectiveIntensity,
      aspectMode,
      flipSourceY: true,
      bypassColor: !decision.shaderFilterAllowed,
      panX: Number($("pan-x")?.value || 0) / 100,
    });
    canvas.classList.remove("hidden");
    $("video-viewport")?.classList.toggle("has-gl-vert", isVert);
    return true;
  }

  function syncHlLiveAudioVolumes() {
    const video = $("preview-video");
    const audioEl = $("music-preview-audio");
    const gameVol = Math.max(0, Math.min(1, Number($("vol-game")?.value ?? 35) / 100));
    const musicVol = Math.max(0, Math.min(1, Number($("vol-music")?.value ?? 100) / 100));
    if (video && appState.activeMode === "highlight" && appState.activeTab === "source") {
      video.volume = gameVol;
      video.muted = gameVol <= 0.001;
    }
    if (audioEl) {
      audioEl.volume = musicVol;
    }
  }

  function pauseHlLiveMusic() {
    if (appState.musicPreviewStandalone) return;
    const audioEl = $("music-preview-audio");
    if (audioEl && !audioEl.paused) {
      audioEl.pause();
    }
  }

  function syncHlLiveMusic(virtualTime, isPlaying) {
    const audioEl = $("music-preview-audio");
    if (!audioEl || !appState.audioUrl || appState.activeMode !== "highlight" || appState.activeTab !== "source") {
      pauseHlLiveMusic();
      return;
    }
    syncHlLiveAudioVolumes();
    if (!isPlaying) {
      pauseHlLiveMusic();
      return;
    }
    if (audioEl.getAttribute("src") !== appState.audioUrl) {
      audioEl.src = appState.audioUrl;
    }
    const offsetSec = Number($("game-offset-ms")?.value || 0) / 1000;
    const musicStart = Math.max(0, Number(appState.musicStartSec || 0));
    let target = Math.max(0, musicStart + Math.max(0, virtualTime) - offsetSec);
    const dur = Number(audioEl.duration);
    const loopShort = true;
    if (Number.isFinite(dur) && dur > 0.2) {
      if (target >= dur) {
        if (loopShort) {
          target = target % dur;
        } else {
          if (!audioEl.paused) audioEl.pause();
          return;
        }
      }
    }
    if (Math.abs((audioEl.currentTime || 0) - target) > 0.14) {
      try {
        audioEl.currentTime = target;
      } catch {
        // ignore seek before metadata ready
      }
    }
    if (audioEl.paused) {
      audioEl.play().catch(() => {});
    }
  }

  function updateHlVirtualTimecode(rawSec) {
    const tcEl = $("timecode-display");
    if (!tcEl || appState.activeMode !== "highlight") return;
    if (appState.activeTab === "preview") {
      tcEl.textContent = formatTC(rawSec);
      return;
    }
    const keepSegs = getHlKeepSegments();
    if (!keepSegs.length) {
      tcEl.textContent = formatTC(rawSec);
      return;
    }
    const st = computeVirtualKeepTime(keepSegs, rawSec);
    tcEl.textContent = `${formatTC(st.virtualTime)} / ${formatTC(st.totalKeep)}`;
  }

  function stopHlLiveLoop() {
    if (appState.hlLiveRafId) {
      cancelAnimationFrame(appState.hlLiveRafId);
      appState.hlLiveRafId = 0;
    }
  }

  function startHlLiveLoop() {
    stopHlLiveLoop();
    const video = $("preview-video");
    if (!video || appState.activeMode !== "highlight" || appState.activeTab !== "source") return;
    const tick = () => {
      if (video.paused || video.ended || appState.activeMode !== "highlight" || appState.activeTab !== "source") {
        appState.hlLiveRafId = 0;
        return;
      }
      const keepSegs = getHlKeepSegments();
      let virtualTime = video.currentTime || 0;
      if (keepSegs.length > 0) {
        const st = computeVirtualKeepTime(keepSegs, video.currentTime);
        virtualTime = st.virtualTime;
        if (!st.insideKeep) {
          const now = performance.now();
          if (st.nextKeepStart === null) {
            // Reached end of last green KEEP segment -> pause & rewind to start of first KEEP
            video.pause();
            pauseHlLiveMusic();
            video.currentTime = keepSegs[0].start;
            updateHlVirtualTimecode(keepSegs[0].start);
            window.BeatCutTimeline?.setPlayhead(keepSegs[0].start);
            renderHlLiveGlFrame();
            appState.hlLiveRafId = 0;
            return;
          }
          if (now - appState.hlLastSeekJumpAt > 80) {
            appState.hlLastSeekJumpAt = now;
            video.currentTime = st.nextKeepStart;
          }
        }
        $("timecode-display").textContent = `${formatTC(virtualTime)} / ${formatTC(st.totalKeep)}`;
      } else {
        $("timecode-display").textContent = formatTC(virtualTime);
      }
      syncHlLiveMusic(virtualTime, true);
      window.BeatCutTimeline?.setPlayhead(video.currentTime);
      renderHlLiveGlFrame();
      appState.hlLiveRafId = requestAnimationFrame(tick);
    };
    appState.hlLiveRafId = requestAnimationFrame(tick);
  }

  function applyLiveColorPreview() {
    const video = $("preview-video");
    const dualCanvas = $("dual-preview-canvas");
    const overlay = $("color-preview-overlay");
    const glCanvas = $("hl-live-gl-canvas");
    if (!video || !overlay) return;

    const decision = getLiveFilterDecision(false);
    appState.isBakedPreview = decision.isBakedPreview;
    video.dataset.bakedPreview = decision.isBakedPreview ? "1" : "0";
    if (dualCanvas) {
      dualCanvas.style.filter = "none";
      dualCanvas.dataset.bakedPreview = decision.isBakedPreview ? "1" : "0";
      if (decision.isBakedPreview) dualCanvas.dataset.shaderFilterIntensity = "0";
    }

    // Strict baked preview guard: hide WebGL2 overlay & clear all live filters
    if (decision.isBakedPreview || appState.activeMode !== "highlight") {
      if (glCanvas) glCanvas.classList.add("hidden");
      video.style.filter = "none";
      overlay.style.opacity = "0";
      overlay.style.background = "none";
      return;
    }

    // Prefer real-time 60fps WebGL2 3D LUT shader over CSS fallback
    if (renderHlLiveGlFrame()) {
      video.style.filter = "none";
      overlay.style.opacity = "0";
      overlay.style.background = "none";
      return;
    }

    // Single-Pass Invariant: bypass 100% CSS filter & overlay on Hold-to-Compare or "none"/<=1% intensity.
    if (!decision.cssFilterAllowed) {
      video.style.filter = "none";
      overlay.style.opacity = "0";
      overlay.style.background = "none";
      return;
    }

    const preset = $("color-filter").value;
    const a = decision.effectiveIntensity;

    if (preset === "ig_plum_rose_matte") {
      const bright = 1 - 0.04 * a;
      const contrast = 1 - 0.08 * a;
      const sat = 1 - 0.22 * a;
      video.style.filter = `brightness(${bright.toFixed(3)}) contrast(${contrast.toFixed(3)}) saturate(${sat.toFixed(3)}) sepia(${(0.14 * a).toFixed(3)}) hue-rotate(${(-12 * a).toFixed(1)}deg)`;
      overlay.style.background = `radial-gradient(circle, rgba(212, 130, 168, ${(0.18 * a).toFixed(3)}) 32%, rgba(34, 18, 31, ${(0.45 * a).toFixed(3)}) 100%)`;
      overlay.style.opacity = "1";
    } else if (preset === "film_vintage_sharp") {
      const contrast = 1 + 0.06 * a;
      const sat = 1 - 0.10 * a;
      video.style.filter = `contrast(${contrast.toFixed(3)}) saturate(${sat.toFixed(3)}) sepia(${(0.10 * a).toFixed(3)})`;
      overlay.style.background = `radial-gradient(circle, rgba(255, 195, 135, ${(0.08 * a).toFixed(3)}) 40%, rgba(16, 10, 8, ${(0.35 * a).toFixed(3)}) 100%)`;
      overlay.style.opacity = "1";
    } else if (preset === "film_cool") {
      const bright = 1 - 0.01 * a;
      const contrast = 1 + 0.04 * a;
      const sat = 1 - 0.12 * a;
      video.style.filter = `brightness(${bright.toFixed(3)}) contrast(${contrast.toFixed(3)}) saturate(${sat.toFixed(3)}) hue-rotate(${(8 * a).toFixed(1)}deg)`;
      overlay.style.background = `radial-gradient(circle, rgba(135, 185, 255, ${(0.08 * a).toFixed(3)}) 38%, rgba(10, 18, 30, ${(0.34 * a).toFixed(3)}) 100%)`;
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

  function updatePanAndSafeZoneUI() {
    const aspect = $("aspect-mode").value;
    $("pan-x-row").classList.toggle("hidden", aspect === "original" || aspect === "16_9_blur");
    const showSZ = $("toggle-safezone").checked && appState.activeTab !== "preview" &&
      (appState.activeMode === "dual" || aspect.startsWith("9_16"));
    $("safezone-overlay").classList.toggle("hidden", !showSZ);
  }

  function formatPcMinSec(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = s - m * 60;
    return `${m}:${r < 10 ? "0" : ""}${r.toFixed(1)}`;
  }

  function syncPcMusicLockBadgesUI() {
    const dualRow = $("dual-music-lock-row");
    const dualBadge = $("dual-music-lock-badge");
    const isDualManual = appState.dualMusicLockMode === "manual";
    if (dualRow) dualRow.classList.toggle("hidden", !isDualManual);
    if (dualBadge && isDualManual) dualBadge.textContent = `Thủ công (${formatPcMinSec(appState.dualMusicStartOffset)})`;

    const hlRow = $("hl-music-lock-row");
    const hlBadge = $("hl-music-lock-badge");
    const isHlManual = appState.hlMusicLockMode === "manual";
    if (hlRow) hlRow.classList.toggle("hidden", !isHlManual);
    if (hlBadge && isHlManual) hlBadge.textContent = `Thủ công (${formatPcMinSec(appState.musicStartSec)})`;
  }

  function updateMusicStartFromMode() {
    const scan = appState.musicScan;
    if (!scan) return;
    const lbl = $("music-start-label");
    if (appState.hlMusicLockMode === "manual") {
      syncPcMusicLockBadgesUI();
      if (lbl) lbl.textContent = `Thủ công (${formatPcMinSec(appState.musicStartSec)}) / ${Number(scan.duration_sec || 0).toFixed(1)}s`;
      return;
    }
    const mode = $("music-start-mode")?.value || "hype_drop";
    if (mode === "hype_drop") {
      appState.musicStartSec = Number(scan.hype_drop_start_sec || 0);
    } else if (mode === "skip_silence") {
      appState.musicStartSec = Number(scan.vocal_or_beat_in_sec || scan.silence_end_sec || 0);
    }
    if (lbl) lbl.textContent = `Vào nhạc: ${appState.musicStartSec.toFixed(1)}s / ${Number(scan.duration_sec || 0).toFixed(1)}s`;
    syncPcMusicLockBadgesUI();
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

    const lbl = $("music-start-label");
    if (lbl) {
      lbl.textContent = appState.hlMusicLockMode === "manual"
        ? `Thủ công (${formatPcMinSec(appState.musicStartSec)}) / ${dur.toFixed(1)}s`
        : `Vào nhạc: ${appState.musicStartSec.toFixed(1)}s / ${dur.toFixed(1)}s`;
    }
  }

  function pcSyncUserTemplatesAndGallery() {
    const hw = window.BeatCutDualHW;
    if (!hw?.generateTemplatesForMusic) return;
    const analysis = appState.dualFullAnalysis
      ? {
          ...appState.dualFullAnalysis,
          clipDurationSec: appState.dualDurationSec,
          dropTime: appState.dualDropTime,
          bpm: appState.dualBpm,
          musicStartOffset: appState.dualMusicStartOffset,
          kickTimes: appState.dualKickTimes,
          motionGridTimes: appState.dualPhoto1KeyTimes,
        }
      : {
          trackDurationSec: appState.musicAudioBuffer ? appState.musicAudioBuffer.duration : appState.dualDurationSec,
          clipDurationSec: appState.dualDurationSec,
          musicStartOffset: appState.dualMusicStartOffset,
          dropTime: appState.dualDropTime,
          bpm: appState.dualBpm,
          beatTimes: appState.dualBeatTimes,
          photo1KeyTimes: appState.dualPhoto1KeyTimes,
          photo2BeatTimes: appState.dualPhoto2BeatTimes,
          motionGridTimes: appState.dualPhoto1KeyTimes,
          kickTimes: appState.dualKickTimes,
          allKickTimes: [],
          allBeatTimes: [],
          dropCandidates: [],
          activeCandidateIndex: 0,
        };
    const tel =
      appState.dualTelemetry ||
      (appState.musicAudioBuffer && hw.analyzeMusicTelemetry
        ? hw.analyzeMusicTelemetry(
            hw.audioBufferToMono(appState.musicAudioBuffer),
            appState.musicAudioBuffer.sampleRate,
            analysis
          )
        : buildPcFallbackTelemetry());
    appState.dualTelemetry = tel;
    const photoCount = Math.max(1, getPcPhotoCount() || 2);
    const list = hw.generateTemplatesForMusic(tel, analysis, photoCount, appState.userTemplates);
    appState.generatedTemplates = list;
    const active = list.find((g) => g.blueprint.id === appState.selectedTemplateId) || list[0];
    if (active) {
      pcApplyGeneratedTemplate(active, true);
    } else {
      pcRenderTemplateGallery();
    }
  }

  function pcApplyGeneratedTemplate(item, resetHistory = false) {
    const hw = window.BeatCutDualHW;
    if (!item || !hw?.StudioTimelineStore) return;
    appState.selectedTemplateId = item.blueprint.id;
    appState.dualRecipe = item.recipe;
    if (appState.dualMusicLockMode === "manual" && item.project?.audioTrack) {
      const maxOff = appState.musicAudioBuffer
        ? Math.max(0, appState.musicAudioBuffer.duration - 1.0)
        : Math.max(0, Number(appState.dualMusicStartOffset || 0));
      const clamped = Number(Math.max(0, Math.min(maxOff, Number(appState.dualMusicStartOffset || 0))).toFixed(2));
      appState.dualMusicStartOffset = clamped;
      item.project.audioTrack.musicStartOffset = clamped;
    }
    if (!appState.timelineStore) {
      appState.timelineStore = new hw.StudioTimelineStore(item.project);
      appState.timelineStore.subscribe(() => {
        if (appState.activeMode === "editor") {
          pcRenderEditorAll();
          renderDualPreviewFrame(appState.timelineStore.getPlayheadSec());
        }
      });
    } else {
      appState.timelineStore.setProject(item.project, resetHistory);
    }
    if ($("template-match-summary")) {
      $("template-match-summary").textContent = item.isBestMatch ? `Gợi ý: ${item.blueprint.name}` : item.blueprint.name;
    }
    if ($("dual-climax-badge")) {
      $("dual-climax-badge").textContent = `Cao trào ${item.project.audioTrack.dropTime.toFixed(1)}s`;
    }
    syncPcMusicLockBadgesUI();
    pcRenderTemplateGallery();
    renderDualPreviewFrame(appState.dualCurrentTimeSec);
  }

  function pcRenderTemplateGallery() {
    const grid = $("template-gallery-grid");
    if (!grid) return;
    grid.innerHTML = "";
    const coverImg = $("thumb-photo-1")?.getAttribute("src") || $("thumb-photo-2")?.getAttribute("src") || "";
    const cat = appState.templateCategory || "all";
    const list = (appState.generatedTemplates || []).filter((item) => cat === "all" || item.blueprint.category === cat);
    if (!list.length) {
      grid.innerHTML = '<div class="dz-meta" style="grid-column:span 2;padding:8px;">Chưa có mẫu riêng. Hãy bấm Chỉnh tay thêm rồi Lưu làm Mẫu riêng.</div>';
      return;
    }
    list.forEach((item) => {
      const card = document.createElement("div");
      card.role = "button";
      card.tabIndex = 0;
      card.className = `template-card${item.blueprint.id === appState.selectedTemplateId ? " active" : ""}`;
      const thumb = document.createElement("div");
      thumb.className = "template-thumb";
      thumb.style.background = item.blueprint.previewGradient;
      if (coverImg) {
        const img = document.createElement("img");
        img.src = coverImg;
        img.alt = item.blueprint.name;
        img.style.filter = item.blueprint.previewCssFilter;
        thumb.appendChild(img);
      }
      if (item.isBestMatch) {
        const b = document.createElement("span");
        b.className = "template-badge-best";
        b.textContent = "Hợp nhất";
        thumb.appendChild(b);
      }
      const sc = document.createElement("span");
      sc.className = "template-score";
      sc.textContent = `${item.matchScore}%`;
      thumb.appendChild(sc);
      if (item.blueprint.isUserTemplate && window.BeatCutDualHW?.deleteUserTemplate) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "template-del";
        del.textContent = "×";
        del.addEventListener("click", (e) => {
          e.stopPropagation();
          appState.userTemplates = window.BeatCutDualHW.deleteUserTemplate(item.blueprint.id);
          pcSyncUserTemplatesAndGallery();
        });
        thumb.appendChild(del);
      }
      const info = document.createElement("div");
      info.className = "template-info";
      info.innerHTML = `<div class="template-name">${item.blueprint.name}</div><div class="template-reason">${item.matchReason}</div>`;
      card.append(thumb, info);
      card.addEventListener("click", () => {
        switchStageTab("source");
        pcApplyGeneratedTemplate(item, false);
      });
      grid.appendChild(card);
    });
  }

  function pcRenderEditorAll() {
    const store = appState.timelineStore;
    if (!store) return;
    const hw = window.BeatCutDualHW;
    const project = store.getProject();
    if ($("tl-btn-undo")) $("tl-btn-undo").disabled = !store.canUndo();
    if ($("tl-btn-redo")) $("tl-btn-redo").disabled = !store.canRedo();
    if ($("tl-btn-snap")) $("tl-btn-snap").classList.toggle("active", project.snapEnabled);
    if ($("tl-timecode")) {
      $("tl-timecode").textContent = `${Math.floor(store.getPlayheadSec())}s / ${Math.floor(project.durationSec)}s`;
    }
    const assetsBox = $("editor-asset-content");
    if (assetsBox) {
      assetsBox.innerHTML = "";
      const tab = appState.activeAssetTab || "media";
      if (tab === "media") {
        project.mediaClips.forEach((c) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "asset-item-btn";
          b.innerHTML = `<span>${c.label}</span><span class="asset-item-sub">${c.startSec.toFixed(1)}s – ${c.endSec.toFixed(1)}s</span>`;
          b.addEventListener("click", () => {
            store.setSelection({ track: "media", id: c.id });
            renderDualPreviewFrame(c.startSec + 0.05);
          });
          assetsBox.appendChild(b);
        });
      } else if (tab === "effects") {
        [
          ["beat_flash", "Nháy theo nhịp"],
          ["film_burn", "Cháy phim cam"],
          ["film_dust", "Hạt bụi lấp lánh"],
          ["bw_tint", "Đen trắng"],
          ["glitch_wave", "Nhiễu sóng"],
          ["grid_9", "Chia 9 ô"],
        ].forEach(([type, label]) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "asset-item-btn";
          b.textContent = `+ ${label}`;
          b.addEventListener("click", () => store.addEffectBlock(type, store.getPlayheadSec()));
          assetsBox.appendChild(b);
        });
      } else if (tab === "sfx" && hw?.SFX_CATALOG) {
        hw.SFX_CATALOG.forEach((sfx) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "asset-item-btn";
          b.innerHTML = `<span>+ ${sfx.name}</span><span class="asset-item-sub">${sfx.description}</span>`;
          b.addEventListener("click", () => store.addSfxBlock(sfx.id, store.getPlayheadSec()));
          assetsBox.appendChild(b);
        });
      } else if (tab === "captions") {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn btn-primary btn-xs btn-full";
        b.textContent = "+ Thêm dòng chữ";
        b.addEventListener("click", () => store.addCaptionBlock(store.getPlayheadSec(), "Dòng chữ mới", "~ cảm xúc ~"));
        assetsBox.appendChild(b);
      } else {
        [["double_flash", "Nháy đúp lóe sáng"], ["soft_blur", "Tan sáng mờ dịu"], ["none", "Cắt thẳng"]].forEach(([id, label]) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "asset-item-btn";
          b.textContent = label;
          b.addEventListener("click", () => {
            const p = store.getProject();
            p.transitionStyle = id;
            store.setProject(p);
          });
          assetsBox.appendChild(b);
        });
      }
    }
    const insp = $("inspector-body");
    const inspBadge = $("inspector-target-badge");
    if (insp && inspBadge) {
      insp.innerHTML = "";
      const sel = store.getSelection();
      if (sel?.track === "media") {
        const clip = project.mediaClips.find((c) => c.id === sel.id) || project.mediaClips[0];
        if (clip) {
          inspBadge.textContent = clip.label;
          [["Phóng to", 100, 160, "zoom", 100], ["Dịch ngang", -30, 30, "panX", 100], ["Dịch dọc", -30, 30, "panY", 100], ["Xoay góc", -12, 12, "rotationDeg", 1]].forEach(([lbl, mn, mx, key, mul]) => {
            const row = document.createElement("div");
            row.className = "kf-row";
            row.innerHTML = `<div class="weight-row"><span>${lbl}</span><input type="range" min="${mn}" max="${mx}" value="${key === "zoom" ? 108 : 0}" /><span>0</span></div>`;
            const inp = row.querySelector("input");
            const out = row.querySelector("span:last-child");
            inp.addEventListener("input", () => {
              out.textContent = inp.value;
              store.toggleMotionKeyframe(clip.id, store.getPlayheadSec(), { [key]: Number(inp.value) / Number(mul) });
            });
            const dia = document.createElement("button");
            dia.type = "button";
            dia.className = "kf-diamond-btn";
            dia.textContent = "◆";
            dia.title = "Thêm/xóa điểm chuyển động";
            dia.addEventListener("click", () => store.toggleMotionKeyframe(clip.id, store.getPlayheadSec()));
            row.appendChild(dia);
            insp.appendChild(row);
          });
        }
      } else {
        inspBadge.textContent = "Chỉnh nhanh";
        insp.innerHTML = '<div class="dz-meta">Chọn một khối ở thanh dưới để chỉnh thông số.</div>';
      }
    }
    const wrap = $("tl-tracks-canvas-wrap");
    if (wrap) {
      wrap.innerHTML = "";
      const px = store.getZoomPxPerSec();
      const totalW = Math.max(600, Math.round(project.durationSec * px));
      wrap.style.width = `${totalW + 112}px`;
      const addRow = (title, extra = "") => {
        const r = document.createElement("div");
        r.className = `tl-row ${extra}`;
        r.style.width = `${totalW}px`;
        r.innerHTML = `<span class="tl-row-label">${title}</span>`;
        return r;
      };
      const addBlk = (track, id, label, s, e, cls) => {
        const d = document.createElement("div");
        d.className = `tl-block ${cls}`;
        d.style.left = `${s * px}px`;
        d.style.width = `${Math.max(24, (e - s) * px)}px`;
        d.textContent = label;
        d.addEventListener("click", (ev) => {
          ev.stopPropagation();
          store.setSelection({ track, id });
        });
        return d;
      };
      const rM = addRow("Ảnh / Video");
      project.mediaClips.forEach((c) => rM.appendChild(addBlk("media", c.id, c.label, c.startSec, c.endSec, "")));
      const rF = addRow("Hiệu ứng");
      project.effectBlocks.forEach((b) => rF.appendChild(addBlk("effect", b.id, b.label, b.startSec, b.endSec, "tl-block-effect")));
      const rC = addRow("Chữ chạy");
      project.captionBlocks.forEach((c) => rC.appendChild(addBlk("caption", c.id, c.line1 || "Chữ chạy", c.startSec, c.endSec, "tl-block-caption")));
      const rA = addRow("Âm thanh", "tl-row-audio");
      project.audioTrack.kickTimes.forEach((kt) => {
        const dot = document.createElement("button");
        dot.type = "button";
        dot.className = "tl-kick-dot";
        dot.style.left = `${kt * px}px`;
        dot.addEventListener("click", (ev) => {
          ev.stopPropagation();
          store.toggleKickAt(kt);
        });
        rA.appendChild(dot);
      });
      const flag = document.createElement("div");
      flag.className = "tl-drop-flag";
      flag.style.left = `${project.audioTrack.dropTime * px}px`;
      flag.innerHTML = '<span class="tl-drop-flag-tag">Cao trào</span>';
      rA.appendChild(flag);
      wrap.append(rM, rF, rC, rA);
    }
  }

  function formatDualBeatSummary() {
    const nKick = appState.dualKickTimes.length;
    return `${nKick} nhịp trống · Cao trào ${appState.dualDropTime.toFixed(1)}s`;
  }

  function drawDualKeyframeTimeline() {
    // Timeline is rendered by pcRenderEditorAll() in Sprint 5 standalone mode
  }

  function applyDualWindowFromOffset(offsetSec, preferredGlobalDrop) {
    const hw = window.BeatCutDualHW;
    const analysis = appState.dualFullAnalysis;
    const dropSlider = $("dual-drop-time");
    const startSlider = $("dual-music-start");
    const maxDrop = dropSlider ? Number(dropSlider.max || 30) : Math.max(1, appState.dualDurationSec - 0.5);
    const dur = appState.dualDurationSec;

    if (!hw || !analysis) {
      appState.dualMusicStartOffset = 0;
      appState.dualDropTime = Math.min(maxDrop, Number((dur * 0.42).toFixed(1)));
      const pickFn = hw?.pickMusicKeyframes || hw?.buildBpmBeatGrid;
      if (pickFn) {
        const g = pickFn([], appState.dualDropTime, dur, undefined, 0.02, 0, appState.dualBeatDensity);
        appState.dualBpm = g.bpm;
        appState.dualPhoto1KeyTimes = g.photo1KeyTimes;
        appState.dualPhoto2BeatTimes = g.photo2BeatTimes;
        appState.dualKickTimes = [];
        appState.dualBeatTimes = g.beatTimes;
      } else {
        appState.dualBeatTimes = [];
        appState.dualPhoto1KeyTimes = [];
        appState.dualPhoto2BeatTimes = [];
        appState.dualKickTimes = [];
      }
      if (startSlider) startSlider.value = "0";
      setText("dual-music-start-val", "0:00.0");
      if (dropSlider) dropSlider.value = appState.dualDropTime.toFixed(1);
      setText("dual-drop-val", `${appState.dualDropTime.toFixed(1)}s`);
      setText("dual-climax-badge", `Cao trào ${appState.dualDropTime.toFixed(1)}s`);
      $("btn-dual-next-drop")?.classList.add("hidden");
      setText("dual-beat-info", formatDualBeatSummary());
      pcSyncUserTemplatesAndGallery();
      renderDualPreviewFrame(appState.dualCurrentTimeSec);
      return;
    }

    const sliced = hw.sliceDualWindow(
      analysis,
      offsetSec,
      preferredGlobalDrop,
      appState.dualBeatDensity,
      analysis.aiDirection
    );
    appState.dualMusicStartOffset = sliced.musicStartOffset;
    appState.dualBpm = sliced.bpm || 130;
    appState.dualPhoto1KeyTimes = sliced.photo1KeyTimes || [];
    appState.dualPhoto2BeatTimes = sliced.photo2BeatTimes || [];
    appState.dualKickTimes = sliced.kickTimes || [];
    appState.dualBeatTimes = sliced.beatTimes;
    appState.dualDropTime = Math.min(maxDrop, Math.max(0.5, sliced.dropTime));

    if (startSlider) startSlider.value = appState.dualMusicStartOffset.toFixed(1);
    setText("dual-music-start-val", hw.formatMinSec(appState.dualMusicStartOffset));
    if (dropSlider) dropSlider.value = appState.dualDropTime.toFixed(1);
    setText("dual-drop-val", `${appState.dualDropTime.toFixed(1)}s`);
    setText("dual-climax-badge", `Cao trào ${appState.dualDropTime.toFixed(1)}s`);

    const cands = analysis.dropCandidates;
    const nextBtn = $("btn-dual-next-drop");
    if (nextBtn) {
      if (cands.length >= 2) {
        nextBtn.classList.remove("hidden");
        nextBtn.textContent = `Đổi cao trào (${appState.dualActiveCandIdx + 1}/${cands.length})`;
      } else {
        nextBtn.classList.add("hidden");
      }
    }

    setText("dual-beat-info", formatDualBeatSummary());
    pcSyncUserTemplatesAndGallery();
    renderDualPreviewFrame(appState.dualCurrentTimeSec);
  }

  function resolvePcSelectedDualDurationSec() {
    const hw = window.BeatCutDualHW;
    const hasMusic = Boolean(appState.musicAudioBuffer);
    const audioDur = appState.musicAudioBuffer ? appState.musicAudioBuffer.duration : 0;
    const mode = appState.dualDurationMode;

    if (mode === "auto" || mode === "full") {
      if (!hasMusic) return 20.0;
      if (mode === "full") {
        return Number(Math.max(1.0, Math.min(60.0, audioDur)).toFixed(1));
      }
      return hw?.resolveSmartDualDuration ? hw.resolveSmartDualDuration(audioDur).clipDurationSec : (audioDur < 30 ? Number(audioDur.toFixed(1)) : 20.0);
    }
    if (mode === "custom") {
      const maxAllowed = hasMusic ? Math.min(60.0, Math.max(1.0, audioDur)) : 60.0;
      return Number(Math.max(1.0, Math.min(maxAllowed, appState.dualCustomDurationSec)).toFixed(1));
    }
    const fixed = Number(mode);
    const base = Number.isFinite(fixed) && fixed > 0 ? fixed : 20.0;
    if (hasMusic && audioDur > 0 && audioDur < base) {
      return Number(Math.max(1.0, audioDur).toFixed(1));
    }
    return base;
  }

  function syncPcDurationBarUI() {
    const hasMusic = Boolean(appState.musicAudioBuffer);
    const audioDur = appState.musicAudioBuffer ? appState.musicAudioBuffer.duration : 0;
    const isShort = hasMusic && audioDur > 0 && audioDur < 30.0;

    const fullBtn = $("btn-dur-full");
    if (fullBtn) {
      if (isShort) {
        fullBtn.classList.remove("hidden");
        fullBtn.textContent = `Hết bài (${audioDur.toFixed(1)}s)`;
      } else {
        fullBtn.classList.add("hidden");
      }
    }

    document.querySelectorAll("#dual-duration-bar button[data-dur]").forEach((btn) => {
      const val = btn.dataset.dur;
      if (val === "15" || val === "20" || val === "25" || val === "30") {
        const presetSec = Number(val);
        const hidePreset = isShort && presetSec > audioDur + 0.05;
        btn.classList.toggle("hidden", hidePreset);
      }
      const isActive =
        val === appState.dualDurationMode ||
        (appState.dualDurationMode === "auto" && ((isShort && val === "full") || (!isShort && val === "20")));
      btn.classList.toggle("active", isActive);
    });

    const customWrap = $("dual-custom-duration-wrap");
    const customInput = $("dual-custom-duration");
    const customVal = $("dual-custom-duration-val");
    const badge = $("dual-duration-badge");
    const isCustom = appState.dualDurationMode === "custom";
    if (customWrap) customWrap.classList.toggle("hidden", !isCustom);
    if (customInput) {
      const maxCustom = hasMusic ? Math.min(60, Math.max(3, Number(audioDur.toFixed(1)))) : 60;
      customInput.max = String(maxCustom);
      const clamped = Math.max(3, Math.min(maxCustom, appState.dualCustomDurationSec));
      customInput.value = String(clamped);
      if (customVal) customVal.textContent = `${clamped.toFixed(1)}s`;
    }
    if (badge) badge.textContent = `${appState.dualDurationSec.toFixed(1)}s`;
  }

  function recomputeDualBeats() {
    const hw = window.BeatCutDualHW;
    const audioDur = appState.musicAudioBuffer ? appState.musicAudioBuffer.duration : 20;
    const dur = resolvePcSelectedDualDurationSec();
    appState.dualDurationSec = dur;
    syncPcDurationBarUI();

    const seek = $("dual-seek-bar");
    seek.max = String(dur);
    if (appState.dualCurrentTimeSec > dur) appState.dualCurrentTimeSec = 0;

    const dropSlider = $("dual-drop-time");
    dropSlider.max = String(Math.max(1, dur - 0.5).toFixed(1));
    const startSlider = $("dual-music-start");
    startSlider.max = appState.musicAudioBuffer ? String(Math.max(0, audioDur - 1.0).toFixed(1)) : "0";

    if (hw && appState.musicAudioBuffer && hw.analyzeFullTrackForDualPhoto) {
      const mono = hw.audioBufferToMono(appState.musicAudioBuffer);
      const analysis = hw.analyzeFullTrackForDualPhoto(mono, appState.musicAudioBuffer.sampleRate, dur);
      appState.dualFullAnalysis = analysis;
      appState.dualActiveCandIdx = 0;
      const startMode = $("dual-music-mode").value;
      if (appState.dualMusicLockMode === "manual") {
        applyDualWindowFromOffset(appState.dualMusicStartOffset);
      } else if (startMode === "auto_drop") {
        const c0 = analysis.dropCandidates[0];
        const useOffset =
          appState.musicAudioBuffer.duration < 30.0 && appState.dualDurationMode === "full"
            ? 0
            : c0.musicStartOffset;
        applyDualWindowFromOffset(useOffset, c0.globalDropTime);
      } else {
        applyDualWindowFromOffset(0);
      }
      if ($("dual-ai-enabled")?.checked && $("dual-ai-key")?.value?.trim()) {
        void runAiMusicDirectorScan(true);
      } else if ($("dual-ai-status")) {
        $("dual-ai-status").textContent = "Offline Quantized Grid";
      }
      runPcAutoDirector();
    } else {
      appState.dualFullAnalysis = null;
      appState.dualTelemetry = null;
      appState.dualRecipe = null;
      appState.dualActiveCandIdx = 0;
      applyDualWindowFromOffset(0);
      runPcAutoDirector();
    }
  }

  function getPcFxToggles() {
    return {
      lightLeak: Boolean($("fx-light-leak")?.checked ?? true),
      dust: Boolean($("fx-dust")?.checked ?? true),
      caption: Boolean($("fx-caption")?.checked ?? true),
    };
  }

  function getPcPhotoCount() {
    return (appState.topBitmap ? 1 : 0) + (appState.bottomBitmap ? 1 : 0) + appState.extraBitmaps.length;
  }

  function syncPcVibeTilesUI(activeVibeId, autoSuggestedId) {
    void activeVibeId;
    void autoSuggestedId;
  }

  function buildPcFallbackTelemetry() {
    return {
      bpm: appState.dualBpm || 124,
      introDuration: appState.dualDropTime || 6.0,
      dropTime: appState.dualDropTime || 6.0,
      clipDurationSec: appState.dualDurationSec || 20.0,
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

  function applyPcRecipeToControls(recipe, telemetryText, autoSuggestedId) {
    appState.dualRecipe = recipe;
    setText("template-match-summary", recipe.label);
    const trSel = $("dual-transition-style");
    if (trSel && Array.from(trSel.options).some((o) => o.value === recipe.transitionStyle)) {
      trSel.value = recipe.transitionStyle;
    }
    const colSel = $("dual-color-filter");
    if (colSel && Array.from(colSel.options).some((o) => o.value === recipe.photo1Filter)) {
      colSel.value = recipe.photo1Filter;
    }
    if ($("dual-vignette")) $("dual-vignette").checked = Boolean(recipe.overlays?.vignette ?? true);
    if ($("dual-p2-clean")) $("dual-p2-clean").checked = recipe.photo2Filter === "original";
    void telemetryText;
    void autoSuggestedId;
  }

  function runPcAutoDirector() {
    const hw = window.BeatCutDualHW;
    const choice = $("dual-archetype")?.value || "auto";
    if (!hw?.buildArchetypeRecipe) return;
    if (!hw?.analyzeMusicTelemetry || !hw?.chooseAutoEditRecipe || !appState.musicAudioBuffer || !appState.dualFullAnalysis) {
      appState.dualTelemetry = null;
      const baseTel = buildPcFallbackTelemetry();
      const fallbackVibe = choice === "auto" ? "radial_rgb_drop" : choice;
      const recipe = hw.buildArchetypeRecipe(fallbackVibe, baseTel);
      applyPcRecipeToControls(recipe, "Mặc định", null);
      renderDualPreviewFrame(appState.dualCurrentTimeSec);
      return;
    }
    const analysis = {
      ...appState.dualFullAnalysis,
      dropTime: appState.dualDropTime,
      bpm: appState.dualBpm,
      musicStartOffset: appState.dualMusicStartOffset,
      kickTimes: appState.dualKickTimes,
    };
    const mono = hw.audioBufferToMono(appState.musicAudioBuffer);
    const tel = hw.analyzeMusicTelemetry(mono, appState.musicAudioBuffer.sampleRate, analysis);
    appState.dualTelemetry = tel;
    const pCount = Math.max(1, getPcPhotoCount() || 2);
    const autoProposal = hw.chooseAutoEditRecipe(tel, pCount, "auto");
    const recipe = choice === "auto" ? autoProposal : hw.chooseAutoEditRecipe(tel, pCount, choice);
    if (tel) {
      appState.dualTelemetry = tel;
    }
    pcSyncUserTemplatesAndGallery();
    renderDualPreviewFrame(appState.dualCurrentTimeSec);
  }

  function renderPcCaptionList() {
    const box = $("caption-list");
    if (!box) return;
    box.innerHTML = "";
    appState.dualCaptions.forEach((cue, idx) => {
      const row = document.createElement("div");
      row.className = "caption-row";
      const stIn = document.createElement("input");
      stIn.type = "number";
      stIn.step = "0.1";
      stIn.value = Number(cue.start || 0).toFixed(1);
      stIn.addEventListener("change", () => {
        const val = Math.max(0, Math.min(appState.dualDurationSec - 0.1, Number(stIn.value) || 0));
        appState.dualCaptions[idx].start = val;
        if (appState.dualCaptions[idx].end <= val + 0.1) {
          appState.dualCaptions[idx].end = Math.min(appState.dualDurationSec, val + 1.5);
        }
        appState.captionRenderer?.invalidate();
        renderDualPreviewFrame();
      });
      const l1In = document.createElement("input");
      l1In.type = "text";
      l1In.value = cue.line1 || "";
      l1In.addEventListener("input", () => {
        appState.dualCaptions[idx].line1 = l1In.value;
        appState.captionRenderer?.invalidate();
        renderDualPreviewFrame();
      });
      const l2In = document.createElement("input");
      l2In.type = "text";
      l2In.value = cue.line2 || "";
      l2In.addEventListener("input", () => {
        appState.dualCaptions[idx].line2 = l2In.value;
        appState.captionRenderer?.invalidate();
        renderDualPreviewFrame();
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "btn btn-ghost btn-xs";
      del.textContent = "×";
      del.addEventListener("click", () => {
        appState.dualCaptions.splice(idx, 1);
        appState.captionRenderer?.invalidate();
        renderPcCaptionList();
        renderDualPreviewFrame();
      });
      row.append(stIn, l1In, l2In, del);
      box.appendChild(row);
    });
  }

  function applyPcCaptionsFromTextarea() {
    const hw = window.BeatCutDualHW;
    const raw = $("caption-input")?.value || "";
    if (!raw.trim() || !hw?.buildCaptionCues) {
      appState.dualCaptions = [];
      appState.captionRenderer?.invalidate();
      renderPcCaptionList();
      renderDualPreviewFrame();
      return;
    }
    const anchors = appState.dualKickTimes.length > 0 ? appState.dualKickTimes : appState.dualPhoto2BeatTimes;
    appState.dualCaptions = hw.buildCaptionCues(raw, {
      clipStartSec: appState.dualMusicStartOffset,
      clipDur: appState.dualDurationSec,
      anchorTimes: anchors,
      caseMode: $("caption-case")?.value || "upper_no_accent",
    });
    appState.captionRenderer?.invalidate();
    renderPcCaptionList();
    renderDualPreviewFrame();
    showToast(`Đã tạo ${appState.dualCaptions.length} đoạn Cap 2 dòng!`);
  }

  async function runAiMusicDirectorScan(silent = false) {
    const hw = window.BeatCutDualHW;
    const statusEl = $("dual-ai-status");
    if (!hw?.analyzeMusicWithGemini || !appState.musicAudioBuffer) {
      if (!silent) showToast("Hãy nạp nhạc trước khi quét AI!", true);
      return;
    }
    const apiKey = ($("dual-ai-key")?.value || "").trim();
    if (!apiKey) {
      if (statusEl) statusEl.textContent = "Offline Quantized Grid";
      if (!silent) showToast("Chưa nhập Gemini API Key — đang dùng Offline Quantized Grid.");
      return;
    }
    if (statusEl) statusEl.textContent = "Đang phân tích AI Gemini...";
    try {
      const mono = hw.audioBufferToMono(appState.musicAudioBuffer);
      const aiDir = await hw.analyzeMusicWithGemini(mono, appState.musicAudioBuffer.sampleRate, appState.dualDurationSec, apiKey);
      if (appState.dualFullAnalysis) {
        appState.dualFullAnalysis.aiDirection = aiDir;
        if (statusEl) statusEl.textContent = `AI Gemini Active (${aiDir.bpm} BPM)`;
        const targetStart = appState.dualMusicLockMode === "manual"
          ? appState.dualMusicStartOffset
          : aiDir.bestClipStartSec;
        applyDualWindowFromOffset(targetStart, aiDir.exactDropImpactSec);
        if (!silent) showToast(`AI Gemini đã khóa nhịp Drop: ${aiDir.energyProfile}`);
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = "Offline Quantized Grid";
      if (!silent) showToast(`AI fallback Offline: ${err?.message || err}`, true);
    }
  }

  function renderDualPreviewFrame(tSec) {
    if (!appState.splitGpu || !window.BeatCutDualHW) return;
    const hw = window.BeatCutDualHW;
    const t = tSec !== undefined ? tSec : appState.dualCurrentTimeSec;
    appState.dualCurrentTimeSec = t;
    const fx = getPcFxToggles();
    const timeline = hw.buildDualPhotoTimeline({
      durationSec: appState.dualDurationSec,
      dropTime: appState.dualDropTime,
      beatTimes: appState.dualBeatTimes,
      photo1KeyTimes: appState.dualPhoto1KeyTimes,
      photo2BeatTimes: appState.dualPhoto2BeatTimes,
      motionGridTimes: appState.dualPhoto1KeyTimes,
      kickTimes: appState.dualKickTimes,
      bpm: appState.dualBpm,
      pulseStrength: $("dual-pulse-strength")?.value || "medium",
      flashIntensity: appState.dualFlashPercent / 19,
      photo2KeepOriginalColor: Boolean($("dual-p2-clean")?.checked ?? true),
      photo2SmoothTilt: Boolean($("dual-p2-tilt")?.checked ?? true),
      vignetteEnabled: Boolean($("dual-vignette")?.checked ?? true),
      transitionStyle: $("dual-transition-style")?.value || "double_flash",
      photo1MotionStrength: $("dual-p1-motion")?.value || "medium",
      recipe: appState.dualRecipe || undefined,
      photoCount: Math.max(1, getPcPhotoCount() || 2),
      stutterTimes: appState.dualTelemetry?.stutterTimes,
      fxToggles: fx,
    });
    const evaluated = appState.timelineStore && hw.evaluateProjectAt
      ? hw.evaluateProjectAt(appState.timelineStore.getProject(), t)
      : null;
    const fs = evaluated ? evaluated.frameState : hw.evaluateDualPhotoFrame(timeline, t);
    const activeCaptions = evaluated?.captions?.length ? evaluated.captions : appState.dualCaptions;
    if (appState.captionRenderer && appState.splitGpu.setCaptionCanvas) {
      if (activeCaptions.length > 0 && fx.caption) {
        if (appState.captionRenderer.draw(activeCaptions, t, true)) {
          appState.splitGpu.setCaptionCanvas(appState.captionRenderer.canvas);
        }
      } else {
        appState.splitGpu.setCaptionCanvas(null);
      }
    }
    const effTopXf = appState.topBitmap ? appState.topTransform : appState.bottomTransform;
    const effBotXf = appState.bottomBitmap ? appState.bottomTransform : appState.topTransform;
    const gpuPreset = evaluated ? evaluated.colorFilter : toGpuPreset($("dual-color-filter").value);
    const filterDec = getLiveFilterDecision(true);
    const dualCanvas = $("dual-preview-canvas");
    if (dualCanvas) {
      dualCanvas.style.filter = "none";
      dualCanvas.dataset.bakedPreview = filterDec.isBakedPreview ? "1" : "0";
      dualCanvas.dataset.shaderFilterIntensity = String(filterDec.effectiveIntensity);
    }
    appState.splitGpu.renderFrame({
      topTransform: effTopXf,
      bottomTransform: effBotXf,
      frameState: fs,
      preset: gpuPreset,
      intensity: evaluated ? evaluated.colorIntensity : filterDec.effectiveIntensity,
      bypassColor: !filterDec.shaderFilterAllowed,
    });
    if (appState.activeMode === "dual" && appState.activeTab !== "preview") {
      const fMmSs = (sec) => {
        const s = Math.max(0, Math.floor(sec || 0));
        return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
      };
      $("timecode-display").textContent = `${fMmSs(t)} / ${fMmSs(appState.dualDurationSec)}`;
      $("dual-seek-bar").value = String(t);
      drawDualKeyframeTimeline();
    }
    const isPhoto1 = t < appState.dualDropTime;
    $("btn-focus-photo-1")?.classList.toggle("active", isPhoto1);
    $("btn-focus-photo-2")?.classList.toggle("active", !isPhoto1);
  }

  function focusDualPhoto(slot) {
    stopDualPreview();
    const dur = Math.max(1.0, appState.dualDurationSec);
    const cutT = Math.max(0.4, Math.min(dur - 0.3, appState.dualDropTime));
    const t = slot === 1
      ? Math.max(0.38, Math.min(cutT * 0.5, cutT - 0.08))
      : Math.min(Math.max(0.5, dur - 0.45), cutT + 0.25);
    renderDualPreviewFrame(t);
  }

  function stopDualPreview() {
    const dp = appState.dualPlay;
    if (!dp) return;
    cancelAnimationFrame(dp.rafId);
    try {
      if (dp.source) dp.source.stop();
    } catch (_) {}
    if (dp.ctx) dp.ctx.close().catch(() => {});
    appState.dualPlay = null;
    $("btn-dual-play").innerHTML = "&#9654; Xem trước 60fps";
  }

  function startDualPreview() {
    if (appState.dualPlay) {
      stopDualPreview();
      return;
    }
    if (!appState.topBitmap && !appState.bottomBitmap) {
      showToast("Hãy chọn ít nhất 1 ảnh (hoặc đủ 2 ảnh) trước!", true);
      return;
    }
    switchStageTab("source");
    const startOffset = appState.dualCurrentTimeSec >= appState.dualDurationSec - 0.1 ? 0 : appState.dualCurrentTimeSec;
    let ctx = null;
    let source = null;
    if (appState.musicAudioBuffer) {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        ctx = new AudioCtx();
        source = ctx.createBufferSource();
        source.buffer = appState.musicAudioBuffer;
        source.loop = true;
        const gain = ctx.createGain();
        const targetVol = Math.min(1.5, Number($("dual-vol-music").value) / 100);
        gain.gain.setValueAtTime(0, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(targetVol, ctx.currentTime + 0.04);
        source.connect(gain);
        gain.connect(ctx.destination);
        const audioDur = Math.max(0.1, appState.musicAudioBuffer.duration);
        source.start(0, (appState.dualMusicStartOffset + startOffset) % audioDur);
      } catch (_) {}
    }

    $("btn-dual-play").textContent = "|| Tạm dừng";
    const dp = { rafId: 0, ctx, source, startedAtPerf: performance.now(), startOffsetSec: startOffset };
    appState.dualPlay = dp;

    const tick = () => {
      if (!appState.dualPlay) return;
      const cur = dp.startOffsetSec + (performance.now() - dp.startedAtPerf) / 1000;
      if (cur >= appState.dualDurationSec) {
        renderDualPreviewFrame(appState.dualDurationSec);
        stopDualPreview();
        appState.dualCurrentTimeSec = 0;
        renderDualPreviewFrame(0);
        return;
      }
      renderDualPreviewFrame(cur);
      dp.rafId = requestAnimationFrame(tick);
    };
    dp.rafId = requestAnimationFrame(tick);
  }

  function uploadFileWithProgress(file, kind) {
    return new Promise((resolve, reject) => {
      const msgEl = $("progress-msg");
      const pctEl = $("progress-pct");
      const fillEl = $("progress-fill");
      const xhr = new XMLHttpRequest();

      if (kind === "video") {
        const t0 = performance.now();
        if (msgEl) msgEl.textContent = "Đang nạp video... 0%";
        if (pctEl) pctEl.textContent = "0%";
        if (fillEl) fillEl.style.width = "0%";

        const encodedName = encodeURIComponent(file.name || "video.mp4");
        xhr.open("POST", `/api/upload/raw?kind=video&filename=${encodedName}`, true);
        xhr.setRequestHeader("X-Session-ID", appState.sessionId);
        xhr.setRequestHeader("X-Filename", encodedName);
        xhr.setRequestHeader("Content-Type", "application/octet-stream");

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable && evt.total > 0) {
            const pct = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
            if (msgEl) msgEl.textContent = `Đang nạp video... ${pct}%`;
            if (pctEl) pctEl.textContent = `${pct}%`;
            if (fillEl) fillEl.style.width = `${pct}%`;
          }
        };

        xhr.onload = () => {
          let data = {};
          try {
            data = JSON.parse(xhr.responseText || "{}");
          } catch (_) {}
          if (xhr.status === 401) $("pin-modal")?.classList.remove("hidden");
          if (xhr.status >= 200 && xhr.status < 300) {
            const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1);
            const readyMsg = data.proxy_pending
              ? `Sẵn sàng (${elapsedSec}s) · Đang tối ưu xem trước nền...`
              : `Sẵn sàng (${elapsedSec}s)`;
            if (msgEl) msgEl.textContent = readyMsg;
            if (pctEl) pctEl.textContent = "100%";
            if (fillEl) fillEl.style.width = "100%";
            data._elapsedSec = elapsedSec;
            resolve(data);
          } else {
            if (msgEl) msgEl.textContent = "Lỗi nạp video";
            if (pctEl) pctEl.textContent = "0%";
            if (fillEl) fillEl.style.width = "0%";
            reject(new Error(data.detail || `Lỗi upload HTTP ${xhr.status}`));
          }
        };
        xhr.onerror = () => {
          if (msgEl) msgEl.textContent = "Mất kết nối mạng khi nạp video.";
          if (pctEl) pctEl.textContent = "0%";
          if (fillEl) fillEl.style.width = "0%";
          reject(new Error("Mất kết nối mạng khi tải file lên."));
        };
        xhr.send(file);
        return;
      }

      const fd = new FormData();
      if (kind === "audio") {
        fd.append("file", file);
        fd.append("track_index", "auto");
      } else {
        fd.append("kind", kind);
        fd.append("file", file);
      }

      xhr.open("POST", kind === "audio" ? "/api/extract-audio" : "/api/upload", true);
      xhr.setRequestHeader("X-Session-ID", appState.sessionId);

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          const pct = Math.round((evt.loaded / evt.total) * 100);
          if (msgEl) msgEl.textContent = `Đang tải lên ${file.name} (${pct}%)...`;
          if (pctEl) pctEl.textContent = `${pct}%`;
          if (fillEl) fillEl.style.width = `${pct}%`;
        }
      };

      xhr.onload = () => {
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || "{}");
        } catch (_) {}
        if (xhr.status === 401) $("pin-modal")?.classList.remove("hidden");
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error(data.detail || `Lỗi upload HTTP ${xhr.status}`));
      };
      xhr.onerror = () => reject(new Error("Mất kết nối mạng khi tải file lên."));
      xhr.send(fd);
    });
  }

  async function applyExtractedAudioToDualTab(mediaUrl, displayName, rawLocalFile = null) {
    const hw = window.BeatCutDualHW;
    if (!hw) return;
    try {
      let cleanArrayBuf = null;
      if (mediaUrl) {
        const wavResp = await fetch(mediaUrl, {
          headers: { "X-Session-ID": appState.sessionId },
        });
        if (!wavResp.ok) {
          throw new Error(`Không tải được WAV đã tách (${wavResp.status}).`);
        }
        cleanArrayBuf = await wavResp.arrayBuffer();
      } else if (rawLocalFile) {
        cleanArrayBuf = await rawLocalFile.arrayBuffer();
      }
      if (!cleanArrayBuf) return;

      appState.musicRawBuffer = cleanArrayBuf.slice(0);
      appState.musicFilename = displayName;
      appState.musicMimeType = "audio/wav";
      const wavFile = new File([cleanArrayBuf.slice(0)], displayName.endsWith(".wav") ? displayName : `${displayName}.wav`, {
        type: "audio/wav",
      });
      appState.musicAudioBuffer = await hw.decodeAudioFromFile(wavFile);
      const dur = appState.musicAudioBuffer ? appState.musicAudioBuffer.duration : 20.0;
      const smart = hw.resolveSmartDualDuration
        ? hw.resolveSmartDualDuration(dur)
        : dur < 30.0
          ? { mode: "full", clipDurationSec: Number(dur.toFixed(1)), forceStartZero: true }
          : { mode: "20", clipDurationSec: 20.0, forceStartZero: false };
      appState.dualDurationMode = smart.mode;
      appState.dualCustomDurationSec = smart.clipDurationSec;
      $("btn-save-vault").classList.remove("hidden");
      $("btn-dual-save-vault").classList.remove("hidden");
      $("dual-audio-dropzone").classList.add("loaded");
      $("dual-audio-label").textContent = displayName;
      $("dual-audio-meta").textContent =
        dur < 30.0
          ? `Hết bài ${dur.toFixed(1)}s (<30s) · Tự chạy từ 0:00`
          : `Dài ${dur.toFixed(1)}s · Mặc định 20s + dạo trước Drop`;
      savePcSettings();
      recomputeDualBeats();
    } catch (err) {
      showToast(`Lưu ý Tab 2 giải mã nhạc: ${err.message}`, true);
    }
  }

  function renderPcAudioTrackPills() {
    const indices = Array.isArray(appState.audioAudibleIndices) ? appState.audioAudibleIndices : [];
    const show = indices.length >= 2 && Boolean(appState.audioSourceMediaId);
    for (const cid of ["dual-audio-track-pills", "audio-track-pills"]) {
      const box = $(cid);
      if (!box) continue;
      box.innerHTML = "";
      box.classList.toggle("hidden", !show);
      if (!show) continue;
      for (const idx of indices) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `track-pill${appState.selectedAudioTrack === idx ? " active" : ""}`;
        btn.textContent = `Track ${idx + 1}`;
        btn.addEventListener("click", () => void switchPcAudioTrack(idx));
        box.appendChild(btn);
      }
      const mixBtn = document.createElement("button");
      mixBtn.type = "button";
      mixBtn.className = `track-pill${appState.selectedAudioTrack === "mix" ? " active" : ""}`;
      mixBtn.textContent = "Gộp";
      mixBtn.addEventListener("click", () => void switchPcAudioTrack("mix"));
      box.appendChild(mixBtn);
    }
  }

  async function applyServerAudioResponse(data, fallbackDisplayName = "") {
    appState.audioId = data.media_id;
    appState.audioUrl = data.media_url;
    appState.audioSourceMediaId = data.source_media_id || appState.audioSourceMediaId || null;
    appState.audioTracks = Array.isArray(data.audio_tracks) ? data.audio_tracks : [];
    appState.audioAudibleIndices = Array.isArray(data.audible_track_indices) ? data.audible_track_indices : [];
    appState.selectedAudioTrack =
      data.selected_track_index === "mix" ? "mix" : Number(data.selected_track_index ?? 0);
    appState.musicScan = data.music_scan || null;
    appState.dualMusicLockMode = "auto";
    appState.hlMusicLockMode = "auto";
    syncPcMusicLockBadgesUI();
    if (appState.musicScan) {
      updateMusicStartFromMode();
      $("music-scan-box").classList.remove("hidden");
      drawMusicScanner();
    }
    const displayName = data.filename || fallbackDisplayName || "audio.wav";
    $("audio-dropzone").classList.add("loaded");
    $("audio-label").textContent = displayName;
    const trackNote =
      appState.audioTracks.length > 1
        ? ` · ${appState.selectedAudioTrack === "mix" ? "Gộp" : `Track ${Number(appState.selectedAudioTrack) + 1}`}`
        : "";
    $("audio-meta").textContent = data.extracted_from_video
      ? `Đã tách WAV 48kHz${trackNote} • ${Number(data.info.duration_sec).toFixed(1)}s`
      : `Thời lượng: ${Number(data.info.duration_sec).toFixed(1)}s${trackNote}`;
    renderPcAudioTrackPills();
    await applyExtractedAudioToDualTab(data.media_url, displayName);
  }

  async function switchPcAudioTrack(trackChoice) {
    if (!appState.audioSourceMediaId) return;
    try {
      setStatus("progress", trackChoice === "mix" ? "Đang gộp các track..." : `Đang tách Track ${Number(trackChoice) + 1}...`);
      const fd = new FormData();
      fd.append("source_media_id", appState.audioSourceMediaId);
      fd.append("track_index", String(trackChoice));
      const resp = await fetch("/api/extract-audio", {
        method: "POST",
        headers: { "X-Session-ID": appState.sessionId },
        body: fd,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.detail || "Không thể chuyển track âm thanh.");
      await applyServerAudioResponse(data);
      setStatus("ready", "Sẵn sàng");
      showToast(trackChoice === "mix" ? "Đã gộp các track âm thanh!" : `Đã chuyển sang Track ${Number(trackChoice) + 1}`);
    } catch (err) {
      setStatus("error", "Lỗi đổi track");
      showToast(err.message || String(err), true);
    }
  }

  function applyVideoUploadResponse(data, fallbackName = "", elapsedSec = null) {
    const info = data.info || {};
    appState.videoId = data.media_id;
    appState.videoUrl = data.media_url;
    const rawFps = Number(info.fps);
    appState.videoFps = rawFps > 0 && rawFps <= 240 ? rawFps : 60;
    appState.videoDuration = Number(info.duration_sec) || 10;
    const dz = $("video-dropzone");
    const lbl = $("video-label");
    const meta = $("video-meta");
    const displayName = data.filename || fallbackName || "video.mp4";
    if (dz) dz.classList.add("loaded");
    if (lbl) lbl.textContent = displayName;
    const proxyTag = data.proxy_generated
      ? " • Proxy H.264"
      : data.proxy_pending
        ? " • Đang tối ưu xem trước nền..."
        : "";
    if (meta) {
      meta.textContent = `${info.width || 0}x${info.height || 0} @ ${appState.videoFps.toFixed(1)}fps (${appState.videoDuration.toFixed(1)}s${proxyTag})`;
    }
    const elapsedText = elapsedSec !== null ? ` (${elapsedSec}s)` : "";
    const readyMsg = data.proxy_pending
      ? `Sẵn sàng${elapsedText} · Đang tối ưu xem trước nền...`
      : `Sẵn sàng${elapsedText}`;
    const msgEl = $("progress-msg");
    const pctEl = $("progress-pct");
    const fillEl = $("progress-fill");
    if (msgEl) msgEl.textContent = readyMsg;
    if (pctEl) pctEl.textContent = "100%";
    if (fillEl) fillEl.style.width = "100%";
    window.BeatCutTimeline?.setCutMap({ durationSec: appState.videoDuration, keep: [], bad: [] });
    switchStageTab("source", { forceReload: true, autoPlay: false });
    showToast(`Đã nạp video: ${displayName}`);
  }

  async function uploadLocalVideoPath(localPath) {
    const t0 = performance.now();
    const msgEl = $("progress-msg");
    const pctEl = $("progress-pct");
    const fillEl = $("progress-fill");
    if (msgEl) msgEl.textContent = "Đang nạp video... 0%";
    if (pctEl) pctEl.textContent = "0%";
    if (fillEl) fillEl.style.width = "0%";

    try {
      const resp = await fetch("/api/upload/local-path", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Session-ID": appState.sessionId,
        },
        body: JSON.stringify({ path: localPath, kind: "video" }),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 401) $("pin-modal")?.classList.remove("hidden");
      if (!resp.ok) throw new Error(data.detail || `Lỗi nạp file cục bộ HTTP ${resp.status}`);
      const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1);
      const baseName = String(localPath).split(/[\\/]/).pop() || "video.mp4";
      applyVideoUploadResponse(data, baseName, elapsedSec);
    } catch (err) {
      if (msgEl) msgEl.textContent = "Lỗi nạp video";
      if (pctEl) pctEl.textContent = "0%";
      if (fillEl) fillEl.style.width = "0%";
      throw err;
    }
  }

  async function uploadFile(file, kind) {
    const data = await uploadFileWithProgress(file, kind);

    if (kind === "video") {
      applyVideoUploadResponse(data, file.name, data._elapsedSec || null);
      return;
    }
    const msgEl = $("progress-msg");
    const pctEl = $("progress-pct");
    const fillEl = $("progress-fill");
    if (msgEl) msgEl.textContent = "Tải lên hoàn tất!";
    if (pctEl) pctEl.textContent = "100%";
    if (fillEl) fillEl.style.width = "100%";
    await applyServerAudioResponse(data, file.name);
    showToast(
      data.extracted_from_video
        ? `Đã tách nhạc từ video: ${data.filename}`
        : `Đã nạp nhạc: ${data.filename}`
    );
  }

  async function refreshVaultUI() {
    const hw = window.BeatCutDualHW;
    if (!hw || !hw.listFavoriteTracks) return;
    let list = [];
    try {
      list = await hw.listFavoriteTracks();
    } catch (_) {
      list = [];
    }
    const renderInto = (containerId) => {
      const box = $(containerId);
      box.innerHTML = "";
      if (!list.length) {
        const span = document.createElement("span");
        span.className = "dz-meta";
        span.textContent = "Chưa có bài nào trong Kho.";
        box.appendChild(span);
        return;
      }
      for (const item of list) {
        const chip = document.createElement("div");
        chip.className = "vault-chip";
        const pick = document.createElement("button");
        pick.type = "button";
        pick.className = "vault-chip-pick";
        pick.textContent = `${item.name} (${item.durationSec.toFixed(0)}s)`;
        pick.addEventListener("click", async () => {
          try {
            const rec = await hw.getFavoriteTrack(item.id);
            if (!rec) {
              showToast("Không tìm thấy file nhạc trong Kho.", true);
              return;
            }
            const file = new File([rec.buffer.slice(0)], rec.name, { type: rec.mimeType || "audio/mpeg" });
            await uploadFile(file, "audio");
            showToast(`Đã chọn "${rec.name}" từ Kho nhạc tủ!`);
          } catch (err) {
            showToast(err.message, true);
          }
        });
        const del = document.createElement("button");
        del.type = "button";
        del.className = "vault-chip-del";
        del.textContent = "×";
        del.addEventListener("click", async () => {
          try {
            await hw.deleteFavoriteTrack(item.id);
            await refreshVaultUI();
            showToast(`Đã xóa "${item.name}" khỏi Kho.`);
          } catch (err) {
            showToast(err.message, true);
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

  function setupDropzone(zoneId, inputId, kind) {
    const zone = $(zoneId);
    const input = $(inputId);
    if (!zone || !input) return;
    zone.addEventListener("click", async () => {
      if (kind === "video" && typeof window.pywebview?.api?.pick_local_video === "function") {
        let pickedPath = null;
        try {
          pickedPath = await window.pywebview.api.pick_local_video();
        } catch (_) {
          pickedPath = null;
        }
        if (typeof pickedPath === "string" && pickedPath.trim().length > 0) {
          uploadLocalVideoPath(pickedPath.trim()).catch((e) => showToast(e.message, true));
          return;
        }
      }
      input.click();
    });
    input.addEventListener("change", () => {
      const f = input.files && input.files[0];
      input.value = "";
      if (f) {
        uploadFile(f, kind).catch((e) => showToast(e.message, true));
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

  function updateEmptyStageHint() {
    if (appState.activeTab === "preview" && appState.previewUrl) {
      $("empty-stage").classList.add("hidden");
      return;
    }
    if (appState.activeMode === "highlight") {
      $("empty-stage").classList.toggle("hidden", Boolean(appState.videoUrl));
      $("empty-stage-text").textContent = "Chọn Video Game rồi bấm \"Xử lý Video\" để cắt sạch banner 1.0x";
    } else {
      const hasAny = Boolean(appState.topBitmap || appState.bottomBitmap || appState.extraBitmaps.length > 0);
      $("empty-stage")?.classList.toggle("hidden", hasAny);
      setText("empty-stage-text", "Chọn nhạc và 1–5 ảnh bên trái để xem trước mẫu tự sinh");
    }
  }

  function switchStageTab(tab, opts = {}) {
    const { forceReload = false, autoPlay = false } = opts;
    const video = $("preview-video");
    const dualCanvas = $("dual-preview-canvas");
    appState.activeTab = tab;
    appState.isBakedPreview = tab === "preview";
    if (appState.isBakedPreview) {
      stopHlLiveLoop();
      pauseHlLiveMusic();
      appState.bypassColor = false;
      $("compare-badge")?.classList.add("hidden");
      $("frame-preview-box")?.classList.add("hidden");
      $("hl-live-gl-canvas")?.classList.add("hidden");
      if (video) {
        video.volume = 1;
        video.muted = false;
      }
    }
    $("tab-source").classList.toggle("active", tab === "source");
    $("tab-preview").classList.toggle("active", tab === "preview");

    const showDualLive = appState.activeMode === "dual" && tab === "source";
    dualCanvas.classList.toggle("hidden", !showDualLive);
    video.classList.toggle("hidden", showDualLive);
    $("dual-play-bar")?.classList.toggle("hidden", !showDualLive);
    $("dual-track-wrap")?.classList.toggle("hidden", !showDualLive);
    $("hl-play-bar")?.classList.toggle("hidden", appState.activeMode !== "highlight");
    $("btn-hold-compare").classList.toggle("hidden", appState.activeMode !== "highlight" || appState.isBakedPreview);
    $("compare-hold-zone").classList.toggle(
      "hidden",
      showDualLive || appState.isBakedPreview || !appState.videoUrl
    );

    if (!showDualLive) {
      const targetUrl = tab === "preview" ? appState.previewUrl : appState.videoUrl;
      if (targetUrl) {
        if (forceReload || video.getAttribute("src") !== targetUrl) {
          video.src = targetUrl;
          video.load();
        }
        if (autoPlay) video.play().catch(() => {});
      }
    }
    updateEmptyStageHint();
    applyLiveColorPreview();
    updatePanAndSafeZoneUI();
  }

  function syncPcSettingsScope() {
    const isHL = appState.activeMode === "highlight";
    document.querySelectorAll("#settings-modal [data-settings-scope='photo']").forEach((el) => {
      el.classList.toggle("hidden", isHL);
    });
    document.querySelectorAll("#settings-modal [data-settings-scope='highlight']").forEach((el) => {
      el.classList.toggle("hidden", !isHL);
    });
  }

  function openPcSettingsModal(mode) {
    const modal = $("settings-modal");
    if (!modal) return;
    const isCustomize = mode === "customize";
    modal.dataset.modalMode = isCustomize ? "customize" : "settings";
    $("settings-customize-group")?.classList.toggle("hidden", !isCustomize);
    $("settings-system-group")?.classList.toggle("hidden", isCustomize);
    const title = $("settings-modal-title");
    if (title) title.textContent = isCustomize ? "Tùy chỉnh" : "Cài đặt ứng dụng";
    syncPcSettingsScope();
    modal.classList.remove("hidden");
  }

  function switchPcMode(mode) {
    if (appState.activeMode === mode) return;
    stopDualPreview();
    stopHlLiveLoop();
    pauseHlLiveMusic();
    $("hl-live-gl-canvas")?.classList.add("hidden");
    const video = $("preview-video");
    if (video && !video.paused) video.pause();

    appState.activeMode = mode;
    const shell = document.querySelector(".app-shell");
    const screen = mode === "dual" ? "templates" : mode;
    shell?.setAttribute("data-active-screen", screen);

    const isHL = mode === "highlight";
    const isEd = mode === "editor";
    const isDual = mode === "dual";
    $("pc-tab-highlight")?.classList.toggle("active", isHL);
    $("pc-tab-highlight")?.setAttribute("aria-selected", String(isHL));
    $("pc-tab-editor")?.classList.toggle("active", isEd);
    $("pc-tab-editor")?.setAttribute("aria-selected", String(isEd));
    $("pc-tab-dual")?.classList.toggle("active", isDual);
    $("pc-tab-dual")?.setAttribute("aria-selected", String(isDual));

    $("pc-panel-highlight")?.classList.toggle("hidden", !isHL);
    $("pc-panel-dual")?.classList.toggle("hidden", !isDual);
    $("editor-assets-panel")?.classList.toggle("hidden", !isEd);
    $("editor-inspector-panel")?.classList.toggle("hidden", !isEd);
    $("editor-timeline-panel")?.classList.toggle("hidden", !isEd);
    $("main-transport-bar")?.classList.toggle("hidden", isEd);
    $("dual-stage-cta-group")?.classList.toggle("hidden", isHL);
    $("timeline-dock")?.classList.toggle("hidden", !isHL);
    syncPcSettingsScope();

    if (isEd) pcRenderEditorAll();
    switchStageTab(appState.activeTab === "preview" && appState.previewUrl ? "preview" : "source");
    if (!isHL) renderDualPreviewFrame(appState.dualCurrentTimeSec);
  }

  function revealSaveButtons() {
    $("btn-save-video")?.classList.remove("hidden");
    $("btn-mobile-save")?.classList.remove("hidden");
  }

  async function saveVideoToDevice() {
    const url = appState.downloadUrl || appState.previewUrl;
    if (!url) {
      showToast("Chưa có video Preview MP4 để lưu!", true);
      return;
    }
    const baseName = appState.activeMode === "dual" || appState.activeMode === "editor"
      ? "BeatCut_Studio"
      : "BeatCut_Highlight";
    const cleanName = `${baseName}.mp4`;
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
    showToast(`Đang tải ${cleanName} về máy...`);
  }

  async function syncEditedSegmentsToBackend() {
    const segs = window.BeatCutTimeline.getSegments();
    const hw = window.BeatCutDualHW;
    const split = hw && hw.splitKeepAndBad
      ? hw.splitKeepAndBad(segs)
      : {
          keepSegments: segs.filter((s) => s.keep).map((s) => ({ start: s.start, end: s.end, label: "clean" })),
          badSegments: segs.filter((s) => !s.keep).map((s) => ({ start: s.start, end: s.end, label: "banner" })),
        };
    const keepList = split.keepSegments;
    const badList = split.badSegments;
    $("cnt-keep").textContent = String(keepList.length);
    $("cnt-bad").textContent = String(badList.length);
    const sum = keepList.reduce((acc, k) => acc + Math.max(0, k.end - k.start), 0);
    $("badge-keep-dur").textContent = keepList.length ? `Tổng sạch: ${sum.toFixed(1)}s` : "Tổng sạch: 0.0s";

    if (!appState.videoId || !keepList.length) return;
    try {
      const rawGameVol = Number($("vol-game")?.value) / 100;
      const rawMusicVol = Number($("vol-music")?.value) / 100;
      const safeGameVol = Number.isFinite(rawGameVol) ? rawGameVol : 0.35;
      const safeMusicVol = Number.isFinite(rawMusicVol) ? rawMusicVol : 1.0;
      const res = await apiJson("/api/instant/update-segments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          keep_segments: keepList,
          audio_id: appState.audioId || null,
          project_name: "BeatCut_AnNgay",
          game_volume: safeGameVol,
          music_volume: safeMusicVol,
          music_start_mode: appState.hlMusicLockMode === "manual" ? "manual" : ($("music-start-mode").value || "hype_drop"),
          music_start_sec: Number(appState.musicStartSec || 0),
          aspect_mode: $("aspect-mode").value || "original",
          impact_mode: $("impact-mode").value || "none",
          pan_x: Number($("pan-x").value || 0) / 100,
          color_filter: $("color-filter").value || "none",
          color_intensity: Number($("color-intensity").value) / 100,
          game_audio_offset_ms: Number($("game-offset-ms").value || 0),
        }),
      });
      appState.timeline = res.timeline;
    } catch (err) {
      showToast(err.message, true);
    }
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
          project_name: "BeatCut_AnNgay",
          game_volume: Number($("vol-game").value) / 100,
          music_volume: Number($("vol-music").value) / 100,
          music_start_mode: appState.hlMusicLockMode === "manual" ? "manual" : ($("music-start-mode").value || "hype_drop"),
          music_start_sec: Number(appState.musicStartSec || 0),
          aspect_mode: $("aspect-mode").value || "original",
          impact_mode: $("impact-mode").value || "none",
          pan_x: Number($("pan-x").value || 0) / 100,
          color_filter: $("color-filter").value || "none",
          color_intensity: Number($("color-intensity").value) / 100,
          game_audio_offset_ms: Number($("game-offset-ms").value || 0),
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

  function formatHighlightProgressText(st) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(st.percent || 0))));
    if (st.state === "queued") return "Đang chuẩn bị video...";
    if (st.state === "done") return "Hoàn tất xử lý video!";
    if (st.state === "cancelled") return "Đã hủy quá trình xử lý";
    const sp = String(st.speed || "").trim();
    const eta = st.eta_sec != null && Number.isFinite(Number(st.eta_sec)) ? Math.max(0, Math.round(Number(st.eta_sec))) : null;
    if (sp && eta != null && pct > 0 && pct < 100) {
      return `Đang ghép video... ${pct}% · Tốc độ ${sp} · Còn ~${eta} giây`;
    }
    return `Đang ghép video... ${pct}%`;
  }

  function stopHighlightPolling() {
    if (appState.hlPollTimer) {
      clearInterval(appState.hlPollTimer);
      appState.hlPollTimer = null;
    }
  }

  async function cancelHighlightRender() {
    const jobId = appState.activeHighlightJobId;
    stopHighlightPolling();
    appState.activeHighlightJobId = null;
    const btnPrev = $("btn-preview-highlight");
    const btnHd = $("btn-export-preview");
    const mBtn = $("btn-mobile-export");
    const btnCancel = $("btn-cancel-highlight");
    const lbl = $("hl-btn-label");
    if (btnCancel) btnCancel.classList.add("hidden");
    if (btnPrev) btnPrev.disabled = false;
    if (btnHd) btnHd.disabled = false;
    if (mBtn) mBtn.disabled = false;
    if (lbl) lbl.textContent = "Lưu Video (HD)";
    if (btnPrev) btnPrev.textContent = "Xuất nháp 480p";
    if (mBtn) mBtn.textContent = "Lưu Video Nhẹ";
    $("progress-pct").textContent = "0%";
    $("progress-fill").style.width = "0%";
    $("progress-msg").textContent = "Đã hủy quá trình xử lý";
    if (jobId) {
      await apiJson(`/api/highlight/cancel/${encodeURIComponent(jobId)}`, { method: "POST" }).catch(() => {});
    }
    showToast("Đã hủy quá trình xử lý");
  }

  async function exportPreview(mode = "hd") {
    if (!appState.timeline || !appState.timeline.segments.length) {
      showToast("Chưa quét cắt cảnh, hãy bấm 'Tự cắt cảnh thừa 1.0x' trước!", true);
      return;
    }
    const isPrev = mode === "preview";
    const btnPrev = $("btn-preview-highlight");
    const btn = $("btn-export-preview");
    const mBtn = $("btn-mobile-export");
    const btnCancel = $("btn-cancel-highlight");
    const lbl = $("hl-btn-label");
    const errBox = $("hl-error-box");
    const errMsg = $("hl-error-msg");
    const errPre = $("hl-error-detail-pre");

    stopHighlightPolling();
    if (appState.activeHighlightJobId) {
      const oldId = appState.activeHighlightJobId;
      appState.activeHighlightJobId = null;
      await apiJson(`/api/highlight/cancel/${encodeURIComponent(oldId)}`, { method: "POST" }).catch(() => {});
    }

    // MUST reset to 0% immediately BEFORE calling the render API
    $("progress-pct").textContent = "0%";
    $("progress-fill").style.width = "0%";
    $("progress-msg").textContent = "Đang chuẩn bị video...";
    if (errBox) errBox.classList.add("hidden");
    if (errPre) { errPre.classList.add("hidden"); errPre.textContent = ""; }
    if (btnCancel) btnCancel.classList.remove("hidden");
    if (btnPrev) btnPrev.disabled = true;
    btn.disabled = true;
    mBtn.disabled = true;
    if (isPrev && btnPrev) btnPrev.textContent = "Đang chuẩn bị...";
    if (!isPrev && lbl) lbl.textContent = "Đang chuẩn bị...";
    mBtn.textContent = "Đang xử lý...";

    try {
      const rawGameVol = Number($("vol-game")?.value) / 100;
      const rawMusicVol = Number($("vol-music")?.value) / 100;
      const safeGameVol = Number.isFinite(rawGameVol) ? rawGameVol : 0.35;
      const safeMusicVol = Number.isFinite(rawMusicVol) ? rawMusicVol : 1.0;
      const startRes = await apiJson("/api/highlight/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: isPrev ? "preview" : "hd",
          resolution: isPrev ? "preview_480p" : ($("export-quality") ? $("export-quality").value : "720p_fast"),
          audio_id: appState.audioId || null,
          game_audio_offset_ms: Number($("game-offset-ms").value || 0),
          game_volume: safeGameVol,
          music_volume: safeMusicVol,
          music_start_mode: appState.hlMusicLockMode === "manual" ? "manual" : ($("music-start-mode").value || "hype_drop"),
          music_start_sec: Number(appState.musicStartSec || 0),
          aspect_mode: $("aspect-mode").value || "original",
          impact_mode: $("impact-mode").value || "none",
          pan_x: Number($("pan-x").value || 0) / 100,
          color_filter: $("color-filter").value || "none",
          color_intensity: Number($("color-intensity").value) / 100,
        }),
      });
      const jobId = startRes.job_id;
      appState.activeHighlightJobId = jobId;

      const finalStatus = await new Promise((resolve, reject) => {
        const pollOnce = async () => {
          if (appState.activeHighlightJobId !== jobId) {
            stopHighlightPolling();
            resolve({ state: "cancelled" });
            return;
          }
          try {
            const st = await apiJson(`/api/highlight/status/${encodeURIComponent(jobId)}`);
            if (appState.activeHighlightJobId !== jobId) return;
            const pct = Math.max(0, Math.min(100, Math.round(Number(st.percent || 0))));
            $("progress-pct").textContent = `${pct}%`;
            $("progress-fill").style.width = `${pct}%`;
            $("progress-msg").textContent = formatHighlightProgressText(st);
            if (!isPrev && lbl) lbl.textContent = `Đang ghép... ${pct}%`;
            if (isPrev && btnPrev) btnPrev.textContent = `Đang xuất nháp... ${pct}%`;

            if (st.state === "done" || st.state === "cancelled" || st.state === "error") {
              stopHighlightPolling();
              resolve(st);
            }
          } catch (pollErr) {
            stopHighlightPolling();
            reject(pollErr);
          }
        };
        void pollOnce();
        appState.hlPollTimer = setInterval(() => void pollOnce(), 400);
      });

      if (finalStatus.state === "cancelled") {
        return;
      }
      if (finalStatus.state === "error") {
        const cleanMsg = finalStatus.error_message || "Không thể xử lý video này.";
        if (errMsg) errMsg.textContent = cleanMsg;
        if (errPre) errPre.textContent = finalStatus.error_detail || cleanMsg;
        if (errBox) errBox.classList.remove("hidden");
        throw new Error(cleanMsg);
      }

      appState.previewId = finalStatus.preview_id;
      appState.previewUrl = `${finalStatus.output_url}?t=${Date.now()}`;
      appState.downloadUrl = finalStatus.download_url || `${finalStatus.output_url}?download=1`;
      $("tab-preview").disabled = false;
      $("progress-msg").textContent = isPrev ? "Đã xong bản xem trước nhanh!" : "Hoàn tất lưu video!";
      $("progress-pct").textContent = "100%";
      $("progress-fill").style.width = "100%";
      switchStageTab("preview", { forceReload: true, autoPlay: true });
      revealSaveButtons();
      playExportChime();
      showToast(isPrev ? "Đã xong bản xem trước nhanh 480p!" : "Đã xử lý xong video! Có thể tải về máy.");
    } catch (err) {
      const msg = err.message || "Lỗi xử lý video.";
      $("progress-msg").textContent = `Lỗi: ${msg}`;
      $("progress-pct").textContent = "0%";
      $("progress-fill").style.width = "0%";
      if (errBox && errBox.classList.contains("hidden")) {
        if (errMsg) errMsg.textContent = msg;
        if (errPre) errPre.textContent = String(err.stack || msg);
        errBox.classList.remove("hidden");
      }
      showToast(`Lỗi xử lý video: ${msg}`, true);
    } finally {
      stopHighlightPolling();
      appState.activeHighlightJobId = null;
      if (btnCancel) btnCancel.classList.add("hidden");
      if (btnPrev) { btnPrev.disabled = false; btnPrev.textContent = "Xuất nháp 480p"; }
      btn.disabled = false;
      mBtn.disabled = false;
      if (lbl) lbl.textContent = "Lưu Video (HD)";
      mBtn.textContent = "Lưu Video Nhẹ";
    }
  }

  async function exportDualPhotoPC() {
    const effTopFile = appState.topFile || appState.bottomFile;
    const effBotFile = appState.bottomFile || appState.topFile;
    const effTopBmp = appState.topBitmap || appState.bottomBitmap;
    const effBotBmp = appState.bottomBitmap || appState.topBitmap;
    if (!effTopFile || !effBotFile || !effTopBmp || !effBotBmp) {
      showToast("Hãy chọn ít nhất 1 ảnh trước!", true);
      return;
    }
    const effTopXf = appState.topBitmap ? appState.topTransform : appState.bottomTransform;
    const effBotXf = appState.bottomBitmap ? appState.bottomTransform : appState.topTransform;
    stopDualPreview();
    const btn = $("btn-dual-export");
    const diagEl = $("dual-export-diag");
    if (btn) btn.disabled = true;
    if (diagEl) {
      diagEl.classList.add("hidden");
      diagEl.classList.remove("error");
    }
    if ($("progress-pct")) $("progress-pct").textContent = "0%";
    if ($("progress-fill")) $("progress-fill").style.width = "0%";
    if ($("progress-msg")) $("progress-msg").textContent = "Đang chuẩn bị xuất video...";

    const quality = $("dual-quality").value;
    const pcFilter = $("dual-color-filter").value;
    const gpuFilter = toGpuPreset(pcFilter);
    const intensity = Number($("dual-color-intensity").value) / 100;
    const pulseStrength = $("dual-pulse-strength")?.value || "medium";
    const p2Clean = Boolean($("dual-p2-clean")?.checked ?? true);
    const p2Tilt = Boolean($("dual-p2-tilt")?.checked ?? true);
    const vignetteOn = Boolean($("dual-vignette")?.checked ?? true);
    const transitionStyle = $("dual-transition-style")?.value || "double_flash";
    const p1Motion = $("dual-p1-motion")?.value || "medium";
    const rawMusicVol = Number($("dual-vol-music")?.value) / 100;
    const musicVol = Number.isFinite(rawMusicVol) ? rawMusicVol : 1.0;
    const engineChoice = $("dual-export-engine").value;
    const forceFfmpeg = new URLSearchParams(location.search).get("forceFfmpegDual") === "1";

    let wakeLock = null;
    try {
      if (navigator.wakeLock && navigator.wakeLock.request) {
        wakeLock = await navigator.wakeLock.request("screen").catch(() => null);
      }

      if (appState.audioUrl && !appState.musicAudioBuffer) {
        $("progress-msg").textContent = "Đang giải mã nhạc nền...";
        await applyExtractedAudioToDualTab(appState.audioUrl, appState.musicFilename || "audio.wav");
      }
      const hasExpectedDualMusic = Boolean(
        appState.audioUrl || appState.audioId || appState.musicAudioBuffer || appState.musicRawBuffer
      );
      if (hasExpectedDualMusic && !appState.musicAudioBuffer && !appState.audioId && !appState.musicRawBuffer) {
        throw new Error("Không giải mã được nhạc nền để xuất video. Vui lòng nạp lại file nhạc.");
      }

      let resultData = null;
      const canUseWebCodecs =
        engineChoice === "auto" &&
        !forceFfmpeg &&
        window.BeatCutDualHW?.exportDualPhotoWebCodecs &&
        (!hasExpectedDualMusic || Boolean(appState.musicAudioBuffer));
      if (engineChoice === "auto" && !forceFfmpeg && window.BeatCutDualHW?.exportDualPhotoWebCodecs && !canUseWebCodecs) {
        showToast("Chưa giải mã được nhạc trên trình duyệt, tự chuyển sang FFmpeg PC...");
        $("progress-msg").textContent = "Đang chuyển sang FFmpeg PC cục bộ...";
      }
      if (canUseWebCodecs) {
        try {
          const res = await window.BeatCutDualHW.exportDualPhotoWebCodecs({
            topImage: effTopBmp,
            bottomImage: effBotBmp,
            topTransform: { ...effTopXf },
            bottomTransform: { ...effBotXf },
            musicAudio: appState.musicAudioBuffer,
            musicStartSec: appState.dualMusicStartOffset,
            musicStartMode: appState.dualMusicLockMode,
            musicVolume: musicVol,
            loopShortMusic: true,
            durationSec: appState.dualDurationSec,
            beatTimes: appState.dualBeatTimes,
            photo1KeyTimes: appState.dualPhoto1KeyTimes,
            photo2BeatTimes: appState.dualPhoto2BeatTimes,
            motionGridTimes: appState.dualPhoto1KeyTimes,
            kickTimes: appState.dualKickTimes,
            bpm: appState.dualBpm,
            dropTime: appState.dualDropTime,
            pulseStrength,
            flashIntensity: appState.dualFlashPercent / 19,
            photo2KeepOriginalColor: p2Clean,
            photo2SmoothTilt: p2Tilt,
            vignetteEnabled: vignetteOn,
            transitionStyle,
            photo1MotionStrength: p1Motion,
            quality,
            colorFilter: gpuFilter,
            colorIntensity: intensity,
            customLutContent: appState.customLutContent,
            extraImages: appState.extraBitmaps,
            photoCount: Math.max(1, getPcPhotoCount() || 2),
            recipe: appState.dualRecipe || undefined,
            captions: appState.dualCaptions,
            stutterTimes: appState.dualTelemetry?.stutterTimes,
            fxToggles: getPcFxToggles(),
            studioProject: appState.timelineStore ? appState.timelineStore.getProject() : undefined,
            onProgress: (p) => {
              const pct = Math.min(100, Math.max(0, p.percent));
              $("progress-msg").textContent = p.message;
              $("progress-pct").textContent = `${Math.round(pct)}%`;
              $("progress-fill").style.width = `${pct}%`;
              if ($("dual-btn-prog-fill")) $("dual-btn-prog-fill").style.width = `${pct}%`;
              if ($("dual-btn-label")) $("dual-btn-label").textContent = `Đang xuất 1080p... ${Math.round(pct)}%`;
            },
          });

          if (hasExpectedDualMusic && musicVol > 0.001 && !(Number(res.audioPacketCount || 0) > 0)) {
            throw new Error("WebCodecs xuất thiếu gói âm thanh.");
          }

          const fdSave = new FormData();
          fdSave.append("file", new File([res.blob], "dual_photo_gpu.mp4", { type: "video/mp4" }));
          const saveResp = await fetch("/api/dual-photo/save", {
            method: "POST",
            headers: { "X-Session-ID": appState.sessionId },
            body: fdSave,
          });
          if (!saveResp.ok) {
            const errJ = await saveResp.json().catch(() => ({}));
            throw new Error(errJ.detail || `Lỗi lưu file HTTP ${saveResp.status}`);
          }
          resultData = await saveResp.json();
          diagEl.textContent = `GPU WebCodecs (${res.width}x${res.height}@${res.fps}) · ${res.audioEngineLabel || "AAC"} (${res.audioPacketCount || 0} gói)`;
        } catch (gpuErr) {
          const msg = gpuErr?.message || String(gpuErr);
          showToast(`WebCodecs không dùng được (${msg}), tự chuyển sang FFmpeg PC...`);
          $("progress-msg").textContent = "Đang chuyển sang FFmpeg PC cục bộ...";
        }
      }

      if (!resultData) {
        $("progress-msg").textContent = "Đang render FFmpeg PC 2 Ảnh Theo Nhịp...";
        $("progress-pct").textContent = "10%";
        $("progress-fill").style.width = "10%";
        const fd = new FormData();
        fd.append("top_image", effTopFile);
        fd.append("bottom_image", effBotFile);
        if (appState.musicRawBuffer) {
          fd.append(
            "audio_file",
            new File([appState.musicRawBuffer.slice(0)], appState.musicFilename || "music.mp3", {
              type: appState.musicMimeType || "audio/mpeg",
            })
          );
        } else if (appState.audioId) {
          fd.append("audio_id", appState.audioId);
        }
        fd.append("top_transform", JSON.stringify(effTopXf));
        fd.append("bottom_transform", JSON.stringify(effBotXf));
        fd.append("duration_sec", String(appState.dualDurationSec));
        fd.append("beat_times", JSON.stringify(appState.dualBeatTimes));
        fd.append("photo1_key_times", JSON.stringify(appState.dualPhoto1KeyTimes));
        fd.append("photo2_beat_times", JSON.stringify(appState.dualPhoto2BeatTimes));
        fd.append("kick_times", JSON.stringify(appState.dualKickTimes));
        fd.append("bpm", String(appState.dualBpm || 130));
        fd.append("drop_time", String(appState.dualDropTime));
        fd.append("pulse_strength", pulseStrength);
        fd.append("flash_intensity", String(appState.dualFlashPercent / 19));
        fd.append("photo2_keep_original_color", String(p2Clean));
        fd.append("photo2_smooth_tilt", String(p2Tilt));
        fd.append("vignette_enabled", String(vignetteOn));
        fd.append("transition_style", transitionStyle);
        fd.append("photo1_motion_strength", p1Motion);
        fd.append("quality", quality);
        fd.append("color_filter", pcFilter);
        fd.append("color_intensity", String(intensity));
        fd.append("music_volume", String(musicVol));
        fd.append("music_start_sec", String(appState.dualMusicStartOffset));
        if (appState.dualRecipe) {
          fd.append("recipe_json", JSON.stringify(appState.dualRecipe));
        }
        if (appState.dualCaptions.length > 0 && getPcFxToggles().caption) {
          fd.append("captions_json", JSON.stringify(appState.dualCaptions));
        }

        const expResp = await fetch("/api/dual-photo/export", {
          method: "POST",
          headers: { "X-Session-ID": appState.sessionId },
          body: fd,
        });
        const expJson = await expResp.json().catch(() => ({}));
        if (!expResp.ok) {
          throw new Error(expJson.detail || `Lỗi render FFmpeg PC HTTP ${expResp.status}`);
        }
        resultData = expJson;
        diagEl.textContent = `FFmpeg PC (H.264 yuv420p + AAC 192k) · ${resultData.output_path || "Hoàn tất"}`;
      }

      if (diagEl) diagEl.classList.remove("hidden");
      appState.previewId = resultData.preview_id;
      appState.previewUrl = `${resultData.preview_url}?t=${Date.now()}`;
      appState.downloadUrl = resultData.download_url || `${resultData.preview_url}?download=1`;
    if ($("tab-preview")) $("tab-preview").disabled = false;
    if ($("progress-msg")) $("progress-msg").textContent = "Hoàn tất lưu video!";
    if ($("progress-pct")) $("progress-pct").textContent = "100%";
    if ($("progress-fill")) $("progress-fill").style.width = "100%";
    switchStageTab("preview", { forceReload: true, autoPlay: true });
    revealSaveButtons();
    playExportChime();
    showToast("Đã tạo video xong!");
  } catch (err) {
    const msg = err?.message || String(err);
    if (diagEl) {
      diagEl.textContent = `Lỗi lưu video: ${msg}`;
      diagEl.classList.add("error");
      diagEl.classList.remove("hidden");
    }
    if ($("progress-msg")) $("progress-msg").textContent = msg;
    if ($("progress-pct")) $("progress-pct").textContent = "0%";
    if ($("progress-fill")) $("progress-fill").style.width = "0%";
    showToast(msg, true);
  } finally {
    if (wakeLock) wakeLock.release().catch(() => {});
    if (btn) btn.disabled = false;
    if ($("dual-btn-prog-fill")) $("dual-btn-prog-fill").style.width = "0%";
    if ($("dual-btn-label")) $("dual-btn-label").textContent = "Lưu Video (HD)";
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
      navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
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
    loadPcSettings();
    updatePanAndSafeZoneUI();

    // Initialize WebGL2 PhotoMotionRenderer on #dual-preview-canvas at 540x960 proxy resolution
    const DualRenderer = window.BeatCutDualHW?.PhotoMotionRenderer || window.BeatCutDualHW?.SplitBlurProcessor;
    const proxyW = window.BeatCutDualHW?.PREVIEW_PROXY_WIDTH || 540;
    const proxyH = window.BeatCutDualHW?.PREVIEW_PROXY_HEIGHT || 960;
    if (DualRenderer) {
      try {
        appState.splitGpu = new DualRenderer($("dual-preview-canvas"));
        appState.splitGpu.resize(proxyW, proxyH);
        if (window.BeatCutDualHW?.CaptionRenderer) {
          appState.captionRenderer = new window.BeatCutDualHW.CaptionRenderer(proxyW, proxyH);
        }
      } catch (err) {
        showToast(`Lỗi WebGL2 2 Ảnh: ${err.message}`, true);
      }
    }
    if (window.BeatCutDualHW?.syncUserTemplatesFromPc) {
      appState.userTemplates = window.BeatCutDualHW.loadUserTemplates?.() || [];
      void window.BeatCutDualHW.syncUserTemplatesFromPc().then((merged) => {
        appState.userTemplates = merged;
        pcSyncUserTemplatesAndGallery();
      });
    }

    apiJson("/api/ai/config")
      .then((dsCfg) => {
        if ($("ds-base-url") && dsCfg.baseUrl) $("ds-base-url").value = dsCfg.baseUrl;
        if ($("ds-model") && dsCfg.model) $("ds-model").value = dsCfg.model;
        document.querySelectorAll("#ai-preset-bar button[data-ai-preset]").forEach((b) => {
          const id = b.dataset.aiPreset;
          const m = (dsCfg.model || "").toLowerCase();
          b.classList.toggle(
            "active",
            (id === "flash" && m === "qwen-flash") ||
              (id === "max" && m === "qwen-max") ||
              (id === "max_preview" && m === "qwen-max-preview")
          );
        });
        if ($("ds-status")) {
          $("ds-status").textContent = dsCfg.configured
            ? `Đã cấu hình từ .env.local · ${dsCfg.model}`
            : `Chưa cấu hình Key (Mặc định: ${dsCfg.model || "qwen-flash"})`;
        }
      })
      .catch(() => {});

    if (health.pin_required) $("pin-modal").classList.remove("hidden");
    $("settings-session-info").textContent = `Phiên: ${appState.sessionId} • Giới hạn: ${health.max_upload_mb || 250} MB`;

    const wStatus = await apiJson("/api/watcher/status").catch(() => ({}));
    $("settings-drop-path").textContent = wStatus.drop_dir || "./drop_zone/";
    if ($("watch-toggle")) $("watch-toggle").checked = Boolean(wStatus.enabled);

    // 3-Mode switcher & standalone Sprint 5 controls
    $("pc-tab-highlight")?.addEventListener("click", () => switchPcMode("highlight"));
    $("pc-tab-editor")?.addEventListener("click", () => switchPcMode("editor"));
    $("pc-tab-dual")?.addEventListener("click", () => switchPcMode("dual"));
    $("btn-open-manual-editor")?.addEventListener("click", () => switchPcMode("editor"));

    document.querySelectorAll("#template-category-pills .cat-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        appState.templateCategory = btn.dataset.cat || "all";
        document.querySelectorAll("#template-category-pills .cat-pill").forEach((b) => b.classList.toggle("active", b === btn));
        pcRenderTemplateGallery();
      });
    });

    document.querySelectorAll("#editor-asset-rail .rail-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        appState.activeAssetTab = btn.dataset.assetTab || "media";
        document.querySelectorAll("#editor-asset-rail .rail-btn").forEach((b) => b.classList.toggle("active", b === btn));
        pcRenderEditorAll();
      });
    });

    $("tl-btn-play")?.addEventListener("click", startDualPreview);
    $("tl-btn-undo")?.addEventListener("click", () => appState.timelineStore?.undo());
    $("tl-btn-redo")?.addEventListener("click", () => appState.timelineStore?.redo());
    $("tl-btn-split")?.addEventListener("click", () => {
      if (appState.timelineStore) appState.timelineStore.splitClipAt(appState.timelineStore.getPlayheadSec());
    });
    $("tl-btn-delete")?.addEventListener("click", () => appState.timelineStore?.deleteSelected());
    $("tl-btn-snap")?.addEventListener("click", () => appState.timelineStore?.toggleSnap());
    $("tl-btn-rescan")?.addEventListener("click", () => recomputeDualBeats());
    $("tl-btn-save-template")?.addEventListener("click", () => {
      const inp = $("user-template-name-input");
      if (inp && appState.timelineStore) inp.value = `${appState.timelineStore.getProject().templateName} (Riêng)`;
      $("save-template-modal")?.classList.remove("hidden");
    });
    $("btn-close-save-tpl")?.addEventListener("click", () => $("save-template-modal")?.classList.add("hidden"));
    $("btn-confirm-save-tpl")?.addEventListener("click", () => {
      const hw = window.BeatCutDualHW;
      if (!hw?.extractUserTemplateFromProject || !hw?.saveUserTemplate || !appState.timelineStore) return;
      const name = ($("user-template-name-input")?.value || "").trim() || "Mẫu riêng của tôi";
      const bp = hw.extractUserTemplateFromProject(appState.timelineStore.getProject(), name);
      appState.userTemplates = hw.saveUserTemplate(bp);
      appState.selectedTemplateId = bp.id;
      $("save-template-modal")?.classList.add("hidden");
      pcSyncUserTemplatesAndGallery();
      showToast(`Đã lưu "${name}" vào Mẫu của tôi!`);
    });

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

    // Vault Save handlers
    const saveToVault = async () => {
      if (!window.BeatCutDualHW?.saveFavoriteTrack || !appState.musicRawBuffer) {
        showToast("Hãy nạp một file nhạc trước khi lưu vào Kho.", true);
        return;
      }
      try {
        const dur = appState.musicAudioBuffer ? appState.musicAudioBuffer.duration : 0;
        await window.BeatCutDualHW.saveFavoriteTrack(
          appState.musicFilename || "Nhac_yeu_thich.mp3",
          appState.musicRawBuffer,
          dur,
          appState.musicMimeType
        );
        await refreshVaultUI();
        showToast(`Đã lưu "${appState.musicFilename}" vào Kho nhạc tủ!`);
      } catch (err) {
        showToast(err.message, true);
      }
    };
    $("btn-save-vault").addEventListener("click", saveToVault);
    $("btn-dual-save-vault").addEventListener("click", saveToVault);

    // Tab 1 controls + auto-save settings
    [["vol-game", "vol-game-val"], ["vol-music", "vol-music-val"], ["color-intensity", "color-intensity-val"]].forEach(([sid, vid]) => {
      $(sid).addEventListener("input", () => {
        $(vid).textContent = `${$(sid).value}%`;
        if (sid === "color-intensity") applyLiveColorPreview();
        if (sid === "vol-game" || sid === "vol-music") syncHlLiveAudioVolumes();
        if (sid === "vol-music") {
          $("dual-vol-music").value = $(sid).value;
          $("dual-vol-music-val").textContent = `${$(sid).value}%`;
        }
        savePcSettings();
      });
    });

    $("pan-x").addEventListener("input", () => {
      $("pan-x-val").textContent = `${$("pan-x").value}%`;
      renderHlLiveGlFrame();
      savePcSettings();
    });
    $("aspect-mode").addEventListener("change", () => {
      updatePanAndSafeZoneUI();
      applyLiveColorPreview();
      savePcSettings();
    });
    $("toggle-safezone").addEventListener("change", updatePanAndSafeZoneUI);
    $("impact-mode").addEventListener("change", savePcSettings);
    $("export-quality").addEventListener("change", savePcSettings);

    $("color-filter").addEventListener("change", () => {
      if ($("color-filter").value === "ig_plum_rose_matte" || $("color-filter").value === "film_vintage_sharp") {
        $("color-intensity").value = "85";
        $("color-intensity-val").textContent = "85%";
      }
      applyLiveColorPreview();
      savePcSettings();
    });

    // Hold-to-Compare in Tab 1 (button + upper video viewport hold — disabled on baked Preview MP4)
    const setCompare = (active) => {
      if (appState.isBakedPreview && active) return;
      appState.bypassColor = active;
      $("compare-badge").classList.toggle("hidden", !active);
      if (appState.activeMode === "highlight") applyLiveColorPreview();
      else renderDualPreviewFrame();
    };
    $("btn-hold-compare").addEventListener("pointerdown", () => setCompare(true));
    ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => {
      $("btn-hold-compare").addEventListener(ev, () => {
        if (appState.bypassColor) setCompare(false);
      });
    });

    let holdDownAt = 0;
    const holdZone = $("compare-hold-zone");
    holdZone.addEventListener("pointerdown", () => {
      if (appState.activeMode !== "highlight" || appState.isBakedPreview || !appState.videoUrl) return;
      holdDownAt = performance.now();
      setCompare(true);
    });
    holdZone.addEventListener("pointerup", () => {
      const heldMs = performance.now() - holdDownAt;
      if (appState.bypassColor) setCompare(false);
      if (heldMs < 180 && appState.activeMode === "highlight") {
        const v = $("preview-video");
        if (v.src) {
          if (v.paused) v.play().catch(() => {});
          else v.pause();
        }
      }
    });
    ["pointerleave", "pointercancel"].forEach((ev) => {
      holdZone.addEventListener(ev, () => {
        if (appState.bypassColor) setCompare(false);
      });
    });

    // Tab 2 Photo & Dual controls (100% state-backed, zero orphaned DOM reads)
    const handlePhotoPicked = async (slot, file) => {
      try {
        const rawBuf = await file.arrayBuffer();
        const memFile = new File([rawBuf], file.name, { type: file.type || "image/png" });
        const bmp = await createImageBitmap(memFile);
        const thumbUrl = URL.createObjectURL(memFile);
        if (slot === "top") {
          if (appState.topBitmap) appState.topBitmap.close();
          appState.topBitmap = bmp;
          appState.topFile = memFile;
          appState.topTransform = { panX: 0, panY: 0, zoom: appState.topTransform?.zoom || 1.0 };
          appState.splitGpu?.setTopImage(bmp, bmp.width, bmp.height);
          if (!appState.bottomBitmap) {
            appState.splitGpu?.setBottomImage(bmp, bmp.width, bmp.height);
          }
          const t1 = $("thumb-photo-1");
          if (t1) {
            if (t1.dataset.blobUrl) URL.revokeObjectURL(t1.dataset.blobUrl);
            t1.dataset.blobUrl = thumbUrl;
            t1.src = thumbUrl;
            t1.classList.remove("hidden");
          }
          $("photo-top-dropzone")?.classList.add("loaded");
          setText("photo-top-label", file.name);
          setText("photo-top-meta", `${bmp.width}×${bmp.height}`);
        } else {
          if (appState.bottomBitmap) appState.bottomBitmap.close();
          appState.bottomBitmap = bmp;
          appState.bottomFile = memFile;
          appState.bottomTransform = { panX: 0, panY: 0, zoom: appState.bottomTransform?.zoom || 1.0 };
          appState.splitGpu?.setBottomImage(bmp, bmp.width, bmp.height);
          if (!appState.topBitmap) {
            appState.splitGpu?.setTopImage(bmp, bmp.width, bmp.height);
          }
          const t2 = $("thumb-photo-2");
          if (t2) {
            if (t2.dataset.blobUrl) URL.revokeObjectURL(t2.dataset.blobUrl);
            t2.dataset.blobUrl = thumbUrl;
            t2.src = thumbUrl;
            t2.classList.remove("hidden");
          }
          $("photo-bottom-dropzone")?.classList.add("loaded");
          setText("photo-bottom-label", file.name);
          setText("photo-bottom-meta", `${bmp.width}×${bmp.height}`);
        }
        updateEmptyStageHint();
        pcSyncUserTemplatesAndGallery();
        focusDualPhoto(slot === "top" ? 1 : 2);
      } catch (err) {
        showToast(`Lỗi đọc Ảnh ${slot === "top" ? "1" : "2"}: ${err?.message || err}`, true);
      }
    };

    const extraZone = $("photo-extra-dropzone");
    const extraInp = $("photo-extra-input");
    if (extraZone && extraInp) {
      extraZone.addEventListener("click", () => extraInp.click());
      extraInp.addEventListener("change", async () => {
        const chosen = Array.from(extraInp.files || []).slice(0, 3);
        extraInp.value = "";
        if (chosen.length === 0) return;
        appState.extraBitmaps.forEach((b) => b.close());
        appState.extraBitmaps = [];
        let firstThumb = "";
        for (let i = 0; i < chosen.length; i++) {
          try {
            const raw = await chosen[i].arrayBuffer();
            const mem = new File([raw], chosen[i].name, { type: chosen[i].type || "image/png" });
            const bmp = await createImageBitmap(mem);
            appState.extraBitmaps.push(bmp);
            appState.splitGpu?.setPhotoImage?.(2 + i, bmp, bmp.width, bmp.height);
            if (!firstThumb) firstThumb = URL.createObjectURL(mem);
          } catch (_) {}
        }
        const tEx = $("thumb-photo-extra");
        if (tEx) {
          if (tEx.dataset.blobUrl) URL.revokeObjectURL(tEx.dataset.blobUrl);
          if (firstThumb) {
            tEx.dataset.blobUrl = firstThumb;
            tEx.src = firstThumb;
            tEx.classList.remove("hidden");
          } else {
            tEx.classList.add("hidden");
          }
        }
        extraZone.classList.toggle("loaded", appState.extraBitmaps.length > 0);
        setText(
          "photo-extra-meta",
          appState.extraBitmaps.length ? `Đã nạp ${appState.extraBitmaps.length}/3 ảnh` : "0/3 phụ"
        );
        $("btn-photo-extra-clear")?.classList.toggle("hidden", appState.extraBitmaps.length === 0);
        updateEmptyStageHint();
        pcSyncUserTemplatesAndGallery();
        renderDualPreviewFrame();
      });
      $("btn-photo-extra-clear")?.addEventListener("click", () => {
        appState.extraBitmaps.forEach((b) => b.close());
        appState.extraBitmaps = [];
        extraInp.value = "";
        const tEx = $("thumb-photo-extra");
        if (tEx) {
          if (tEx.dataset.blobUrl) URL.revokeObjectURL(tEx.dataset.blobUrl);
          tEx.src = "";
          tEx.classList.add("hidden");
        }
        extraZone.classList.remove("loaded");
        setText("photo-extra-meta", "0/3 phụ");
        $("btn-photo-extra-clear")?.classList.add("hidden");
        updateEmptyStageHint();
        pcSyncUserTemplatesAndGallery();
        renderDualPreviewFrame();
      });
    }

    $("dual-archetype")?.addEventListener("change", () => {
      savePcSettings();
      runPcAutoDirector();
    });
    document.querySelectorAll("#vibe-grid button[data-vibe]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const vibe = btn.dataset.vibe || "radial_rgb_drop";
        if ($("dual-archetype")) $("dual-archetype").value = vibe;
        savePcSettings();
        runPcAutoDirector();
      });
    });

    // Closed-by-default Caption & Settings Modal wiring
    const capModal = $("caption-modal");
    const openCapModal = () => capModal?.classList.remove("hidden");
    const closeCapModal = () => capModal?.classList.add("hidden");

    $("btn-open-caption-modal")?.addEventListener("click", openCapModal);
    $("btn-close-caption-modal")?.addEventListener("click", closeCapModal);
    capModal?.addEventListener("click", (e) => {
      if (e.target === capModal) closeCapModal();
    });
    const settingsModal = $("settings-modal");
    settingsModal?.addEventListener("click", (e) => {
      if (e.target === settingsModal) settingsModal.classList.add("hidden");
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        $("settings-modal")?.classList.add("hidden");
        $("save-template-modal")?.classList.add("hidden");
        closeCapModal();
      }
    });
    ["fx-light-leak", "fx-dust", "fx-caption"].forEach((id) => {
      $(id)?.addEventListener("change", () => {
        savePcSettings();
        appState.captionRenderer?.invalidate();
        renderDualPreviewFrame();
      });
    });
    $("caption-case")?.addEventListener("change", () => {
      savePcSettings();
      if ($("caption-input")?.value?.trim()) applyPcCaptionsFromTextarea();
    });
    $("btn-caption-apply")?.addEventListener("click", applyPcCaptionsFromTextarea);

    const getDsUiCfg = () => ({
      apiKey: ($("ds-api-key")?.value || "").trim(),
      baseUrl: ($("ds-base-url")?.value || "https://dashscope-intl.aliyuncs.com/compatible-mode/v1").trim(),
      model: ($("ds-model")?.value || "qwen-flash").trim(),
      enableVision: $("ds-vision-enabled") ? Boolean($("ds-vision-enabled").checked) : true,
      proxyUrl: "/api/ai/chat",
    });

    document.querySelectorAll("#ai-preset-bar button[data-ai-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const hw = window.BeatCutDualHW;
        const presets = hw?.AI_MODEL_PRESETS || [
          { id: "flash", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", model: "qwen-flash" },
          { id: "max", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", model: "qwen-max" },
          { id: "max_preview", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", model: "qwen-max-preview" },
        ];
        const p = presets.find((x) => x.id === btn.dataset.aiPreset);
        document.querySelectorAll("#ai-preset-bar button[data-ai-preset]").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        if (p && p.id !== "custom") {
          if ($("ds-base-url")) $("ds-base-url").value = p.baseUrl;
          if ($("ds-model")) $("ds-model").value = p.model;
        } else if ($("ds-base-url")) {
          $("ds-base-url").focus();
        }
        $("ds-status").textContent = `Đã chọn preset ${$("ds-model")?.value || "custom"}`;
      });
    });

    $("btn-ds-test")?.addEventListener("click", async () => {
      const hw = window.BeatCutDualHW;
      const fn = hw?.testAiConnection || hw?.testDeepSeekConnection;
      if (!fn) return;
      const btn = $("btn-ds-test");
      if (btn) btn.disabled = true;
      setText("ds-status", "Đang kiểm tra kết nối...");
      try {
        const res = await fn(getDsUiCfg());
        setText("ds-status", res.message);
        showToast(res.message, !res.ok);
      } catch (err) {
        const msg = err?.message || String(err);
        setText("ds-status", msg);
        showToast(msg, true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $("btn-ds-direct")?.addEventListener("click", async () => {
      const hw = window.BeatCutDualHW;
      const directFn = hw?.directEditRecipeWithAi || hw?.directEditRecipe;
      if (!directFn || !appState.dualTelemetry || !appState.dualRecipe) {
        showToast("Hãy nạp nhạc trước khi nhờ Trợ lý AI chọn mẫu!", true);
        return;
      }
      const btn = $("btn-ds-direct");
      if (btn) btn.disabled = true;
      const cfg = getDsUiCfg();
      setText("ds-status", `Đang hỏi ${cfg.model}...`);
      try {
        const imgUrls =
          cfg.enableVision && hw?.compressImagesForVision
            ? hw.compressImagesForVision([appState.topBitmap, appState.bottomBitmap], 512, 0.72)
            : [];
        const res = await directFn({
          cfg,
          telemetry: appState.dualTelemetry,
          photoCount: Math.max(1, getPcPhotoCount() || 2),
          lyrics: getVal("caption-input", ""),
          imageDataUrls: imgUrls,
          offlineRecipe: appState.dualRecipe,
          clipDur: appState.dualDurationSec,
          caseMode: getVal("caption-case", "upper_no_accent"),
        });
        applyPcRecipeToControls(res.recipe, hw.describeTelemetry(appState.dualTelemetry));
        if (res.captions?.length) {
          appState.dualCaptions = res.captions;
          appState.captionRenderer?.invalidate();
          renderPcCaptionList();
        }
        if (res.error) {
          setText("ds-status", `Dùng mặc định (${res.error})`);
          showToast(`AI fallback: ${res.error}`, true);
        } else {
          setText("ds-status", `Đã chọn mẫu: ${res.recipe.label}`);
          showToast(`${cfg.model}${res.visionUsed ? " · Vision" : ""} đã chọn mẫu: ${res.recipe.label}`);
        }
        pcSyncUserTemplatesAndGallery();
        renderDualPreviewFrame();
      } catch (err) {
        const msg = err?.message || String(err);
        setText("ds-status", `Lỗi: ${msg}`);
        showToast(msg, true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $("btn-pc-neural-analyze")?.addEventListener("click", async () => {
      if (!appState.audioId) {
        showToast("Hãy nạp nhạc trước khi quét nhịp thông minh!", true);
        return;
      }
      const btn = $("btn-pc-neural-analyze");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Đang quét nhịp thông minh...";
      }
      try {
        const res = await apiJson("/api/analyze-neural", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            audio_id: appState.audioId,
            clip_duration_sec: appState.dualDurationSec || 20.0,
            start_sec_override: appState.dualMusicLockMode === "manual" ? Number(appState.dualMusicStartOffset || 0) : null,
            beat_model: "small0",
            enable_lyrics: false,
            whisper_model: "base",
          }),
        });
        const effOffset = appState.dualMusicLockMode === "manual"
          ? Number(appState.dualMusicStartOffset || 0)
          : Number(res.musicStartOffset || 0);
        const localKicks = (res.kickTimes || [])
          .filter((t) => t >= effOffset && t <= effOffset + appState.dualDurationSec)
          .map((t) => Number((t - effOffset).toFixed(3)));
        if (typeof res.bpm === "number" && res.bpm > 0) appState.dualBpm = res.bpm;
        if (appState.dualMusicLockMode !== "manual" && typeof res.musicStartOffset === "number") {
          appState.dualMusicStartOffset = res.musicStartOffset;
        }
        if (typeof res.dropTime === "number") appState.dualDropTime = res.dropTime;
        if (localKicks.length > 0) appState.dualKickTimes = localKicks;
        setText("dual-climax-badge", `Cao trào ${appState.dualDropTime.toFixed(1)}s`);
        setText("dual-beat-info", formatDualBeatSummary());
        pcSyncUserTemplatesAndGallery();
        renderDualPreviewFrame();
        showToast("Quét nhịp thông minh hoàn tất!");
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Quét nhịp thông minh trên máy";
        }
      }
    });

    $("btn-caption-ai")?.addEventListener("click", async () => {
      const hw = window.BeatCutDualHW;
      const capFn = hw?.requestAiCaptions || hw?.requestDeepSeekCaptions;
      const lyrics = $("caption-input")?.value || "";
      if (!lyrics.trim()) {
        showToast("Hãy dán lời bài hát trước!", true);
        return;
      }
      if (!capFn) {
        applyPcCaptionsFromTextarea();
        return;
      }
      const cfg = getDsUiCfg();
      $("ds-status").textContent = `Đang chia Cap 2 dòng với ${cfg.model}...`;
      const out = await capFn({
        cfg,
        lyrics,
        clipDur: appState.dualDurationSec,
        dropTime: appState.dualDropTime,
        bpm: appState.dualBpm,
        caseMode: $("caption-case")?.value || "upper_no_accent",
      });
      if (out.captions?.length) {
        appState.dualCaptions = out.captions;
        appState.captionRenderer?.invalidate();
        renderPcCaptionList();
        renderDualPreviewFrame();
        $("ds-status").textContent = `${cfg.model} chia xong ${out.captions.length} câu Cap`;
      } else {
        applyPcCaptionsFromTextarea();
        if (out.error) $("ds-status").textContent = `Fallback Offline (${out.error})`;
      }
    });

    $("btn-whisper-lyrics")?.addEventListener("click", async () => {
      if (!appState.musicRawBuffer && !appState.audioId) {
        showToast("Hãy nạp nhạc trước khi tách lời Whisper!", true);
        return;
      }
      const btn = $("btn-whisper-lyrics");
      btn.disabled = true;
      btn.textContent = "Đang tách lời Whisper...";
      try {
        const fd = new FormData();
        if (appState.audioId) {
          fd.append("audio_id", appState.audioId);
        } else if (appState.musicRawBuffer) {
          fd.append(
            "audio_file",
            new File([appState.musicRawBuffer.slice(0)], appState.musicFilename || "music.mp3", {
              type: appState.musicMimeType || "audio/mpeg",
            })
          );
        }
        fd.append("start_sec", String(Number(appState.dualMusicStartOffset || 0).toFixed(2)));
        fd.append("duration_sec", String(Number(appState.dualDurationSec || 20).toFixed(2)));
        fd.append("model_size", "base");
        const resp = await fetch("/api/lyrics/whisper", {
          method: "POST",
          headers: { "X-Session-ID": appState.sessionId },
          body: fd,
        });
        const j = await resp.json().catch(() => ({}));
        if (resp.status === 501) {
          openCapModal();
          $("caption-input")?.focus();
          throw new Error(j.detail || "Chưa cài faster-whisper. Chạy: pip install faster-whisper (hoặc dán lời / .lrc).");
        }
        if (!resp.ok) throw new Error(j.detail || `Whisper HTTP ${resp.status}`);
        const lrcLines = (j.segments || []).map((seg) => {
          const s = Number(seg.start || 0);
          const m = String(Math.floor(s / 60)).padStart(2, "0");
          const rem = (s % 60).toFixed(2).padStart(5, "0");
          return `[${m}:${rem}]${String(seg.text || "").trim()}`;
        });
        const rawText = lrcLines.join("\n");
        $("caption-input").value = rawText;
        const hw = window.BeatCutDualHW;
        const capFn = hw?.requestAiCaptions || hw?.requestDeepSeekCaptions;
        const cfg = getDsUiCfg();
        if (capFn && rawText.trim()) {
          const out = await capFn({
            cfg,
            lyrics: rawText,
            clipDur: appState.dualDurationSec,
            dropTime: appState.dualDropTime,
            bpm: appState.dualBpm,
            caseMode: $("caption-case")?.value || "upper_no_accent",
          });
          if (out.captions?.length) {
            appState.dualCaptions = out.captions;
            appState.captionRenderer?.invalidate();
            renderPcCaptionList();
            renderDualPreviewFrame();
            showToast(`Whisper + ${cfg.model} đã chia ${out.captions.length} Cap 2 dòng!`);
            return;
          }
        }
        applyPcCaptionsFromTextarea();
        showToast(`Whisper PC đã bóc ${lrcLines.length} câu lời bài hát!`);
      } catch (err) {
        showToast(err.message || String(err), true);
      } finally {
        btn.disabled = false;
        btn.textContent = "Tự nghe nhạc viết chữ";
      }
    });

    $("photo-top-dropzone")?.addEventListener("click", () => $("photo-top-input")?.click());
    $("photo-top-input")?.addEventListener("change", () => {
      const inp = $("photo-top-input");
      const f = inp?.files?.[0];
      if (inp) inp.value = "";
      if (f) void handlePhotoPicked("top", f);
    });
    $("photo-bottom-dropzone")?.addEventListener("click", () => $("photo-bottom-input")?.click());
    $("photo-bottom-input")?.addEventListener("change", () => {
      const inp = $("photo-bottom-input");
      const f = inp?.files?.[0];
      if (inp) inp.value = "";
      if (f) void handlePhotoPicked("bottom", f);
    });
    $("dual-audio-dropzone")?.addEventListener("click", () => $("audio-input")?.click());

    $("btn-focus-photo-1")?.addEventListener("click", () => focusDualPhoto(1));
    $("btn-focus-photo-2")?.addEventListener("click", () => focusDualPhoto(2));
    $("btn-dual-reset-xform")?.addEventListener("click", () => {
      appState.topTransform = { panX: 0, panY: 0, zoom: 1.0 };
      appState.bottomTransform = { panX: 0, panY: 0, zoom: 1.0 };
      renderDualPreviewFrame();
    });

    // Pointer-drag directly on #dual-preview-canvas (pans the active full-screen photo)
    const dualCanvas = $("dual-preview-canvas");
    let dragSlot = null;
    let lastX = 0;
    let lastY = 0;
    dualCanvas.addEventListener("pointerdown", (e) => {
      stopDualPreview();
      dragSlot = appState.dualCurrentTimeSec < appState.dualDropTime ? "top" : "bottom";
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
      const xf = dragSlot === "top" ? appState.topTransform : appState.bottomTransform;
      xf.panX = Math.max(-0.45, Math.min(0.45, xf.panX + dx));
      xf.panY = Math.max(-0.45, Math.min(0.45, xf.panY + dy));
      renderDualPreviewFrame();
    });
    const endDrag = () => { dragSlot = null; };
    dualCanvas.addEventListener("pointerup", endDrag);
    dualCanvas.addEventListener("pointercancel", endDrag);

    document.querySelectorAll("#dual-duration-bar button[data-dur]").forEach((btn) => {
      btn.addEventListener("click", () => {
        stopDualPreview();
        const mode = btn.dataset.dur || "20";
        appState.dualDurationMode = mode;
        if (
          mode === "custom" &&
          appState.musicAudioBuffer &&
          appState.dualCustomDurationSec > appState.musicAudioBuffer.duration
        ) {
          appState.dualCustomDurationSec = Number(Math.max(3, appState.musicAudioBuffer.duration).toFixed(1));
        }
        savePcSettings();
        recomputeDualBeats();
      });
    });
    if ($("dual-custom-duration")) {
      $("dual-custom-duration").addEventListener("input", () => {
        stopDualPreview();
        appState.dualDurationMode = "custom";
        appState.dualCustomDurationSec = Number($("dual-custom-duration").value) || 20;
        savePcSettings();
        recomputeDualBeats();
      });
    }
    $("dual-quality").addEventListener("change", savePcSettings);
    $("dual-pulse-strength").addEventListener("change", () => { savePcSettings(); renderDualPreviewFrame(); });
    document.querySelectorAll("#dual-density-group button[data-density]").forEach((btn) => {
      btn.addEventListener("click", () => {
        stopDualPreview();
        const d = btn.dataset.density || "1x";
        appState.dualBeatDensity = d;
        document.querySelectorAll("#dual-density-group button[data-density]").forEach((b) => {
          b.classList.toggle("active", b.dataset.density === d);
        });
        savePcSettings();
        const cand = appState.dualFullAnalysis?.dropCandidates[appState.dualActiveCandIdx];
        applyDualWindowFromOffset(appState.dualMusicStartOffset, cand?.globalDropTime);
        showToast(`Đã chuyển mật độ keyframe sang ${d}`);
      });
    });
    if ($("dual-flash-pct")) {
      $("dual-flash-pct").addEventListener("input", () => {
        appState.dualFlashPercent = Number($("dual-flash-pct").value);
        $("dual-flash-pct-val").textContent = `${appState.dualFlashPercent}%`;
        savePcSettings();
        renderDualPreviewFrame();
      });
    }
    if ($("dual-p2-clean")) {
      $("dual-p2-clean").addEventListener("change", () => {
        savePcSettings();
        renderDualPreviewFrame();
      });
    }
    if ($("dual-p2-tilt")) {
      $("dual-p2-tilt").addEventListener("change", () => {
        savePcSettings();
        renderDualPreviewFrame();
      });
    }
    if ($("dual-vignette")) {
      $("dual-vignette").addEventListener("change", () => {
        savePcSettings();
        renderDualPreviewFrame();
      });
    }
    if ($("dual-transition-style")) {
      $("dual-transition-style").addEventListener("change", () => {
        savePcSettings();
        renderDualPreviewFrame();
      });
    }
    if ($("dual-p1-motion")) {
      $("dual-p1-motion").addEventListener("change", () => {
        savePcSettings();
        renderDualPreviewFrame();
      });
    }
    if ($("dual-ai-enabled")) {
      $("dual-ai-enabled").addEventListener("change", () => {
        savePcSettings();
        if (!$("dual-ai-enabled").checked) {
          if (appState.dualFullAnalysis) appState.dualFullAnalysis.aiDirection = null;
          if ($("dual-ai-status")) $("dual-ai-status").textContent = "Offline Quantized Grid";
          recomputeDualBeats();
        } else if ($("dual-ai-key")?.value?.trim() && appState.musicAudioBuffer) {
          void runAiMusicDirectorScan(false);
        }
      });
    }
    if ($("dual-ai-key")) {
      $("dual-ai-key").addEventListener("input", savePcSettings);
    }
    if ($("btn-dual-ai-scan")) {
      $("btn-dual-ai-scan").addEventListener("click", () => {
        if ($("dual-ai-enabled")) $("dual-ai-enabled").checked = true;
        savePcSettings();
        void runAiMusicDirectorScan(false);
      });
    }
    $("dual-export-engine")?.addEventListener("change", savePcSettings);
    $("dual-music-mode")?.addEventListener("change", () => {
      stopDualPreview();
      appState.dualMusicLockMode = "auto";
      syncPcMusicLockBadgesUI();
      savePcSettings();
      if (!appState.dualFullAnalysis) return;
      if ($("dual-music-mode")?.value === "auto_drop") {
        const cands = appState.dualFullAnalysis.dropCandidates;
        const cand = cands[appState.dualActiveCandIdx % cands.length];
        applyDualWindowFromOffset(cand.musicStartOffset, cand.globalDropTime);
      } else {
        applyDualWindowFromOffset(0);
      }
    });
    $("btn-dual-next-drop")?.addEventListener("click", () => {
      stopDualPreview();
      const analysis = appState.dualFullAnalysis;
      if (!analysis || analysis.dropCandidates.length < 2) return;
      appState.dualActiveCandIdx = (appState.dualActiveCandIdx + 1) % analysis.dropCandidates.length;
      appState.dualMusicLockMode = "auto";
      if ($("dual-music-mode")) $("dual-music-mode").value = "auto_drop";
      savePcSettings();
      const cand = analysis.dropCandidates[appState.dualActiveCandIdx];
      applyDualWindowFromOffset(cand.musicStartOffset, cand.globalDropTime);
      syncPcMusicLockBadgesUI();
      showToast(`Đã chuyển sang ${cand.label}`);
    });
    let musicStartCommitTimer = null;
    const commitPcManualMusicStart = (val) => {
      if (musicStartCommitTimer) clearTimeout(musicStartCommitTimer);
      musicStartCommitTimer = setTimeout(() => {
        musicStartCommitTimer = null;
        stopDualPreview();
        const maxOff = appState.musicAudioBuffer ? Math.max(0, appState.musicAudioBuffer.duration - 1.0) : Math.max(0, val);
        const clamped = Math.max(0, Math.min(maxOff, Number(val) || 0));
        appState.dualMusicLockMode = "manual";
        appState.dualMusicStartOffset = clamped;
        applyDualWindowFromOffset(clamped);
        syncPcMusicLockBadgesUI();
      }, 120);
    };
    $("dual-music-start")?.addEventListener("input", () => {
      const v = Number($("dual-music-start")?.value || 0);
      const hw = window.BeatCutDualHW;
      setText("dual-music-start-val", hw?.formatMinSec ? hw.formatMinSec(v) : `${v.toFixed(1)}s`);
    });
    ["change", "pointerup", "touchend", "blur"].forEach((ev) => {
      $("dual-music-start")?.addEventListener(ev, () => commitPcManualMusicStart(Number($("dual-music-start")?.value || 0)));
    });
    $("btn-dual-music-auto")?.addEventListener("click", () => {
      appState.dualMusicLockMode = "auto";
      if ($("dual-music-mode")) $("dual-music-mode").value = "auto_drop";
      const c0 = appState.dualFullAnalysis?.dropCandidates?.[0];
      if (c0) applyDualWindowFromOffset(c0.musicStartOffset, c0.globalDropTime);
      syncPcMusicLockBadgesUI();
      showToast("Đã bật lại tự động chọn đoạn vào nhạc.");
    });
    let dropCommitTimer = null;
    const commitPcDropTime = () => {
      if (dropCommitTimer) clearTimeout(dropCommitTimer);
      dropCommitTimer = setTimeout(() => {
        dropCommitTimer = null;
        stopDualPreview();
        const dropVal = Number($("dual-drop-time").value);
        appState.dualDropTime = dropVal;
        setText("dual-drop-val", `${dropVal.toFixed(1)}s`);
        setText("dual-climax-badge", `Cao trào ${dropVal.toFixed(1)}s`);
        const hw = window.BeatCutDualHW;
        const pickFn = hw?.pickMusicKeyframes || hw?.buildBpmBeatGrid;
        if (pickFn) {
          const g = pickFn(
            appState.dualFullAnalysis
              ? appState.dualFullAnalysis.allBeatTimes
                  .filter((b) => b >= appState.dualMusicStartOffset + 0.1 && b <= appState.dualMusicStartOffset + appState.dualDurationSec - 0.1)
                  .map((b) => Number((b - appState.dualMusicStartOffset).toFixed(3)))
              : appState.dualBeatTimes,
            appState.dualDropTime,
            appState.dualDurationSec,
            appState.dualFullAnalysis?.onsetEnv || appState.dualFullAnalysis?.bassFluxEnv,
            appState.dualFullAnalysis?.envFrameDt || 0.02,
            appState.dualMusicStartOffset,
            appState.dualBeatDensity
          );
          appState.dualBpm = g.bpm;
          appState.dualPhoto1KeyTimes = g.photo1KeyTimes;
          appState.dualPhoto2BeatTimes = g.photo2BeatTimes;
          appState.dualBeatTimes = g.beatTimes;
          setText("dual-beat-info", formatDualBeatSummary());
        }
        pcSyncUserTemplatesAndGallery();
        renderDualPreviewFrame(appState.dualCurrentTimeSec);
      }, 120);
    };
    $("dual-drop-time").addEventListener("input", () => {
      const v = Number($("dual-drop-time").value);
      setText("dual-drop-val", `${v.toFixed(1)}s`);
      setText("dual-climax-badge", `Cao trào ${v.toFixed(1)}s`);
    });
    $("dual-drop-time").addEventListener("change", commitPcDropTime);
    $("dual-vol-music").addEventListener("input", () => {
      const v = $("dual-vol-music").value;
      $("dual-vol-music-val").textContent = `${v}%`;
      $("vol-music").value = v;
      $("vol-music-val").textContent = `${v}%`;
      savePcSettings();
    });
    $("dual-color-filter").addEventListener("change", () => {
      if (["film_vintage_sharp", "film_cool", "ig_plum_rose_matte"].includes($("dual-color-filter").value)) {
        $("dual-color-intensity").value = "85";
        $("dual-color-intensity-val").textContent = "85%";
      }
      savePcSettings();
      renderDualPreviewFrame();
    });
    $("dual-color-intensity").addEventListener("input", () => {
      $("dual-color-intensity-val").textContent = `${$("dual-color-intensity").value}%`;
      savePcSettings();
      renderDualPreviewFrame();
    });
    $("dual-p2-clean")?.addEventListener("change", () => { savePcSettings(); renderDualPreviewFrame(); });
    $("dual-p2-tilt")?.addEventListener("change", () => { savePcSettings(); renderDualPreviewFrame(); });

    $("btn-dual-play").addEventListener("click", startDualPreview);
    $("dual-seek-bar").addEventListener("input", () => {
      stopDualPreview();
      renderDualPreviewFrame(Number($("dual-seek-bar").value));
    });
    $("btn-dual-compare").addEventListener("pointerdown", () => setCompare(true));
    ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => {
      $("btn-dual-compare").addEventListener(ev, () => {
        if (appState.bypassColor) setCompare(false);
      });
    });
    $("btn-dual-export").addEventListener("click", exportDualPhotoPC);

    // Frame preview box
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
          const fpImg = $("frame-preview-img");
          fpImg.style.filter = "none";
          fpImg.src = appState.framePreviewUrl;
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
      const v = $("preview-video");
      if (v && !v.paused && appState.activeMode === "highlight" && appState.activeTab === "source") {
        const st = computeVirtualKeepTime(getHlKeepSegments(), v.currentTime);
        syncHlLiveMusic(st.virtualTime, true);
      }
    };
    $("game-offset-ms").addEventListener("input", () => setOffsetMs($("game-offset-ms").value));
    document.querySelectorAll(".offset-chip").forEach((chip) => {
      chip.addEventListener("click", () => setOffsetMs(chip.dataset.offset));
    });

    $("btn-auto-sync")?.addEventListener("click", async () => {
      if (!appState.videoId) {
        showToast("Hãy nạp Video Game trước khi tự khớp tiếng súng!", true);
        return;
      }
      const btn = $("btn-auto-sync");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Đang khớp...";
      }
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
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Tự khớp tiếng súng";
        }
      }
    });

    $("btn-sync-test-5s")?.addEventListener("click", async () => {
      if (!appState.videoId) {
        showToast("Hãy nạp Video Game trước khi nghe thử 5s!", true);
        return;
      }
      const btn = $("btn-sync-test-5s");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Đang cắt 5s...";
      }
      try {
        const res = await apiJson("/api/export/sync-test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            game_audio_offset_ms: Number($("game-offset-ms")?.value || 0),
            game_volume: Number($("vol-game")?.value || 35) / 100,
            music_volume: Number($("vol-music")?.value || 100) / 100,
            aspect_mode: $("aspect-mode")?.value || "original",
            color_filter: $("color-filter")?.value || "none",
            color_intensity: Number($("color-intensity")?.value || 85) / 100,
          }),
        });
        appState.previewId = res.preview_id;
        appState.previewUrl = `${res.preview_url}?t=${Date.now()}`;
        appState.downloadUrl = res.download_url || `${res.preview_url}?download=1`;
        if ($("tab-preview")) $("tab-preview").disabled = false;
        switchStageTab("preview", { forceReload: true, autoPlay: true });
        revealSaveButtons();
        showToast(`Xong nghe thử 5s (${Number($("game-offset-ms")?.value || 0)}ms)!`);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Nghe thử 5s";
        }
      }
    });

    $("music-start-mode")?.addEventListener("change", () => {
      appState.hlMusicLockMode = $("music-start-mode")?.value === "manual" ? "manual" : "auto";
      updateMusicStartFromMode();
      drawMusicScanner();
      savePcSettings();
    });
    const scanCanvas = $("music-scan-canvas");
    let draggingMusic = false;
    const pickMusicTime = (evt) => {
      if (!appState.musicScan || !scanCanvas) return;
      const rect = scanCanvas.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (evt.clientX - rect.left) / Math.max(1, rect.width)));
      appState.musicStartSec = Number((ratio * appState.musicScan.duration_sec).toFixed(2));
      appState.hlMusicLockMode = "manual";
      if ($("music-start-mode")) $("music-start-mode").value = "manual";
      drawMusicScanner();
      syncPcMusicLockBadgesUI();
    };
    if (scanCanvas) {
      scanCanvas.addEventListener("pointerdown", (e) => { draggingMusic = true; pickMusicTime(e); });
      window.addEventListener("pointermove", (e) => { if (draggingMusic) pickMusicTime(e); });
      window.addEventListener("pointerup", () => { draggingMusic = false; });
    }
    $("btn-hl-music-auto")?.addEventListener("click", () => {
      appState.hlMusicLockMode = "auto";
      if ($("music-start-mode")) $("music-start-mode").value = "hype_drop";
      updateMusicStartFromMode();
      drawMusicScanner();
      syncPcMusicLockBadgesUI();
      showToast("Đã bật lại tự động chọn đoạn vào nhạc.");
    });

    $("btn-preview-music-5s")?.addEventListener("click", () => {
      configurePcAudioSession();
      if (!appState.audioUrl) return;
      const player = $("music-preview-audio");
      const btn = $("btn-preview-music-5s");
      if (!player || !btn) return;
      if (!player.paused && appState.musicPreviewStandalone) {
        player.pause();
        appState.musicPreviewStandalone = false;
        clearTimeout(appState.musicPreviewTimer);
        btn.textContent = "Nghe thử 5s";
        return;
      }
      const v = $("preview-video");
      if (v && !v.paused) v.pause();
      if (player.getAttribute("src") !== appState.audioUrl) player.src = appState.audioUrl;
      player.currentTime = Math.max(0, appState.musicStartSec || 0);
      player.volume = Math.min(1, Math.max(0, Number($("vol-music")?.value || 100) / 100));
      appState.musicPreviewStandalone = true;
      player.play().then(() => {
        btn.textContent = "Dừng nghe";
        clearTimeout(appState.musicPreviewTimer);
        appState.musicPreviewTimer = setTimeout(() => {
          appState.musicPreviewStandalone = false;
          player.pause();
          btn.textContent = "Nghe thử 5s";
        }, 5000);
      }).catch(() => {
        appState.musicPreviewStandalone = false;
      });
    });

    // Interactive Cut-Map editor buttons
    $("btn-seg-toggle")?.addEventListener("click", () => window.BeatCutTimeline?.toggleSelected());
    $("btn-seg-start-minus")?.addEventListener("click", () => window.BeatCutTimeline?.nudgeSelected("start", -0.2));
    $("btn-seg-start-plus")?.addEventListener("click", () => window.BeatCutTimeline?.nudgeSelected("start", 0.2));
    $("btn-seg-end-minus")?.addEventListener("click", () => window.BeatCutTimeline?.nudgeSelected("end", -0.2));
    $("btn-seg-end-plus")?.addEventListener("click", () => window.BeatCutTimeline?.nudgeSelected("end", 0.2));

    // Main PC Standalone Actions
    $("btn-analyze-all")?.addEventListener("click", analyzeInstantCut);
    $("btn-preview-highlight")?.addEventListener("click", () => void exportPreview("preview"));
    $("btn-export-preview")?.addEventListener("click", () => void exportPreview("hd"));
    $("btn-mobile-export")?.addEventListener("click", () => void exportPreview("hd"));
    $("btn-cancel-highlight")?.addEventListener("click", () => void cancelHighlightRender());
    $("btn-hl-error-detail")?.addEventListener("click", () => {
      $("hl-error-detail-pre")?.classList.toggle("hidden");
    });
    $("btn-save-video")?.addEventListener("click", saveVideoToDevice);
    $("btn-mobile-save")?.addEventListener("click", saveVideoToDevice);
    $("btn-open-advanced-hl")?.addEventListener("click", () => {
      stopDualPreview();
      openPcSettingsModal("customize");
    });
    $("btn-open-customize-dual")?.addEventListener("click", () => {
      stopDualPreview();
      openPcSettingsModal("customize");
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
    $("btn-settings")?.addEventListener("click", async () => {
      stopDualPreview();
      openPcSettingsModal("settings");
      if (health.mode !== "cloud" && !health.is_external) {
        const st = await apiJson("/api/tunnel/status").catch(() => null);
        if (st) renderTunnelUI(st);
      }
    });
    $("btn-close-settings")?.addEventListener("click", () => $("settings-modal")?.classList.add("hidden"));
    $("btn-create-shortcut")?.addEventListener("click", async () => {
      try {
        const res = await apiJson("/api/settings/shortcut", { method: "POST" });
        showToast(`Đã tạo shortcut: ${res.shortcut_path}`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $("btn-tunnel-toggle")?.addEventListener("click", async () => {
      const btn = $("btn-tunnel-toggle");
      if (!btn) return;
      const prevText = btn.textContent;
      const enable = prevText.includes("Bật");
      btn.disabled = true;
      btn.textContent = enable ? "Đang mở QR..." : "Đang tắt...";
      try {
        const st = await apiJson("/api/tunnel/toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: enable }),
        });
        renderTunnelUI(st);
        showToast(st.running ? `Đã bật QR: ${st.public_url}` : "Đã tắt QR");
      } catch (err) {
        btn.textContent = prevText;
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
            enabled: Boolean($("pin-enable-toggle")?.checked),
            pin: ($("pin-code-input")?.value || "").trim() || null,
          }),
        });
        renderTunnelUI(st);
        showToast(st.pin_enabled ? `Đã bật khóa PIN: ${st.pin_code}` : "Đã tắt khóa PIN");
      } catch (err) {
        showToast(err.message, true);
      }
    };
    $("pin-enable-toggle")?.addEventListener("change", savePinConfig);
    $("btn-pin-save")?.addEventListener("click", savePinConfig);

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
    const autoNormalizedIds = new Set();
    video.addEventListener("error", async () => {
      if (!video.getAttribute("src")) return;
      const vidId = appState.videoId;
      if (vidId && appState.activeTab === "source" && !autoNormalizedIds.has(vidId)) {
        autoNormalizedIds.add(vidId);
        showToast("Video không tương thích WebView — đang tự chuẩn hóa bằng FFmpeg cục bộ...");
        try {
          const res = await fetch("/api/video/normalize", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ video_id: vidId }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(data.detail || `HTTP ${res.status}`);
          }
          appState.videoId = data.media_id;
          appState.videoUrl = data.media_url;
          appState.videoFps = Number(data.info?.fps) || 60;
          appState.videoDuration = Number(data.info?.duration_sec) || appState.videoDuration;
          $("video-meta").textContent =
            `${data.info.width}x${data.info.height} @ ${appState.videoFps.toFixed(1)}fps (${appState.videoDuration.toFixed(1)}s • H.264 60fps)`;
          video.src = `${data.media_url}?t=${Date.now()}`;
          video.load();
          showToast(`Đã chuẩn hóa (${data.original_codec || "video"} -> H.264 60fps) thành công!`);
          return;
        } catch (normErr) {
          showToast(`Không tự chuẩn hóa được video: ${normErr.message}`, true);
          return;
        }
      }
      showToast("Trình duyệt không phát được định dạng video này.", true);
    });
    video.addEventListener("play", () => {
      configurePcAudioSession();
      if (appState.musicPreviewStandalone) {
        appState.musicPreviewStandalone = false;
        clearTimeout(appState.musicPreviewTimer);
        const btn5s = $("btn-preview-music-5s");
        if (btn5s) btn5s.textContent = "Nghe thử 5s";
      }
      if (appState.activeMode === "highlight" && appState.activeTab === "source") {
        const keepSegs = getHlKeepSegments();
        if (keepSegs.length > 0) {
          const st = computeVirtualKeepTime(keepSegs, video.currentTime);
          if (!st.insideKeep) {
            video.currentTime = st.nextKeepStart !== null ? st.nextKeepStart : keepSegs[0].start;
          }
          syncHlLiveMusic(st.virtualTime, true);
        } else {
          syncHlLiveMusic(video.currentTime || 0, true);
        }
        startHlLiveLoop();
      }
    });
    video.addEventListener("pause", () => {
      stopHlLiveLoop();
      pauseHlLiveMusic();
    });
    video.addEventListener("ended", () => {
      stopHlLiveLoop();
      pauseHlLiveMusic();
    });
    video.addEventListener("loadeddata", () => {
      if (appState.activeMode === "highlight" && appState.activeTab === "source") {
        applyLiveColorPreview();
        updateHlVirtualTimecode(video.currentTime || 0);
      }
    });
    video.addEventListener("seeked", () => {
      updateHlVirtualTimecode(video.currentTime || 0);
      window.BeatCutTimeline.setPlayhead(video.currentTime);
      if (appState.activeMode === "highlight" && appState.activeTab === "source") {
        renderHlLiveGlFrame();
        if (!video.paused) {
          const st = computeVirtualKeepTime(getHlKeepSegments(), video.currentTime);
          syncHlLiveMusic(st.virtualTime, true);
        }
      }
    });
    video.addEventListener("timeupdate", () => {
      if (!appState.hlLiveRafId) {
        updateHlVirtualTimecode(video.currentTime);
        window.BeatCutTimeline.setPlayhead(video.currentTime);
      }
    });
    window.addEventListener("resize", () => {
      if (appState.activeMode === "highlight" && appState.activeTab === "source") {
        renderHlLiveGlFrame();
      }
    });

    window.BeatCutTimeline.init($("timeline-wrap"), $("timeline-canvas"), {
      onSeek: (sec) => {
        if (video.src) {
          video.currentTime = Math.min(video.duration || sec, Math.max(0, sec));
        }
        $("timecode-display").textContent = formatTC(sec);
      },
      onSegmentsChange: (segs, selIdx, fromUser) => {
        const ed = $("segment-editor");
        if (!segs.length || selIdx < 0 || selIdx >= segs.length) {
          ed?.classList.add("hidden");
          return;
        }
        ed?.classList.remove("hidden");
        const s = segs[selIdx];
        setText("selected-seg-label", `Đoạn #${selIdx + 1} · ${s.keep ? "GIỮ" : "CẮT"} (${s.start.toFixed(1)}s - ${s.end.toFixed(1)}s)`);
        if (fromUser) {
          void syncEditedSegmentsToBackend();
        }
      },
    });

    runPcAutoDirector();
    await refreshVaultUI();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
