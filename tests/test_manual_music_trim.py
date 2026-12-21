"""Quantitative FFT verification that manual `music_start_sec` is strictly honored
by both Highlight Preview and HD Export FFmpeg pipelines (never reset to 0.0s or auto-detect).
"""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from bootstrap.ffmpeg_utils import find_ffmpeg, probe_media, run_ffmpeg
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir, safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app, state


def _measure_dominant_freq_hz(media_path: Path, sample_rate: int = 48000) -> float:
    """Decode audio track to mono float32 PCM via FFmpeg pipe and return dominant FFT frequency."""
    raw = subprocess.run(
        [
            find_ffmpeg(),
            "-hide_banner",
            "-nostdin",
            "-v", "error",
            "-i", str(media_path),
            "-vn",
            "-ac", "1",
            "-ar", str(sample_rate),
            "-f", "f32le",
            "-",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=20,
    )
    assert raw.returncode == 0, f"FFmpeg audio decode failed: {raw.stderr.decode('utf-8', 'replace')}"
    pcm = np.frombuffer(raw.stdout, dtype=np.float32)
    assert pcm.size > sample_rate, f"Decoded PCM too short: {pcm.size} samples"

    # Skip 0.3s fade-in and 0.5s fade-out to measure steady-state region cleanly
    s0 = int(0.3 * sample_rate)
    s1 = max(s0 + sample_rate, pcm.size - int(0.5 * sample_rate))
    seg = pcm[s0:s1]
    window = np.hanning(seg.size)
    spectrum = np.abs(np.fft.rfft(seg * window))
    freqs = np.fft.rfftfreq(seg.size, d=1.0 / sample_rate)
    peak_idx = int(np.argmax(spectrum))
    return float(freqs[peak_idx])


def test_manual_music_trim_cuts_exact_1200hz_region_at_18s() -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    work_dir = PROJECT_ROOT / "tmp_music_lock_test"
    ensure_dir(work_dir)
    try:
        # 30s stereo 48kHz WAV: 0..15s loud 300 Hz, 15..30s 1200 Hz
        wav_path = work_dir / "two_tone_30s.wav"
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=48000:duration=15",
                "-f", "lavfi", "-i", "sine=frequency=1200:sample_rate=48000:duration=15",
                "-filter_complex", "[0:a]volume=0.85[a0];[1:a]volume=0.55[a1];[a0][a1]concat=n=2:v=0:a=1,aformat=channel_layouts=stereo[aout]",
                "-map", "[aout]",
                "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
                str(wav_path),
            ],
            timeout=30,
        )

        # 10s silent game video
        game_mp4 = work_dir / "game_10s.mp4"
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", "color=c=#182436:s=640x360:r=30:d=10",
                "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k",
                "-shortest",
                str(game_mp4),
            ],
            timeout=30,
        )

        vp = probe_media(game_mp4)
        ap = probe_media(wav_path)
        spec = build_instant_clean_timeline(
            video_info=MediaInfo(
                path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
                fps=vp.fps, is_vfr=vp.is_vfr, has_audio=True, sample_rate=vp.sample_rate,
            ),
            audio_info=MediaInfo(
                path=ap.path, duration_sec=ap.duration_sec, width=0, height=0,
                fps=0.0, is_vfr=False, has_audio=True, sample_rate=ap.sample_rate,
            ),
            keep_segments=[TimeInterval(start=0.0, end=6.0, label="clean")],
            aspect_mode="original",
            game_volume=0.0,
            music_volume=1.0,
            # Poison initial auto offset with 0.0 (300 Hz!) to verify request manual override wins
            music_start_mode="hype_drop",
            audio_offset_sec=0.0,
        )

        with TestClient(app) as client:
            sess = state.session_manager.get_or_create("default")
            sess.timeline_spec = spec
            state.timeline_spec = spec

            # 1) Async Highlight Preview endpoint with manual lock at 18.0s (1200 Hz)
            r1 = client.post(
                "/api/highlight/render",
                json={
                    "mode": "preview",
                    "resolution": "720p_fast",
                    "game_volume": 0.0,
                    "music_volume": 1.0,
                    "music_start_mode": "manual",
                    "music_start_sec": 18.0,
                },
            )
            assert r1.status_code == 200
            job_id = r1.json()["job_id"]
            st = {}
            t0 = time.monotonic()
            while time.monotonic() - t0 < 20.0:
                st = client.get(f"/api/highlight/status/{job_id}").json()
                if st["state"] in ("done", "error", "cancelled"):
                    break
                time.sleep(0.15)
            assert st.get("state") == "done", f"Preview failed: {st}"

            prev_mp4 = work_dir / "manual_preview.mp4"
            prev_mp4.write_bytes(client.get(st["output_url"]).content)
            freq_prev = _measure_dominant_freq_hz(prev_mp4)
            print(f"Highlight Preview FFT peak (target 1200Hz @ 18.0s): {freq_prev:.1f} Hz")
            assert abs(freq_prev - 1200.0) < 30.0, f"Expected ~1200 Hz, got {freq_prev:.1f} Hz"

            # 2) Sync /api/export/preview HD endpoint with manual lock at 18.0s (1200 Hz)
            r2 = client.post(
                "/api/export/preview",
                json={
                    "mode": "hd",
                    "resolution": "720p_fast",
                    "game_volume": 0.0,
                    "music_volume": 1.0,
                    "music_start_mode": "manual",
                    "music_start_sec": 18.0,
                },
            )
            assert r2.status_code == 200
            hd_mp4 = work_dir / "manual_hd.mp4"
            hd_mp4.write_bytes(client.get(r2.json()["preview_url"]).content)
            freq_hd = _measure_dominant_freq_hz(hd_mp4)
            print(f"Highlight HD FFT peak (target 1200Hz @ 18.0s): {freq_hd:.1f} Hz")
            assert abs(freq_hd - 1200.0) < 30.0, f"Expected ~1200 Hz, got {freq_hd:.1f} Hz"
    finally:
        safe_delete_temp(work_dir)
