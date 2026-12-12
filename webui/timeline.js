/* Slim Cut-Map Timeline Canvas: Green kept gameplay vs Red stripped banners */
window.BeatCutTimeline = (() => {
  let wrapEl = null;
  let canvasEl = null;
  let ctx = null;
  let videoDuration = 10;
  let keepSegments = [];
  let badSegments = [];
  let playheadSec = 0;
  let onSeekCb = null;

  function timeToX(sec, w) {
    return (sec / Math.max(0.5, videoDuration)) * w;
  }

  function xToTime(x, w) {
    return Math.max(0, Math.min(videoDuration, (x / Math.max(1, w)) * videoDuration));
  }

  function resize() {
    if (!wrapEl || !canvasEl) return;
    const w = Math.max(240, wrapEl.clientWidth || 320);
    const h = Math.max(38, wrapEl.clientHeight);
    if (canvasEl.width !== w || canvasEl.height !== h) {
      canvasEl.width = w;
      canvasEl.height = h;
    }
    draw();
  }

  function draw() {
    if (!ctx || !canvasEl) return;
    const w = canvasEl.width;
    const h = canvasEl.height;
    const dur = Math.max(0.5, videoDuration);

    ctx.fillStyle = "#0a0c10";
    ctx.fillRect(0, 0, w, h);

    // Base subtle grid ticks
    const step = dur > 90 ? 10 : dur > 30 ? 5 : 2;
    ctx.fillStyle = "#6f7b92";
    ctx.font = "10px Consolas, monospace";
    for (let t = 0; t <= dur; t += step) {
      const x = timeToX(t, w);
      ctx.strokeStyle = "#1c2230";
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillText(`${t.toFixed(0)}s`, x + 3, 11);
    }

    const barY = 16;
    const barH = Math.max(14, h - 22);

    if (!keepSegments.length && !badSegments.length) {
      ctx.fillStyle = "#141924";
      ctx.fillRect(0, barY, w, barH);
      ctx.fillStyle = "#5a667e";
      ctx.font = "11.5px Segoe UI, sans-serif";
      ctx.fillText("Bấm 'Quét Cắt Banner & Ghép Sạch' để hiện bản đồ cắt (Xanh = Giữ lại | Đỏ = Cắt bỏ)", 12, barY + barH / 2 + 4);
    } else {
      for (const seg of keepSegments) {
        const x0 = timeToX(seg.start, w);
        const x1 = timeToX(seg.end, w);
        ctx.fillStyle = "rgba(0, 229, 160, 0.32)";
        ctx.strokeStyle = "#00e5a0";
        ctx.lineWidth = 1;
        ctx.fillRect(x0, barY, Math.max(2, x1 - x0), barH);
        ctx.strokeRect(x0, barY, Math.max(2, x1 - x0), barH);
      }
      for (const bad of badSegments) {
        const x0 = timeToX(bad.start, w);
        const x1 = timeToX(bad.end, w);
        ctx.fillStyle = "rgba(255, 59, 92, 0.55)";
        ctx.strokeStyle = "#ff3b5c";
        ctx.lineWidth = 1;
        ctx.fillRect(x0, barY, Math.max(3, x1 - x0), barH);
        ctx.strokeRect(x0, barY, Math.max(3, x1 - x0), barH);
      }
    }

    // Playhead needle
    const px = timeToX(playheadSec, w);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();
  }

  function init(wrap, canvas, callbacks = {}) {
    wrapEl = wrap;
    canvasEl = canvas;
    ctx = canvas.getContext("2d");
    onSeekCb = callbacks.onSeek || null;
    window.addEventListener("resize", resize);

    canvasEl.addEventListener("mousedown", (e) => {
      const rect = canvasEl.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const t = xToTime(x, canvasEl.width);
      playheadSec = t;
      if (onSeekCb) onSeekCb(t);
      draw();
    });
    resize();
  }

  function setCutMap({ durationSec, keep, bad }) {
    if (durationSec && durationSec > 0) videoDuration = durationSec;
    if (Array.isArray(keep)) keepSegments = keep;
    if (Array.isArray(bad)) badSegments = bad;
    draw();
  }

  function setPlayhead(sec) {
    playheadSec = sec;
    draw();
  }

  return { init, setCutMap, setPlayhead, resize };
})();
