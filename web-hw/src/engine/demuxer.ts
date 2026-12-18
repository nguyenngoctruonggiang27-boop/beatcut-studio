import MP4Box, { type MP4ArrayBuffer, type MP4Info, type MP4Sample } from "mp4box";
import type { DemuxedSample, DemuxedVideoTrack, GopRange, TimeInterval } from "./types";

export function resolveTargetFps(srcFps: number): number {
  if (!Number.isFinite(srcFps) || srcFps <= 0) return 30;
  if (srcFps <= 36.0) return 30;
  if (srcFps >= 50.0) return 60;
  return Math.max(24, Math.round(srcFps));
}

/**
 * Given DTS-ordered samples and keepSegments, compute minimal keyframe-aligned GOP index ranges
 * so skipped banner segments are never decoded during export.
 */
export function buildGopDecodeRanges(samples: DemuxedSample[], keepSegments: TimeInterval[]): GopRange[] {
  if (!samples.length || !keepSegments.length) return [];

  const rawRanges: GopRange[] = [];
  for (const seg of keepSegments) {
    const startUs = seg.start * 1_000_000 - 10_000;
    const endUs = seg.end * 1_000_000 + 25_000;

    let firstNeeded = -1;
    let lastNeeded = -1;
    for (let i = 0; i < samples.length; i++) {
      const ts = samples[i].timestampUs;
      if (ts >= startUs && ts <= endUs) {
        if (firstNeeded === -1) firstNeeded = i;
        lastNeeded = i;
      }
    }
    if (firstNeeded === -1) continue;

    // Backtrack to nearest preceding keyframe (DTS <= firstNeeded) for clean decoding
    let gopStart = 0;
    for (let k = firstNeeded; k >= 0; k--) {
      if (samples[k].isKeyframe) {
        gopStart = k;
        break;
      }
    }
    rawRanges.push({ startIdx: gopStart, endIdx: lastNeeded });
  }

  if (!rawRanges.length) return [];
  rawRanges.sort((a, b) => a.startIdx - b.startIdx);

  const merged: GopRange[] = [rawRanges[0]];
  for (let i = 1; i < rawRanges.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = rawRanges[i];
    if (cur.startIdx <= prev.endIdx + 1) {
      prev.endIdx = Math.max(prev.endIdx, cur.endIdx);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Stream local MP4/MOV file in 2MB chunks into MP4Box without loading decoded frames into RAM.
 * Extracts VFR sample timestamps, codec configuration (`avcC`/`hvcC`), width, height, and real FPS.
 */
export async function demuxMp4File(
  file: File,
  onProgress?: (pct: number, msg: string) => void
): Promise<DemuxedVideoTrack> {
  const mp4boxfile = MP4Box.createFile();
  let trackMeta: {
    id: number;
    codec: string;
    width: number;
    height: number;
    durationSec: number;
    hasAudio: boolean;
    description?: Uint8Array;
  } | null = null;
  const collected: MP4Sample[] = [];
  let fatalErr: Error | null = null;

  mp4boxfile.onError = (err: string) => {
    fatalErr = new Error(`Không đọc được cấu trúc MP4/MOV: ${err}`);
  };

  mp4boxfile.onReady = (info: MP4Info) => {
    const vTrack = info.videoTracks[0];
    if (!vTrack || !vTrack.video) {
      fatalErr = new Error("File video không chứa track hình ảnh H.264/HEVC hợp lệ.");
      return;
    }

    let description: Uint8Array | undefined;
    try {
      const trak = mp4boxfile.getTrackById(vTrack.id);
      const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
      const box = entry?.avcC || entry?.hvcC || entry?.vpcC || entry?.av1C;
      if (box) {
        const ds = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
        box.write(ds);
        if (ds.buffer.byteLength > 8) {
          description = new Uint8Array(ds.buffer, 8).slice();
        }
      }
    } catch {
      description = undefined;
    }

    const durSec =
      vTrack.timescale > 0 && vTrack.duration > 0
        ? vTrack.duration / vTrack.timescale
        : info.timescale > 0
          ? info.duration / info.timescale
          : 0;

    trackMeta = {
      id: vTrack.id,
      codec: vTrack.codec,
      width: vTrack.video.width,
      height: vTrack.video.height,
      durationSec: durSec,
      hasAudio: info.audioTracks.length > 0,
      description,
    };

    mp4boxfile.setExtractionOptions(vTrack.id, null, { nbSamples: 2000 });
    mp4boxfile.start();
  };

  mp4boxfile.onSamples = (_trackId: number, _user: unknown, samples: MP4Sample[]) => {
    for (const s of samples) collected.push(s);
  };

  const chunkBytes = 2 * 1024 * 1024;
  let offset = 0;
  while (offset < file.size) {
    if (fatalErr) throw fatalErr;
    const end = Math.min(file.size, offset + chunkBytes);
    const buf = (await file.slice(offset, end).arrayBuffer()) as MP4ArrayBuffer;
    buf.fileStart = offset;
    mp4boxfile.appendBuffer(buf);
    offset = end;
    onProgress?.(Math.min(95, (offset / Math.max(1, file.size)) * 95), "Đang đọc cấu trúc VFR (MP4Box)...");
  }
  mp4boxfile.flush();
  if (fatalErr) throw fatalErr;
  if (!trackMeta) {
    throw new Error("Không tìm thấy metadata video (hãy dùng file MP4 hoặc MOV chuẩn).");
  }

  const meta = trackMeta as {
    id: number;
    codec: string;
    width: number;
    height: number;
    durationSec: number;
    hasAudio: boolean;
    description?: Uint8Array;
  };
  if (collected.length === 0) {
    throw new Error("Không trích xuất được mẫu khung hình nào từ video.");
  }

  // Normalize CTS baseline so timeline always begins cleanly at 0 even for OBS Hybrid MP4 with negative CTS
  let minCts = Infinity;
  let maxCtsEnd = -Infinity;
  const firstScale = collected[0]?.timescale;
  const tsScale = Number.isFinite(firstScale) && firstScale > 0 ? firstScale : 90000;
  for (const s of collected) {
    if (!Number.isFinite(s.cts)) continue;
    if (s.cts < minCts) minCts = s.cts;
    const dur = Number.isFinite(s.duration) ? s.duration : 0;
    if (s.cts + dur > maxCtsEnd) maxCtsEnd = s.cts + dur;
  }
  if (!Number.isFinite(minCts)) minCts = 0;
  if (!Number.isFinite(maxCtsEnd) || maxCtsEnd < minCts) maxCtsEnd = minCts;

  const samples: DemuxedSample[] = collected.map((s) => {
    const scale = Number.isFinite(s.timescale) && s.timescale > 0 ? s.timescale : tsScale;
    const rawCts = Number.isFinite(s.cts) ? s.cts : minCts;
    const rawDur = Number.isFinite(s.duration) && s.duration > 0 ? s.duration : Math.round(scale / 30);
    return {
      data: s.data,
      timestampUs: Math.max(0, Math.round(((rawCts - minCts) / scale) * 1_000_000)),
      durationUs: Math.max(1, Math.round((rawDur / scale) * 1_000_000)),
      isKeyframe: Boolean(s.is_sync),
    };
  });

  const computedDur = (maxCtsEnd - minCts) / tsScale;
  const safeMetaDur = Number.isFinite(meta.durationSec) && meta.durationSec > 0 ? meta.durationSec : 0;
  const durationSec = computedDur > 0.1 ? computedDur : safeMetaDur;
  const realFps = durationSec > 0 ? Math.min(240, Math.max(1, samples.length / durationSec)) : 30;

  onProgress?.(100, `Đã nạp track ${meta.width}x${meta.height} @ ${realFps.toFixed(1)}fps (${samples.length} frames)`);
  return {
    file,
    codec: meta.codec,
    description: meta.description,
    width: meta.width,
    height: meta.height,
    durationSec,
    fps: realFps,
    hasAudio: meta.hasAudio,
    samples,
  };
}
