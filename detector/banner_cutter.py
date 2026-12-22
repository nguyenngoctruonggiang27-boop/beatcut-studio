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
from detector.proxy_stream import iter_banner_roi_frames


def _classify_bad_frame(frame_bgr: np.ndarray) -> str | None:
    """Detect gold kill banner, purple HIGHLIGHT splash, or black transition frame on the ROI band."""
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    mean_luma = float(np.mean(gray))
    std_luma = float(np.std(gray))
    if mean_luma < 18.0 and std_luma < 22.0:
        return "black_screen"

    hsv = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2HSV)
    h, w = hsv.shape[:2]

    # ROI frame covers top 60% of the source video; upper/center banner band maps to ~8%..92% of ROI height
    gold_mask = cv2.inRange(hsv, np.array([16, 110, 130], dtype=np.uint8), np.array([38, 255, 255], dtype=np.uint8))
    band_y0 = int(h * 0.08)
    band_y1 = max(band_y0 + 1, int(h * 0.92))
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


def _refine_boundary_window(
    video_path: str | Path,
    probe,
    *,
    center_sec: float,
    half_window_sec: float = 0.4,
    fine_fps: float = 15.0,
    edge: str = "start",
    fallback_sec: float = 0.0,
) -> float:
    """Snap a coarse transition boundary to ~0.07-0.1s using a tiny targeted FFmpeg seek at fine_fps."""
    dur = max(0.1, float(probe.duration_sec))
    win_start = max(0.0, center_sec - half_window_sec)
    win_end = min(dur, center_sec + half_window_sec)
    win_dur = win_end - win_start
    if win_dur < 0.05:
        return fallback_sec

    fine_step = 1.0 / max(1.0, float(fine_fps))
    bad_times: list[float] = []
    for _idx, t_sec, frame in iter_banner_roi_frames(
        video_path,
        fps=fine_fps,
        crop_ratio=0.60,
        target_w=320,
        start_sec=win_start,
        duration_sec=win_dur,
        probe=probe,
    ):
        if _classify_bad_frame(frame) is not None:
            bad_times.append(t_sec)

    if not bad_times:
        return fallback_sec
    if edge == "start":
        return max(0.0, min(dur, round(bad_times[0], 4)))
    return max(0.0, min(dur, round(min(dur, bad_times[-1] + fine_step), 4)))


def detect_bad_segments(
    video_path: str | Path,
    *,
    proxy_fps: int = 3,
    fine_fps: int = 15,
    merge_gap_sec: float = 0.35,
    min_bad_sec: float = 0.15,
    progress_cb: Callable[[float, str], None] | None = None,
) -> tuple[MediaInfo, list[TimeInterval]]:
    """2-pass ultra-fast banner scan: coarse 3fps ROI band + targeted ±0.4s 15fps boundary refinement."""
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
        progress_cb(5.0, "Đang quét nhanh banner vàng / tím / màn đen...")

    coarse_fps = max(1.0, float(proxy_fps))
    coarse_step = 1.0 / coarse_fps
    raw_hits: list[tuple[float, float, str]] = []
    safe_dur = max(0.1, probe.duration_sec)
    coarse_merge_gap = max(float(merge_gap_sec), coarse_step * 1.15)

    for idx, t_sec, frame in iter_banner_roi_frames(
        video_path,
        fps=coarse_fps,
        crop_ratio=0.60,
        target_w=320,
        probe=probe,
    ):
        label = _classify_bad_frame(frame)
        if label is not None:
            raw_hits.append((t_sec, min(probe.duration_sec, t_sec + coarse_step), label))
        if progress_cb and idx % 6 == 0:
            pct = 5.0 + min(80.0, (t_sec / safe_dur) * 80.0)
            progress_cb(pct, f"Đang quét cắt banner ({pct:.0f}%)...")

    coarse_merged: list[TimeInterval] = []
    for st, en, lbl in raw_hits:
        if en <= st:
            continue
        if coarse_merged and (st - coarse_merged[-1].end) <= coarse_merge_gap:
            coarse_merged[-1] = TimeInterval(
                start=coarse_merged[-1].start,
                end=max(coarse_merged[-1].end, en),
                label=coarse_merged[-1].label,
            )
        else:
            coarse_merged.append(TimeInterval(start=round(st, 4), end=round(en, 4), label=lbl))

    # Fine pass: refine only ±0.4s around each transition boundary at 15fps
    refined: list[TimeInterval] = []
    total_coarse = len(coarse_merged)
    for i, seg in enumerate(coarse_merged):
        if progress_cb:
            pct = 85.0 + (i / max(1, total_coarse)) * 12.0
            progress_cb(pct, f"Đang tinh chỉnh mốc cắt ({i + 1}/{total_coarse})...")
        r_start = (
            0.0
            if seg.start <= 0.05
            else _refine_boundary_window(
                video_path,
                probe,
                center_sec=seg.start,
                half_window_sec=0.4,
                fine_fps=fine_fps,
                edge="start",
                fallback_sec=seg.start,
            )
        )
        r_end = (
            probe.duration_sec
            if seg.end >= probe.duration_sec - 0.05
            else _refine_boundary_window(
                video_path,
                probe,
                center_sec=seg.end,
                half_window_sec=0.4,
                fine_fps=fine_fps,
                edge="end",
                fallback_sec=seg.end,
            )
        )
        if r_end <= r_start:
            r_start, r_end = seg.start, seg.end
        if refined and (r_start - refined[-1].end) <= merge_gap_sec:
            refined[-1] = TimeInterval(start=refined[-1].start, end=max(refined[-1].end, r_end), label=refined[-1].label)
        else:
            refined.append(TimeInterval(start=round(r_start, 4), end=round(r_end, 4), label=seg.label))

    bad_segments = [seg for seg in refined if (seg.end - seg.start) >= min_bad_sec]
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
    target_cursor_us = 0
    for idx, interval in enumerate(keep_segments):
        s_start = snap_to_frame_sec(min(interval.start, safe_limit), 60)
        s_end = floor_to_frame_sec(min(interval.end, safe_limit), 60)
        dur = floor_to_frame_sec(s_end - s_start, 60)
        if dur < (1.0 / 60.0):
            continue

        s_start_us = sec_to_us(s_start)
        dur_us = sec_to_us(dur)
        t_start_us = target_cursor_us
        t_start = t_start_us / 1_000_000.0
        t_mid_s = snap_to_frame_sec(s_start + dur * 0.5, 60)
        t_mid_t = (t_start_us + (dur_us // 2)) / 1_000_000.0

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
                source_start_us=s_start_us,
                source_duration_us=dur_us,
                source_impact_us=sec_to_us(t_mid_s),
                target_start_us=t_start_us,
                target_duration_us=dur_us,
                target_impact_us=t_start_us + (dur_us // 2),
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
        target_cursor_us = t_start_us + dur_us

    if not segments:
        raise ValueError("Không tạo được segment sạch hợp lệ nào.")

    total_dur = target_cursor_us / 1_000_000.0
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
