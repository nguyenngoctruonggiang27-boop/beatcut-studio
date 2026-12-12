"""Two-stage Multi-Signal Fusion highlight detector (10fps coarse scan -> 60fps refinement)."""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Callable

import numpy as np
from scipy.signal import find_peaks

from bootstrap.ffmpeg_utils import probe_media
from core.models import (
    FusionWeights,
    HighlightEvent,
    HighlightSourceKind,
    MediaInfo,
    ROIPreset,
    sec_to_us,
    snap_to_frame_sec,
)
from detector.proxy_stream import (
    extract_audio_transient_envelope,
    extract_window_frames_60fps,
    iter_proxy_frames,
)
from detector.signals import (
    MotionFlashTracker,
    compute_visual_roi_score,
    load_template_image,
    normalize_transient_curve,
)


def _refine_impact_60fps(
    video_path: str | Path,
    coarse_sec: float,
    video_duration: float,
    preset: ROIPreset | None,
    template_bgr: np.ndarray | None,
    use_visual: bool,
    use_audio: bool,
) -> float:
    """Refine a candidate highlight within +-0.25s at 60fps for <=16.6ms accuracy."""
    win_start = max(0.0, coarse_sec - 0.25)
    win_end = min(video_duration, coarse_sec + 0.25)
    win_dur = max(0.1, win_end - win_start)
    frames = extract_window_frames_60fps(
        video_path,
        start_sec=win_start,
        duration_sec=win_dur,
        max_height=480,
    )
    if not frames:
        return snap_to_frame_sec(coarse_sec, 60)

    tracker = MotionFlashTracker(window_size=15)
    v_scores: list[float] = []
    m_scores: list[float] = []
    times: list[float] = []
    for t_sec, frame in frames:
        times.append(t_sec)
        m_val, _ = tracker.update(frame)
        m_scores.append(m_val)
        if use_visual and preset is not None:
            v_scores.append(
                compute_visual_roi_score(
                    frame,
                    preset.roi_norm,
                    template_bgr=template_bgr,
                    hsv_ranges=preset.hsv_ranges,
                )
            )
        else:
            v_scores.append(0.0)

    m_arr = np.asarray(m_scores, dtype=np.float32)
    v_arr = np.asarray(v_scores, dtype=np.float32)
    if use_audio:
        a_env = extract_audio_transient_envelope(
            video_path,
            target_hz=60,
            start_sec=win_start,
            duration_sec=win_dur,
        )
        if a_env.size != len(times):
            a_env = np.interp(
                np.linspace(0, 1, len(times)),
                np.linspace(0, 1, max(1, a_env.size)),
                a_env if a_env.size else np.zeros(1, dtype=np.float32),
            ).astype(np.float32)
        a_norm = normalize_transient_curve(a_env)
    else:
        a_norm = np.zeros(len(times), dtype=np.float32)

    combined = np.zeros(len(times), dtype=np.float32)
    if use_visual and float(np.max(v_arr)) > 0.1:
        combined += 0.45 * v_arr
    if float(np.max(m_arr)) > 0.05:
        combined += 0.35 * m_arr
    if float(np.max(a_norm)) > 0.05:
        combined += 0.25 * a_norm

    if float(np.max(combined)) <= 1e-5:
        return snap_to_frame_sec(coarse_sec, 60)

    best_idx = int(np.argmax(combined))
    return snap_to_frame_sec(times[best_idx], 60)


def detect_highlights(
    video_path: str | Path,
    *,
    preset: ROIPreset | None = None,
    weights: FusionWeights | None = None,
    cooldown_sec: float = 1.5,
    max_highlights: int = 24,
    min_score: float = 0.32,
    progress_cb: Callable[[float, str], None] | None = None,
) -> tuple[MediaInfo, list[HighlightEvent]]:
    """Run streaming multi-signal highlight detection on a gameplay video."""
    w = weights or FusionWeights()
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
        progress_cb(5.0, "Đang quét khung hình proxy (480p @ 10fps)...")

    template_bgr = load_template_image(preset.template_path) if preset and preset.template_path else None
    use_visual = bool(preset and (template_bgr is not None or preset.hsv_ranges))

    proxy_fps = 10
    tracker = MotionFlashTracker(window_size=15)
    motion_scores: list[float] = []
    visual_scores: list[float] = []
    frame_times: list[float] = []

    expected_frames = max(1, int(probe.duration_sec * proxy_fps))
    for idx, t_sec, frame in iter_proxy_frames(video_path, proxy_fps=proxy_fps, max_height=480):
        frame_times.append(t_sec)
        m_val, _ = tracker.update(frame)
        motion_scores.append(m_val)
        if use_visual and preset is not None:
            v_val = compute_visual_roi_score(
                frame,
                preset.roi_norm,
                template_bgr=template_bgr,
                hsv_ranges=preset.hsv_ranges,
            )
            visual_scores.append(v_val)
        else:
            visual_scores.append(0.0)
        if progress_cb and idx % 20 == 0:
            pct = 5.0 + min(50.0, (idx / expected_frames) * 50.0)
            progress_cb(pct, f"Đang quét hình ảnh highlight ({pct:.0f}%)...")

    if not frame_times:
        return media_info, []

    if progress_cb:
        progress_cb(60.0, "Đang phân tích xung lực âm thanh game...")

    audio_env = extract_audio_transient_envelope(video_path, target_hz=proxy_fps)
    n = len(frame_times)
    if audio_env.size != n:
        audio_env = np.interp(
            np.linspace(0, 1, n),
            np.linspace(0, 1, max(1, audio_env.size)),
            audio_env if audio_env.size else np.zeros(1, dtype=np.float32),
        ).astype(np.float32)

    m_norm = normalize_transient_curve(np.asarray(motion_scores, dtype=np.float32))
    a_norm = normalize_transient_curve(audio_env)
    v_arr = np.asarray(visual_scores, dtype=np.float32)
    v_norm = np.clip(v_arr, 0.0, 1.0)

    has_audio_sig = probe.has_audio and float(np.max(audio_env)) > 1e-4
    has_visual_sig = use_visual and float(np.max(v_norm)) > 0.15

    wv = w.visual if has_visual_sig else 0.0
    wa = w.audio if has_audio_sig else 0.0
    wm = w.motion
    total_w = wv + wa + wm
    if total_w <= 1e-6:
        wm = 1.0
        total_w = 1.0
    wv /= total_w
    wa /= total_w
    wm /= total_w

    fused = np.clip(wv * v_norm + wa * a_norm + wm * m_norm, 0.0, 1.0)

    min_dist = max(1, int(round(cooldown_sec * proxy_fps)))
    peaks, _ = find_peaks(fused, height=min_score, distance=min_dist, prominence=0.10)
    if len(peaks) == 0 and float(np.max(fused)) > 0.15:
        peaks, _ = find_peaks(fused, height=float(np.max(fused)) * 0.5, distance=min_dist)

    # Sort strongest first if exceeding max_highlights, then restore chronological order
    ranked = sorted(peaks.tolist(), key=lambda i: float(fused[i]), reverse=True)[:max_highlights]
    ranked.sort()

    if progress_cb:
        progress_cb(75.0, f"Đang tinh chỉnh {len(ranked)} pha highlight ở 60fps...")

    highlights: list[HighlightEvent] = []
    source_kind: HighlightSourceKind = "fusion" if has_visual_sig else "action_spike"
    for k, idx in enumerate(ranked):
        t_coarse = frame_times[idx]
        t_refined = _refine_impact_60fps(
            video_path,
            t_coarse,
            probe.duration_sec,
            preset,
            template_bgr,
            use_visual=has_visual_sig,
            use_audio=has_audio_sig,
        )
        t_refined = max(0.0, min(probe.duration_sec, t_refined))
        if highlights and abs(t_refined - highlights[-1].t_impact_sec) < cooldown_sec * 0.6:
            continue
        highlights.append(
            HighlightEvent(
                id=f"hl_{uuid.uuid4().hex[:8]}",
                t_impact_sec=round(t_refined, 6),
                t_impact_us=sec_to_us(t_refined),
                score=round(float(fused[idx]), 4),
                source_kind=source_kind,
                enabled=True,
            )
        )
        if progress_cb:
            pct = 75.0 + ((k + 1) / max(1, len(ranked))) * 25.0
            progress_cb(pct, f"Đã khóa frame highlight {k + 1}/{len(ranked)}")

    if progress_cb:
        progress_cb(100.0, f"Hoàn tất phát hiện {len(highlights)} pha highlight.")
    return media_info, highlights
