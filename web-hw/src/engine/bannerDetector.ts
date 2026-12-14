import { buildGopDecodeRanges } from "./demuxer";
import type { DemuxedVideoTrack, TimeInterval } from "./types";
import {
  seekHtmlVideo,
  selectVideoDecoderConfig,
  withDetachedHtmlVideo,
} from "./videoDecoderFallback";

/**
 * Port of Python `_classify_bad_frame` (detector/banner_cutter.py).
 * Expects RGBA bytes from a downscaled ~320x180 OffscreenCanvas/Canvas.
 */
export function classifyBadFrameRGBA(rgba: Uint8ClampedArray, width: number, height: number): string | null {
  const totalPixels = Math.max(1, width * height);
  let sumLuma = 0;
  let sumLumaSq = 0;

  let bandGoldCount = 0;
  let fullGoldCount = 0;
  let purpleCount = 0;

  const bandY0 = Math.floor(height * 0.05);
  const bandY1 = Math.floor(height * 0.55);
  const bandPixels = Math.max(1, (bandY1 - bandY0) * width);

  for (let y = 0; y < height; y++) {
    const inBand = y >= bandY0 && y < bandY1;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];

      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      sumLuma += luma;
      sumLumaSq += luma * luma;

      // RGB -> OpenCV-scale HSV (H: 0..180, S: 0..255, V: 0..255)
      const cmax = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const cmin = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const delta = cmax - cmin;
      const v = cmax;
      const s = cmax > 0 ? (delta * 255) / cmax : 0;

      let h = 0;
      if (delta > 0) {
        if (cmax === r) {
          h = 30 * (((g - b) / delta + 6) % 6);
        } else if (cmax === g) {
          h = 30 * ((b - r) / delta + 2);
        } else {
          h = 30 * ((r - g) / delta + 4);
        }
      }

      // Gold/Yellow banner: H 16..38, S >= 110, V >= 130
      if (h >= 16 && h <= 38 && s >= 110 && v >= 130) {
        fullGoldCount++;
        if (inBand) bandGoldCount++;
      }

      // Purple HIGHLIGHT splash: H 125..165, S >= 75, V >= 60
      if (h >= 125 && h <= 165 && s >= 75 && v >= 60) {
        purpleCount++;
      }
    }
  }

  const meanLuma = sumLuma / totalPixels;
  const variance = Math.max(0, sumLumaSq / totalPixels - meanLuma * meanLuma);
  const stdLuma = Math.sqrt(variance);
  if (meanLuma < 18.0 && stdLuma < 22.0) {
    return "black_screen";
  }

  const bandRatio = bandGoldCount / bandPixels;
  const fullGoldRatio = fullGoldCount / totalPixels;
  if (bandRatio >= 0.14 || fullGoldRatio >= 0.18) {
    return "yellow_banner";
  }

  if (purpleCount / totalPixels >= 0.22) {
    return "purple_highlight";
  }

  return null;
}

export function mergeBadHits(
  hits: TimeInterval[],
  mergeGapSec = 0.35,
  minBadSec = 0.15
): TimeInterval[] {
  const merged: TimeInterval[] = [];
  for (const hit of hits) {
    if (hit.end <= hit.start) continue;
    const prev = merged[merged.length - 1];
    if (prev && hit.start - prev.end <= mergeGapSec) {
      prev.end = Math.max(prev.end, hit.end);
    } else {
      merged.push({
        start: Number(hit.start.toFixed(4)),
        end: Number(hit.end.toFixed(4)),
        label: hit.label,
      });
    }
  }
  return merged.filter((s) => s.end - s.start >= minBadSec);
}

export function invertBadToKeepSegments(
  badSegments: TimeInterval[],
  durationSec: number,
  minKeepSec = 0.25
): TimeInterval[] {
  const dur = Math.max(0, durationSec);
  if (dur <= 0) return [];
  const maxEnd = Math.max(0, dur - 1e-3);
  const sortedBad = [...badSegments].sort((a, b) => a.start - b.start || a.end - b.end);

  const keep: TimeInterval[] = [];
  let cursor = 0;

  for (const bad of sortedBad) {
    const bStart = Math.max(cursor, Math.min(maxEnd, bad.start));
    const bEnd = Math.max(bStart, Math.min(dur, bad.end));
    const segEnd = Math.floor(Math.min(bStart, maxEnd) * 60) / 60;
    if (segEnd - cursor >= minKeepSec) {
      keep.push({
        start: Number(cursor.toFixed(6)),
        end: Number(segEnd.toFixed(6)),
        label: "clean",
      });
    }
    cursor = Math.max(cursor, bEnd);
  }

  const tailEnd = Math.floor(maxEnd * 60) / 60;
  if (tailEnd - cursor >= minKeepSec) {
    keep.push({
      start: Number(cursor.toFixed(6)),
      end: Number(tailEnd.toFixed(6)),
      label: "clean",
    });
  }

  if (keep.length === 0 && sortedBad.length === 0 && tailEnd >= minKeepSec) {
    keep.push({ start: 0, end: Number(tailEnd.toFixed(6)), label: "clean" });
  }
  return keep;
}

export function validateKeepSegments(keepSegments: TimeInterval[], videoDurationSec: number): void {
  if (!keepSegments.length) {
    throw new Error("Không còn phân đoạn gameplay sạch nào sau khi lọc banner/màn đen.");
  }
  const eps = 0.05;
  let totalKeep = 0;
  let prevEnd = 0;
  for (let i = 0; i < keepSegments.length; i++) {
    const seg = keepSegments[i];
    if (seg.start < -1e-4 || seg.end <= seg.start) {
      throw new Error(`Segment #${i} không hợp lệ.`);
    }
    if (seg.end > videoDurationSec + eps) {
      throw new Error(`Segment #${i} vượt quá thời lượng video gốc.`);
    }
    if (seg.end > videoDurationSec) {
      seg.end = Math.max(seg.start + 1 / 60, videoDurationSec - 1e-4);
    }
    if (i > 0 && seg.start < prevEnd - 1e-4) {
      throw new Error(`Vi phạm chống chồng/lặp cảnh tại segment #${i}.`);
    }
    if (i > 0 && seg.start < prevEnd) {
      seg.start = prevEnd;
    }
    prevEnd = seg.end;
    totalKeep += Math.max(0, seg.end - seg.start);
  }
  if (totalKeep > videoDurationSec + eps) {
    throw new Error("Tổng thời lượng đoạn sạch vượt quá video gốc.");
  }
}

function makeCanvas2D(w: number, h: number): {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
} {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Không khởi tạo được Canvas 2D để quét banner.");
  return { canvas, ctx };
}

async function scanBannersViaHtmlVideo(
  track: DemuxedVideoTrack,
  scanW: number,
  scanH: number,
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  onProgress?: (pct: number, msg: string) => void,
  signal?: AbortSignal
): Promise<TimeInterval[]> {
  const stepSec = 0.25; // 4 fps via HTMLVideoElement seek
  const totalSteps = Math.max(1, Math.ceil(track.durationSec / stepSec));
  const rawHits: TimeInterval[] = [];

  await withDetachedHtmlVideo(track.file, async (video) => {
    for (let i = 0; i < totalSteps; i++) {
      if (signal?.aborted) throw new Error("Đã hủy quét banner.");
      const tSec = Math.min(Math.max(0, track.durationSec - 0.02), i * stepSec);
      await seekHtmlVideo(video, tSec);
      ctx.drawImage(video, 0, 0, scanW, scanH);
      const img = ctx.getImageData(0, 0, scanW, scanH);
      const label = classifyBadFrameRGBA(img.data, scanW, scanH);
      if (label) {
        rawHits.push({
          start: tSec,
          end: Math.min(track.durationSec, tSec + stepSec),
          label,
        });
      }
      if (onProgress && i % 8 === 0) {
        const pct = Math.min(95, ((i + 1) / totalSteps) * 95);
        onProgress(pct, `Đang quét banner HTMLVideo (${pct.toFixed(0)}%)...`);
      }
    }
  });
  return rawHits;
}

/**
 * Hardware-accelerated banner scan using WebCodecs VideoDecoder + 320x180 OffscreenCanvas (~5 fps),
 * with automatic Software WebCodecs (Tier 2) and HTMLVideoElement (Tier 3) fallback.
 */
export async function scanBannersHardware(
  track: DemuxedVideoTrack,
  onProgress?: (pct: number, msg: string) => void,
  signal?: AbortSignal
): Promise<{ badSegments: TimeInterval[]; keepSegments: TimeInterval[] }> {
  const scanW = 320;
  const scanH = Math.max(90, Math.round((track.height / Math.max(1, track.width)) * scanW) & ~1);
  const { ctx } = makeCanvas2D(scanW, scanH);

  const sampleStepUs = 200_000; // 5 fps
  const stepSec = 0.2;
  let nextSampleUs = 0;
  let rawHits: TimeInterval[] = [];

  const decSel =
    track.decodeMode === "html_video" || track.samples.length === 0
      ? null
      : await selectVideoDecoderConfig(track);

  if (!decSel) {
    rawHits = await scanBannersViaHtmlVideo(track, scanW, scanH, ctx, onProgress, signal);
    const badSegments = mergeBadHits(rawHits, 0.35, 0.15);
    const keepSegments = invertBadToKeepSegments(badSegments, track.durationSec, 0.25);
    validateKeepSegments(keepSegments, track.durationSec);
    onProgress?.(100, `Xong quét banner: giữ ${keepSegments.length} đoạn sạch, loại ${badSegments.length} đoạn.`);
    return { badSegments, keepSegments };
  }

  let decodeErr: Error | null = null;
  const decoder = new VideoDecoder({
    output(frame: VideoFrame) {
      try {
        const tsUs = frame.timestamp ?? 0;
        if (tsUs >= nextSampleUs) {
          ctx.drawImage(frame, 0, 0, scanW, scanH);
          const img = ctx.getImageData(0, 0, scanW, scanH);
          const label = classifyBadFrameRGBA(img.data, scanW, scanH);
          const tSec = tsUs / 1_000_000;
          if (label) {
            rawHits.push({
              start: tSec,
              end: Math.min(track.durationSec, tSec + stepSec),
              label,
            });
          }
          nextSampleUs = tsUs + sampleStepUs;
        }
      } finally {
        frame.close();
      }
    },
    error(err: DOMException) {
      decodeErr = new Error(`Lỗi VideoDecoder khi quét banner: ${err.message}`);
    },
  });

  decoder.configure(decSel.config);
  const samples = track.samples;
  // Find keyframe before every 0.2s target or just feed whole stream with backpressure
  const ranges = buildGopDecodeRanges(samples, [{ start: 0, end: track.durationSec, label: "all" }]);
  const total = samples.length;
  let fed = 0;

  try {
    for (const r of ranges) {
      for (let i = r.startIdx; i <= r.endIdx; i++) {
        if (signal?.aborted) throw new Error("Đã hủy quét banner.");
        if (decodeErr) throw decodeErr;
        while (decoder.decodeQueueSize > 8) {
          if (signal?.aborted) throw new Error("Đã hủy quét banner.");
          await new Promise((res) => setTimeout(res, 4));
        }
        const s = samples[i];
        decoder.decode(
          new EncodedVideoChunk({
            type: s.isKeyframe ? "key" : "delta",
            timestamp: s.timestampUs,
            duration: s.durationUs,
            data: s.data,
          })
        );
        fed++;
        if (onProgress && fed % 45 === 0) {
          const pct = Math.min(95, (fed / Math.max(1, total)) * 95);
          onProgress(pct, `Đang quét banner GPU (${pct.toFixed(0)}%)...`);
        }
      }
    }
    await decoder.flush();
    if (decodeErr) throw decodeErr;
  } finally {
    if (decoder.state !== "closed") {
      decoder.close();
    }
  }

  const badSegments = mergeBadHits(rawHits, 0.35, 0.15);
  const keepSegments = invertBadToKeepSegments(badSegments, track.durationSec, 0.25);
  validateKeepSegments(keepSegments, track.durationSec);
  onProgress?.(100, `Xong quét banner: giữ ${keepSegments.length} đoạn sạch, loại ${badSegments.length} đoạn.`);
  return { badSegments, keepSegments };
}
