"""Tests for Auto-Sync Gunshot estimator and IG Dark Pink FFmpeg color grading filters."""

from __future__ import annotations

import math
import wave
from pathlib import Path

import numpy as np
import pytest

from assembler.color_filters import build_color_filter_chain
from assembler.linear_renderer import render_instant_clean_mp4
from bootstrap.ffmpeg_utils import probe_media, run_ffmpeg
from core.models import ColorFilterId, MediaInfo, TimeInterval
from detector.av_sync import auto_estimate_av_offset
from detector.banner_cutter import build_instant_clean_timeline
from tests.conftest import make_synthetic_flash_mp4


def _make_shifted_gunshot_video(out_path: Path, flashes: list[float], delay_sec: float) -> Path:
    sr = 44100
    dur = 10.0
    n = int(dur * sr)
    audio = np.zeros(n, dtype=np.float32)
    for ft in flashes:
        bt = ft + delay_sec
        i0 = int(bt * sr)
        i1 = min(n, i0 + int(0.10 * sr))
        if i1 > i0:
            lt = np.arange(i1 - i0, dtype=np.float32) / float(sr)
            # High-frequency gunshot transient (>600Hz)
            audio[i0:i1] += 0.92 * np.exp(-lt * 20.0) * np.sin(2.0 * math.pi * 1100.0 * lt)

    wav_tmp = out_path.with_suffix(".tmp_gun.wav")
    with wave.open(str(wav_tmp), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes((np.clip(audio, -0.98, 0.98) * 32767.0).astype(np.int16).tobytes())

    expr = "+".join(f"between(t,{tb:.4f},{tb + 0.05:.4f})" for tb in flashes)
    vf = f"drawbox=x=0:y=0:w=iw:h=ih:color=white@0.95:t=fill:enable='{expr}'"
    try:
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", f"color=c=#141824:s=640x360:r=60:d={dur:.2f}",
                "-i", str(wav_tmp),
                "-vf", vf,
                "-r", "60", "-fps_mode", "cfr",
                "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k", "-shortest",
                str(out_path),
            ],
            timeout=90,
        )
    finally:
        if wav_tmp.exists():
            wav_tmp.unlink()
    return out_path


def test_auto_estimate_av_offset_detects_350ms_delay(tmp_path: Path) -> None:
    src = _make_shifted_gunshot_video(
        tmp_path / "gunshot_350ms.mp4",
        flashes=[1.5, 3.5, 5.5, 7.5],
        delay_sec=0.35,
    )
    est = auto_estimate_av_offset(src)
    assert est.reliable is True, f"Expected reliable estimate, got: {est}"
    assert abs(est.recommended_offset_ms - (-350)) <= 40, (
        f"Expected offset near -350ms (<=40ms err), got {est.recommended_offset_ms}ms"
    )


@pytest.mark.parametrize("filter_id", ["ig_dark_pink", "ig_moody_rose", "dark_moody"])
def test_color_filters_render_cleanly_preserve_aspect(tmp_path: Path, filter_id: ColorFilterId) -> None:
    chain = build_color_filter_chain(filter_id, intensity=0.75)
    assert chain != ""

    src = make_synthetic_flash_mp4(
        tmp_path / f"cc_{filter_id}.mp4",
        duration_sec=2.0,
        flash_times=[1.0],
        width=1280,
        height=1024,
        fps=60,
    )
    vp = probe_media(src)
    v_info = MediaInfo(
        path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
        fps=vp.fps, is_vfr=vp.is_vfr, has_audio=vp.has_audio, sample_rate=vp.sample_rate,
    )
    spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=None,
        keep_segments=[TimeInterval(start=0.0, end=2.0, label="clean")],
        aspect_mode="original",
        color_filter=filter_id,
        color_intensity=0.75,
    )
    out_mp4 = render_instant_clean_mp4(spec, tmp_path / f"out_{filter_id}.mp4", resolution="720p")
    out_p = probe_media(out_mp4)
    assert out_p.width == 1280 and out_p.height == 1024
    assert abs((out_p.width / out_p.height) - 1.25) < 0.01
