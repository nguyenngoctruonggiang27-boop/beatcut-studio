"""Regression tests for 85.864822s boundary rounding, 100% progress completion, and hype drop bounds."""

from __future__ import annotations

import math
import wave
from pathlib import Path

import numpy as np

from assembler.linear_renderer import render_instant_clean_mp4
from beat_engine.music_scanner import scan_music_smart
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import (
    build_instant_clean_timeline,
    detect_bad_segments,
    invert_bad_to_keep_segments,
    validate_keep_segments,
)
from tests.conftest import make_synthetic_flash_mp4


def test_boundary_85_864822_floor_and_clamp() -> None:
    """Reproduce exact duration=85.864822 with tail segment touching EOF; must never raise overflow."""
    duration = 85.864822
    bad_segs = [
        TimeInterval(start=12.4, end=14.1, label="yellow_banner"),
        TimeInterval(start=48.2, end=50.0, label="purple_highlight"),
    ]
    keep = invert_bad_to_keep_segments(bad_segs, duration)
    assert len(keep) == 3
    assert keep[-1].end <= duration

    # Even if a caller passes a tiny rounding overshoot (e.g. 85.88 vs 85.864822), validator clamps safely
    jitter_keep = [
        TimeInterval(start=0.0, end=12.4, label="clean"),
        TimeInterval(start=14.1, end=48.2, label="clean"),
        TimeInterval(start=50.0, end=85.88, label="clean"),
    ]
    validate_keep_segments(jitter_keep, duration)
    assert jitter_keep[-1].end <= duration

    v_info = MediaInfo(
        path="dummy.mp4", duration_sec=duration, width=1280, height=720,
        fps=41.2, is_vfr=True, has_audio=True, sample_rate=44100,
    )
    spec = build_instant_clean_timeline(video_info=v_info, audio_info=None, keep_segments=jitter_keep)
    last = spec.segments[-1]
    assert (last.source_start_sec + last.source_duration_sec) <= duration
    assert spec.total_duration_sec <= duration


def test_progress_reaches_100_on_scan_and_render(tmp_path: Path) -> None:
    """Verify both detect_bad_segments and render_instant_clean_mp4 finish at exactly 100.0%."""
    src = make_synthetic_flash_mp4(tmp_path / "prog_test.mp4", duration_sec=4.0, flash_times=[2.0], fps=60)
    scan_pcts: list[float] = []
    v_info, bad = detect_bad_segments(src, progress_cb=lambda pct, _m: scan_pcts.append(pct))
    assert scan_pcts and scan_pcts[-1] == 100.0

    keep = invert_bad_to_keep_segments(bad, v_info.duration_sec)
    spec = build_instant_clean_timeline(video_info=v_info, audio_info=None, keep_segments=keep)

    render_pcts: list[float] = []
    render_instant_clean_mp4(
        spec,
        tmp_path / "prog_out.mp4",
        resolution="720p",
        progress_cb=lambda pct, _m: render_pcts.append(pct),
    )
    assert render_pcts and render_pcts[-1] == 100.0


def test_smart_music_scanner_avoids_end_of_track_when_video_is_long(tmp_path: Path) -> None:
    """On a 24s song with drop at 6s and drop at 21s, a 12s video must pick the first-half drop <= 10.8s."""
    sr = 44100
    dur = 24.0
    n = int(dur * sr)
    t = np.arange(n, dtype=np.float32) / float(sr)
    audio = 0.08 * np.sin(2.0 * math.pi * 220.0 * t)

    # First strong drop at 6.0s -> 10.0s
    i6, i10 = int(6.0 * sr), int(10.0 * sr)
    audio[i6:i10] += 0.65 * np.sin(2.0 * math.pi * 65.0 * (t[i6:i10] - 6.0))

    # Slightly louder late drop near end at 20.5s -> 23.8s
    i20, i24 = int(20.5 * sr), int(23.8 * sr)
    audio[i20:i24] += 0.85 * np.sin(2.0 * math.pi * 65.0 * (t[i20:i24] - 20.5))

    audio = np.clip(audio, -0.98, 0.98)
    wav_path = tmp_path / "two_drops_24s.wav"
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes((audio * 32767.0).astype(np.int16).tobytes())

    scan = scan_music_smart(wav_path, target_video_duration=12.0)
    # max_valid_start = min(24 * 0.45, 24 - 12) = 10.8s
    assert scan.hype_drop_start_sec <= 10.8, f"hype_drop_start_sec={scan.hype_drop_start_sec} jumped near end!"
    assert 4.5 <= scan.hype_drop_start_sec <= 7.5
