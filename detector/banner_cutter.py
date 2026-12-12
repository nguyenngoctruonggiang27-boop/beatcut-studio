"""Linear 1.0x Banner Cutter for Instant Clean Cut mode (no loops, no slow-mo, zero overlap)."""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Callable

import cv2
import numpy as np

from bootstrap.ffmpeg_utils import probe_media
from core.models import (
    AspectMode,
    ColorFilterId,
    ImpactMode,
    MediaInfo,
    MusicStartMode,
    SegmentEffects,
    TimeInterval,
    TimelineSegment,
    TimelineSpec,
    VelocityPoint,
    floor_to_frame_sec,
    sec_to_us,
    snap_to_frame_sec,
)
from detector.proxy_stream import iter_proxy_frames


def _classify_bad_frame(frame_bgr: np.ndarray) -> str | None:
    """Detect gold kill banner, purple HIGHLIGHT splash, or black transition frame."""
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    mean_luma = float(np.mean(gray))
    std_luma = float(np.std(gray))
    if mean_luma < 18.0 and std_luma < 22.0:
        return "black_screen"

    hsv = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2HSV)
    h, w = hsv.shape[:2]

    # Gold / Yellow 'DIỆT LIÊN HOÀN' banner typically occupies upper/center HUD or full splash
    gold_mask = cv2.inRange(hsv, np.array([16, 110, 130], dtype=np.uint8), np.array([38, 255, 255], dtype=np.uint8))
    band_y0 = int(h * 0.05)
    band_y1 = int(h * 0.55)
    band_ratio = float(np.count_nonzero(gold_mask[band_y0:band_y1, :])) / max(1, (band_y1 - band_y0) * w)
    full_gold_ratio = float(np.count_nonzero(gold_mask)) / max(1, h * w)
    if band_ratio >= 0.14 or full_gold_ratio >= 0.18:
        return "yellow_banner"

    # Purple 'HIGHLIGHT' splash screen
    purple_mask = cv2.inRange(hsv, np.array([125, 75, 60], dtype=np.uint8), np.array([165, 255, 255], dtype=np.uint8))
    purple_ratio = float(np.count_nonzero(purple_mask)) / max(1, h * w)
    if purple_ratio >= 0.22:
        return "purple_highlight"

    return None


def detect_bad_segments(
    video_path: str | Path,
    *,
    proxy_fps: int = 10,
    merge_gap_sec: float = 0.35,
    min_bad_sec: float = 0.15,
    progress_cb: Callable[[float, str], None] | None = None,
) -> tuple[MediaInfo, list[TimeInterval]]:
    """Scan video linearly at 480p proxy and return bad intervals (banners/black screens)."""
    probe = probe_media(video_path)
    media_info = MediaInfo(
        path=probe.path,
        duration_sec=probe.duration_sec,
        width=probe.width,
        height=probe.height,
        fps=probe.fps,
        is_vfr=probe.is_vfr,
        has_audio=probe.has_audio,
        sample_rate=probe.sample_rate,
    )
    if progress_cb:
        progress_cb(5.0, "Đang quét banner vàng / tím / màn đen (1.0x tuyến tính)...")

    step = 1.0 / float(proxy_fps)
    raw_hits: list[tuple[float, float, str]] = []
    safe_dur = max(0.1, probe.duration_sec)

    for idx, t_sec, frame in iter_proxy_frames(video_path, proxy_fps=proxy_fps, max_height=480):
        label = _classify_bad_frame(frame)
        if label is not None:
            raw_hits.append((t_sec, min(probe.duration_sec, t_sec + step), label))
        if progress_cb and idx % 15 == 0:
            pct = 5.0 + min(90.0, (t_sec / safe_dur) * 90.0)
            progress_cb(pct, f"Đang quét cắt banner ({pct:.0f}%)...")

    merged: list[TimeInterval] = []
    for st, en, lbl in raw_hits:
        if en <= st:
            continue
        if merged and (st - merged[-1].end) <= merge_gap_sec:
            merged[-1] = TimeInterval(start=merged[-1].start, end=max(merged[-1].end, en), label=merged[-1].label)
        else:
            merged.append(TimeInterval(start=round(st, 4), end=round(en, 4), label=lbl))

    bad_segments = [seg for seg in merged if (seg.end - seg.start) >= min_bad_sec]
    if progress_cb:
        progress_cb(100.0, f"Hoàn tất quét banner: loại {len(bad_segments)} đoạn chuyển cảnh.")
    return media_info, bad_segments


def invert_bad_to_keep_segments(
    bad_segments: list[TimeInterval],
    duration_sec: float,
    *,
    min_keep_sec: float = 0.25,
) -> list[TimeInterval]:
    """Invert bad intervals into strictly chronological, non-overlapping clean gameplay segments."""
    dur = max(0.0, float(duration_sec))
    if dur <= 0.0:
        return []

    max_end = max(0.0, dur - 1e-3)
    sorted_bad = sorted(bad_segments, key=lambda b: (b.start, b.end))
    keep: list[TimeInterval] = []
    cursor = 0.0

    for bad in sorted_bad:
        b_start = max(cursor, min(max_end, float(bad.start)))
        b_end = max(b_start, min(dur, float(bad.end)))
        seg_end = floor_to_frame_sec(min(b_start, max_end), 60)
        if (seg_end - cursor) >= min_keep_sec:
            keep.append(TimeInterval(start=round(cursor, 6), end=round(seg_end, 6), label="clean"))
        cursor = max(cursor, b_end)

    tail_end = floor_to_frame_sec(max_end, 60)
    if (tail_end - cursor) >= min_keep_sec:
        keep.append(TimeInterval(start=round(cursor, 6), end=round(tail_end, 6), label="clean"))

    if not keep and not sorted_bad and tail_end >= min_keep_sec:
        keep.append(TimeInterval(start=0.0, end=round(tail_end, 6), label="clean"))

    return keep


def validate_keep_segments(keep_segments: list[TimeInterval], video_duration_sec: float) -> None:
    """Enforce strict chronological order, zero overlap, zero loop, and clamp tiny float epsilon."""
    if not keep_segments:
        raise ValueError("Không còn phân đoạn gameplay sạch nào sau khi lọc banner/màn đen.")

    eps = 0.05
    total_keep = 0.0
    prev_end = 0.0
    for idx, seg in enumerate(keep_segments):
        if seg.start < -1e-4 or seg.end <= seg.start:
            raise ValueError(f"Segment #{idx} không hợp lệ: start={seg.start}, end={seg.end}")
        if seg.end > video_duration_sec + eps:
            raise ValueError(f"Segment #{idx} vượt quá thời lượng video gốc ({seg.end} > {video_duration_sec})")
        if seg.end > video_duration_sec:
            seg.end = max(seg.start + (1.0 / 60.0), float(video_duration_sec) - 1e-4)
        if idx > 0 and seg.start < prev_end - 1e-4:
            raise ValueError(
                f"Vi phạm chống chồng/lặp cảnh tại segment #{idx}: start={seg.start} < prev_end={prev_end}"
            )
        if idx > 0 and seg.start < prev_end:
            seg.start = prev_end
        prev_end = seg.end
        total_keep += max(0.0, seg.end - seg.start)

    if total_keep > video_duration_sec + eps:
        raise ValueError(
            f"Tổng thời lượng đoạn sạch ({total_keep:.3f}s) vượt quá video gốc ({video_duration_sec:.3f}s)."
        )


def build_instant_clean_timeline(
    *,
    video_info: MediaInfo,
    audio_info: MediaInfo | None,
    keep_segments: list[TimeInterval],
    project_name: str = "BeatCut_AnNgay",
    game_volume: float = 0.35,
    music_volume: float = 1.0,
    aspect_mode: AspectMode = "original",
    impact_mode: ImpactMode = "none",
    pan_x: float = 0.0,
    color_filter: ColorFilterId = "none",
    color_intensity: float = 0.75,
    game_audio_offset_ms: int = 0,
    music_start_mode: MusicStartMode = "hype_drop",
    audio_offset_sec: float = 0.0,
) -> TimelineSpec:
    """Build strictly linear 1.0x TimelineSpec from keep_segments (zero speed change, zero loop)."""
    validate_keep_segments(keep_segments, video_info.duration_sec)

    safe_limit = max(0.0, video_info.duration_sec - 1e-3)
    segments: list[TimelineSegment] = []
    target_cursor = 0.0
    for idx, interval in enumerate(keep_segments):
        s_start = snap_to_frame_sec(min(interval.start, safe_limit), 60)
        s_end = floor_to_frame_sec(min(interval.end, safe_limit), 60)
        dur = floor_to_frame_sec(s_end - s_start, 60)
        if dur < (1.0 / 60.0):
            continue

        t_start = snap_to_frame_sec(target_cursor, 60)
        t_mid_s = snap_to_frame_sec(s_start + dur * 0.5, 60)
        t_mid_t = snap_to_frame_sec(t_start + dur * 0.5, 60)

        segments.append(
            TimelineSegment(
                segment_id=f"clean_{idx + 1:02d}_{uuid.uuid4().hex[:6]}",
                highlight_id=f"clean_{idx + 1:02d}",
                beat_kind="MAIN_BEAT",
                source_start_sec=round(s_start, 6),
                source_duration_sec=round(dur, 6),
                source_impact_sec=round(t_mid_s, 6),
                target_start_sec=round(t_start, 6),
                target_duration_sec=round(dur, 6),
                target_impact_sec=round(t_mid_t, 6),
                source_start_us=sec_to_us(s_start),
                source_duration_us=sec_to_us(dur),
                source_impact_us=sec_to_us(t_mid_s),
                target_start_us=sec_to_us(t_start),
                target_duration_us=sec_to_us(dur),
                target_impact_us=sec_to_us(t_mid_t),
                speed_curve=[VelocityPoint(x=0.0, y=1.0), VelocityPoint(x=1.0, y=1.0)],
                effects=SegmentEffects(
                    flash=False,
                    zoom_punch=False,
                    zoom_peak=1.0,
                    shake=False,
                    shake_px=0.0,
                    crop_9_16=False,
                ),
            )
        )
        target_cursor = round(t_start + dur, 6)

    if not segments:
        raise ValueError("Không tạo được segment sạch hợp lệ nào.")

    total_dur = snap_to_frame_sec(target_cursor, 60)
    if total_dur > video_info.duration_sec + 0.05:
        raise ValueError("Tổng thời lượng timeline 1.0x vượt quá video gốc.")

    safe_audio = audio_info or MediaInfo(
        path="", duration_sec=0.0, width=0, height=0, fps=0.0, is_vfr=False, has_audio=False, sample_rate=0
    )

    safe_audio_offset = max(0.0, float(audio_offset_sec))
    if safe_audio and safe_audio.duration_sec > 0.5:
        safe_audio_offset = min(safe_audio_offset, max(0.0, safe_audio.duration_sec - 0.5))

    return TimelineSpec(
        project_name=project_name,
        fps=60,
        style_preset="instant_clean_cut",
        aspect_mode=aspect_mode,
        impact_mode=impact_mode,
        pan_x=max(-1.0, min(1.0, float(pan_x))),
        color_filter=color_filter,
        color_intensity=max(0.0, min(1.0, float(color_intensity))),
        audio_offset_sec=round(safe_audio_offset, 4),
        total_duration_sec=round(total_dur, 6),
        total_duration_us=sec_to_us(total_dur),
        game_volume=max(0.0, min(2.0, float(game_volume))),
        music_volume=max(0.0, min(2.0, float(music_volume))),
        game_audio_offset_ms=max(-600, min(600, int(game_audio_offset_ms))),
        music_start_mode=music_start_mode,
        video=video_info,
        audio=safe_audio,
        segments=segments,
        beats=[],
        highlights=[],
    )
