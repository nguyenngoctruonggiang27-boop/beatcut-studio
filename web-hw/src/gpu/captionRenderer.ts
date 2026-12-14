import { getCaptionVisualState } from "../engine/captionEngine";
import type { CaptionCue } from "../engine/types";

type Canvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function makeSurface(w: number, h: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(w, h);
  }
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

export class CaptionRenderer {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  private ctx: Canvas2D;
  private width: number;
  private height: number;
  private lastKey = "";
  private hasDrawn = false;

  constructor(w = 1080, h = 1920) {
    this.width = Math.max(2, w | 0);
    this.height = Math.max(2, h | 0);
    this.canvas = makeSurface(this.width, this.height);
    const ctx = this.canvas.getContext("2d") as Canvas2D | null;
    if (!ctx) throw new Error("Không khởi tạo được Canvas2D cho CaptionRenderer.");
    this.ctx = ctx;
  }

  resize(w: number, h: number): void {
    const nw = Math.max(2, w | 0);
    const nh = Math.max(2, h | 0);
    if (nw === this.width && nh === this.height) return;
    this.width = nw;
    this.height = nh;
    this.canvas.width = nw;
    this.canvas.height = nh;
    this.lastKey = "";
  }

  invalidate(): void {
    this.lastKey = "";
  }

  private drawSpacedCentered(
    ctx: Canvas2D,
    text: string,
    centerX: number,
    y: number,
    spacingPx: number
  ): void {
    const anyCtx = ctx as Canvas2D & { letterSpacing?: string };
    if ("letterSpacing" in anyCtx) {
      anyCtx.letterSpacing = `${spacingPx.toFixed(1)}px`;
      ctx.textAlign = "center";
      ctx.fillText(text, centerX, y);
      return;
    }
    ctx.textAlign = "left";
    const chars = Array.from(text);
    const widths = chars.map((ch) => ctx.measureText(ch).width);
    const totalW = widths.reduce((a, b) => a + b, 0) + Math.max(0, chars.length - 1) * spacingPx;
    let curX = centerX - totalW * 0.5;
    for (let i = 0; i < chars.length; i++) {
      ctx.fillText(chars[i], curX, y);
      curX += widths[i] + spacingPx;
    }
  }

  private fitFontSize(ctx: Canvas2D, text: string, startPx: number, maxW: number): number {
    let f = startPx;
    while (f > 14) {
      ctx.font = `300 ${f}px "Be Vietnam Pro","Segoe UI","Helvetica Neue",Arial,sans-serif`;
      const spaced = Math.max(0, text.length - 1) * (0.12 * f);
      if (ctx.measureText(text).width + spaced <= maxW) break;
      f = Math.floor(f * 0.9);
    }
    return f;
  }

  /**
   * Draws active caption cue at `t`. Returns true if pixels were updated
   * (so caller skips redundant WebGL texture uploads when static).
   */
  draw(cues: CaptionCue[], t: number, enabled: boolean): boolean {
    if (!enabled || cues.length === 0) {
      if (this.lastKey === "OFF" && this.hasDrawn) return false;
      this.ctx.clearRect(0, 0, this.width, this.height);
      this.lastKey = "OFF";
      this.hasDrawn = true;
      return true;
    }

    const st = getCaptionVisualState(cues, t);
    if (!st || st.alpha <= 0.004) {
      if (this.lastKey === "NONE" && this.hasDrawn) return false;
      this.ctx.clearRect(0, 0, this.width, this.height);
      this.lastKey = "NONE";
      this.hasDrawn = true;
      return true;
    }

    const qAlpha = Math.round(st.alpha * 200);
    const qBlur = Math.round(st.blurPx01 * 50);
    const qSlide = Math.round(st.slideX * 1000);
    const key = `${st.cue.start}|${st.cue.line1}|${st.cue.line2}|${qAlpha}|${qBlur}|${qSlide}`;
    if (key === this.lastKey && this.hasDrawn) return false;
    this.lastKey = key;
    this.hasDrawn = true;

    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    ctx.clearRect(0, 0, w, h);
    ctx.save();

    const baseF1 = Math.max(18, Math.round(0.036 * h));
    const f1 = this.fitFontSize(ctx, st.cue.line1, baseF1, 0.86 * w);
    const baseF2 = Math.max(15, Math.round(0.88 * f1));
    const f2 = st.cue.line2 ? this.fitFontSize(ctx, st.cue.line2, baseF2, 0.86 * w) : baseF2;

    const y1 = 0.72 * h;
    const y2 = y1 + 1.3 * f1;
    const centerX = 0.5 * w - st.slideX * w;

    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = `rgba(255,255,255,${(0.92 * st.alpha).toFixed(3)})`;
    ctx.shadowColor = `rgba(0,0,0,${(0.55 * st.alpha).toFixed(3)})`;
    ctx.shadowBlur = 10 * (h / 1920);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 2 * (h / 1920);

    const anyCtx = ctx as Canvas2D & { filter?: string };
    if ("filter" in anyCtx) {
      const bPx = st.blurPx01 * 6 * (h / 1920);
      anyCtx.filter = bPx > 0.15 ? `blur(${bPx.toFixed(2)}px)` : "none";
    }

    if (st.cue.line1) {
      ctx.font = `300 ${f1}px "Be Vietnam Pro","Segoe UI","Helvetica Neue",Arial,sans-serif`;
      this.drawSpacedCentered(ctx, st.cue.line1, centerX, y1, 0.12 * f1);
    }
    if (st.cue.line2) {
      ctx.font = `300 ${f2}px "Be Vietnam Pro","Segoe UI","Helvetica Neue",Arial,sans-serif`;
      this.drawSpacedCentered(ctx, st.cue.line2, centerX, y2, 0.12 * f2);
    }

    ctx.restore();
    return true;
  }
}
