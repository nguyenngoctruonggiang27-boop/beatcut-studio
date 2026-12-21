/* Interactive Cut-Map Timeline Canvas: Green kept vs Red cut segments (click toggles Keep/Cut) */
window.BeatCutTimeline = (() => {
  let wrapEl = null;
  let canvasEl = null;
  let ctx = null;
  let videoDuration = 10;
  let segments = [];
  let selectedIdx = -1;
  let playheadSec = 0;
  let onSeekCb = null;
  let onSegmentsChangeCb = null;

  function timeToX(sec, w) {
    return (sec / Math.max(0.5, videoDuration)) * w;
  }

  function xToTime(x, w) {
    return Math.max(0, Math.min(videoDuration, (x / Math.max(1, w)) * videoDuration));
  }

  function notifyChange(fromUser = true) {
    if (onSegmentsChangeCb) {
      onSegmentsChangeCb(segments, selectedIdx, fromUser);
    }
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

    if (!segments.length) {
      ctx.fillStyle = "#141924";
      ctx.fillRect(0, barY, w, barH);
      ctx.fillStyle = "#5a667e";
      ctx.font = "11.5px Segoe UI, sans-serif";
      ctx.fillText("Bấm 'Tự cắt cảnh thừa 1.0x' để hiện bản đồ cắt (Bấm đoạn Xanh/Đỏ để đảo Giữ ↔ Cắt)", 12, barY + barH / 2 + 4);
    } else {
      segments.forEach((seg, idx) => {
        const x0 = timeToX(seg.start, w);
        const x1 = timeToX(seg.end, w);
        const bw = Math.max(4, x1 - x0);
        if (seg.keep) {
          ctx.fillStyle = "rgba(0, 229, 160, 0.34)";
          ctx.strokeStyle = "#00e5a0";
        } else {
          ctx.fillStyle = "rgba(255, 59, 92, 0.58)";
          ctx.strokeStyle = "#ff3b5c";
        }
        ctx.lineWidth = idx === selectedIdx ? 2 : 1;
        ctx.fillRect(x0, barY, bw, barH);
        ctx.strokeRect(x0, barY, bw, barH);
        if (idx === selectedIdx) {
          ctx.strokeStyle = "#f5c542";
          ctx.lineWidth = 2;
          ctx.strokeRect(x0 + 1, barY + 1, Math.max(2, bw - 2), Math.max(4, barH - 2));
        }
      });
    }

    const px = timeToX(playheadSec, w);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();
  }

  function init(wrap, canvas, callbacks = {}) {
    if (!wrap || !canvas) return;
    wrapEl = wrap;
    canvasEl = canvas;
    ctx = canvas.getContext("2d");
    onSeekCb = callbacks.onSeek || null;
    onSegmentsChangeCb = callbacks.onSegmentsChange || null;
    window.addEventListener("resize", resize);

    canvasEl.addEventListener("pointerdown", (e) => {
      const rect = canvasEl.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const t = xToTime(x, Math.max(1, rect.width));
      playheadSec = t;
      if (onSeekCb) onSeekCb(t);

      const hitIdx = segments.findIndex((s) => t >= s.start && t <= s.end);
      if (hitIdx >= 0) {
        selectedIdx = hitIdx;
        if (segments.length > 1 && window.BeatCutDualHW?.toggleSegmentKeep) {
          segments = window.BeatCutDualHW.toggleSegmentKeep(segments, hitIdx);
        }
        notifyChange();
      }
      draw();
    });
    resize();
  }

  function setCutMap({ durationSec, keep, bad }) {
    if (durationSec && durationSec > 0) videoDuration = durationSec;
    const hw = window.BeatCutDualHW;
    if (hw && typeof hw.buildTimelineSegments === "function") {
      segments = hw.buildTimelineSegments(keep || [], bad || [], videoDuration);
    } else {
      const raw = [
        ...(keep || []).map((s) => ({ start: s.start, end: s.end, keep: true, label: "clean" })),
        ...(bad || []).map((s) => ({ start: s.start, end: s.end, keep: false, label: "banner" })),
      ].sort((a, b) => a.start - b.start);
      segments = raw;
    }
    selectedIdx = segments.length > 0 ? 0 : -1;
    notifyChange(false);
    draw();
  }

  function toggleSelected() {
    if (selectedIdx < 0 || selectedIdx >= segments.length) return;
    if (window.BeatCutDualHW?.toggleSegmentKeep) {
      segments = window.BeatCutDualHW.toggleSegmentKeep(segments, selectedIdx);
    } else {
      segments[selectedIdx].keep = !segments[selectedIdx].keep;
    }
    notifyChange();
    draw();
  }

  function nudgeSelected(edge, deltaSec) {
    if (selectedIdx < 0 || selectedIdx >= segments.length) return;
    if (window.BeatCutDualHW?.nudgeSegmentEdge) {
      segments = window.BeatCutDualHW.nudgeSegmentEdge(segments, selectedIdx, edge, deltaSec, videoDuration);
      notifyChange();
      draw();
    }
  }

  function setPlayhead(sec) {
    playheadSec = sec;
    draw();
  }

  return {
    init,
    setCutMap,
    setPlayhead,
    resize,
    toggleSelected,
    nudgeSelected,
    getSegments: () => segments,
    getSelectedIndex: () => selectedIdx,
  };
})();
