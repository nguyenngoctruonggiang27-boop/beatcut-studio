/* Interactive ROI Grabber overlay on HTML5 Video */
window.BeatCutROI = (() => {
  let active = false;
  let videoEl = null;
  let canvasEl = null;
  let ctx = null;
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let currentROI = null; // { x, y, w, h } normalized 0..1

  function syncCanvasBounds() {
    if (!videoEl || !canvasEl) return;
    const rect = videoEl.getBoundingClientRect();
    const parentRect = videoEl.parentElement.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    canvasEl.width = w;
    canvasEl.height = h;
    canvasEl.style.left = `${rect.left - parentRect.left}px`;
    canvasEl.style.top = `${rect.top - parentRect.top}px`;
    canvasEl.style.width = `${w}px`;
    canvasEl.style.height = `${h}px`;
    draw();
  }

  function draw() {
    if (!ctx || !canvasEl) return;
    ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
    if (!active) return;

    ctx.fillStyle = "rgba(10, 12, 16, 0.25)";
    ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);

    if (currentROI) {
      const rx = currentROI.x * canvasEl.width;
      const ry = currentROI.y * canvasEl.height;
      const rw = currentROI.w * canvasEl.width;
      const rh = currentROI.h * canvasEl.height;

      ctx.clearRect(rx, ry, rw, rh);
      ctx.strokeStyle = "#00e5a0";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);

      ctx.fillStyle = "#00e5a0";
      ctx.font = "bold 11px Consolas, monospace";
      ctx.fillText("VÙNG ROI KILLFEED / HEADSHOT", rx + 4, Math.max(14, ry - 6));
    }
  }

  function getNormCoords(evt) {
    const rect = canvasEl.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (evt.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (evt.clientY - rect.top) / Math.max(1, rect.height)));
    return { x, y };
  }

  function init(video, canvas, onChange) {
    videoEl = video;
    canvasEl = canvas;
    ctx = canvas.getContext("2d");

    window.addEventListener("resize", () => {
      if (active) syncCanvasBounds();
    });

    canvasEl.addEventListener("mousedown", (e) => {
      if (!active) return;
      dragging = true;
      const p = getNormCoords(e);
      startX = p.x;
      startY = p.y;
      currentROI = { x: startX, y: startY, w: 0.01, h: 0.01 };
      draw();
    });

    window.addEventListener("mousemove", (e) => {
      if (!active || !dragging) return;
      const p = getNormCoords(e);
      const x = Math.min(startX, p.x);
      const y = Math.min(startY, p.y);
      const w = Math.max(0.02, Math.abs(p.x - startX));
      const h = Math.max(0.02, Math.abs(p.y - startY));
      currentROI = { x, y, w: Math.min(1 - x, w), h: Math.min(1 - y, h) };
      draw();
      if (onChange) onChange(currentROI);
    });

    window.addEventListener("mouseup", () => {
      if (!active || !dragging) return;
      dragging = false;
      draw();
      if (onChange && currentROI) onChange(currentROI);
    });
  }

  function setActive(flag) {
    active = Boolean(flag);
    if (!canvasEl) return;
    if (active) {
      if (videoEl && !videoEl.paused) videoEl.pause();
      canvasEl.classList.remove("hidden");
      canvasEl.classList.add("active");
      syncCanvasBounds();
    } else {
      canvasEl.classList.remove("active");
      canvasEl.classList.add("hidden");
      currentROI = null;
      draw();
    }
  }

  function getROI() {
    return currentROI;
  }

  function isActive() {
    return active;
  }

  return { init, setActive, getROI, isActive, syncCanvasBounds };
})();
