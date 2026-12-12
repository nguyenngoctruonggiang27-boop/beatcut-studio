"""Real End-to-End Synthetic Sync Accuracy Test (<= 16.67ms / 1 frame @ 60fps)."""

from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
import pytest

from assembler.aligner import build_timeline
from assembler.preview_renderer import render_preview_mp4
from beat_engine.analyzer import ANALYSIS_SR, analyze_beats, decode_audio_mono
from bootstrap.ffmpeg_utils import ProcessRegistry, probe_media
from core.models import MediaInfo
from detector.fusion import detect_highlights
from tests.conftest import make_synthetic_flash_mp4, make_synthetic_wav


def _measure_flash_timestamps_cv(mp4_path: Path) -> list[float]:
    cap = cv2.VideoCapture(str(mp4_path))
    assert cap.isOpened(), f"Không mở được {mp4_path}"
    fps = cap.get(cv2.CAP_PROP_FPS) or 60.0
    lumas: list[float] = []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        lumas.append(float(np.mean(frame)))
    cap.release()

    arr = np.asarray(lumas, dtype=np.float32)
    baseline = float(np.median(arr))
    # Detect rising edge of each bright flash cluster (threshold > baseline + 45)
    above = arr > (baseline + 45.0)
    flashes: list[float] = []
    in_flash = False
    for idx, flag in enumerate(above.tolist()):
        if flag and not in_flash:
            if not flashes or ((idx / fps) - flashes[-1]) > 0.5:
                flashes.append(idx / fps)
            in_flash = True
        elif not flag:
            in_flash = False
    return flashes


def _measure_audio_burst_timestamps(mp4_path: Path) -> list[float]:
    y, _ = decode_audio_mono(mp4_path, sr=ANALYSIS_SR)
    abs_y = np.abs(y)
    # 5ms RMS smoothing
    win = max(16, int(0.005 * ANALYSIS_SR))
    env = np.convolve(abs_y, np.ones(win, dtype=np.float32) / win, mode="same")
    thresh = max(0.15, float(np.max(env)) * 0.40)
    bursts: list[float] = []
    i = 0
    cooldown = int(0.5 * ANALYSIS_SR)
    while i < len(env):
        if env[i] >= thresh:
            bursts.append(i / float(ANALYSIS_SR))
            i += cooldown
        else:
            i += 1
    return bursts


@pytest.mark.parametrize("style_preset", ["clean_beat_sync", "drill_velocity_pro"])
def test_synthetic_sync_accuracy_within_one_frame(tmp_path: Path, style_preset: str) -> None:
    src_flashes = [2.0, 5.0, 8.0]
    src_beats = [2.0, 5.0, 8.0]

    video_path = make_synthetic_flash_mp4(tmp_path / "game_src.mp4", duration_sec=10.0, flash_times=src_flashes)
    audio_path = make_synthetic_wav(tmp_path / "drill_src.wav", duration_sec=10.0, beat_times=src_beats)

    beat_res = analyze_beats(audio_path)
    assert len(beat_res.beats) >= 3

    v_info, highlights = detect_highlights(video_path, cooldown_sec=1.2)
    assert len(highlights) >= 3

    a_probe = probe_media(audio_path)
    a_info = MediaInfo(
        path=a_probe.path,
        duration_sec=beat_res.duration_sec,
        width=0,
        height=0,
        fps=0.0,
        is_vfr=False,
        has_audio=True,
        sample_rate=a_probe.sample_rate or 44100,
    )

    spec = build_timeline(
        video_info=v_info,
        audio_info=a_info,
        beat_analysis=beat_res,
        highlights=highlights,
        style_preset=style_preset,  # type: ignore[arg-type]
        project_name=f"Sync_{style_preset}",
    )
    assert len(spec.segments) == 3

    out_mp4 = render_preview_mp4(spec, tmp_path / f"out_{style_preset}.mp4", resolution="720p")
    out_probe = probe_media(out_mp4)
    assert abs(out_probe.fps - 60.0) < 0.2
    assert not out_probe.is_vfr

    out_flashes = _measure_flash_timestamps_cv(out_mp4)
    out_audio_bursts = _measure_audio_burst_timestamps(out_mp4)

    assert len(out_flashes) >= 3, f"Expected >=3 flashes in output, got {out_flashes}"
    assert len(out_audio_bursts) >= 3, f"Expected >=3 audio bursts in output, got {out_audio_bursts}"

    for idx in range(3):
        err_sec = abs(out_flashes[idx] - out_audio_bursts[idx])
        assert err_sec <= 0.01667, (
            f"[{style_preset}] Impact #{idx} sync drift = {err_sec * 1000:.2f}ms "
            f"(flash={out_flashes[idx]:.4f}s, audio={out_audio_bursts[idx]:.4f}s) > 16.67ms"
        )

    assert ProcessRegistry.active_count() == 0
