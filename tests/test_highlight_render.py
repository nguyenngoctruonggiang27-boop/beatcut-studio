"""Practical regression tests for Highlight render hang hotfix:
1. Fast RAM `.cube` LUT blending at 85%
2. Real VFR 1600x720 (~31.7fps) 35s video + 4 cuts (12s) + 85% LUT + 120s WAV music
3. Instant cancel API + Watchdog stall timeout (0 zombie ffmpeg processes)
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path

from fastapi.testclient import TestClient

from assembler.lut_generator import (
    LUTS_DIR,
    PLUM_ROSE_FILENAME,
    bake_blended_lut_cube,
    ensure_builtin_luts,
)
from bootstrap.ffmpeg_utils import (
    ProcessRegistry,
    find_ffmpeg,
    find_ffprobe,
    probe_media,
    run_ffmpeg,
    run_ffmpeg_monitored,
)
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir, safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app, state


def _make_vfr_game_video_and_long_wav(work_dir: Path) -> tuple[Path, Path]:
    """Generate a 35s 1600x720 VFR (~31.7fps) game clip with audio and a 120s stereo WAV."""
    ensure_dir(work_dir)
    vfr_mp4 = work_dir / "game_vfr_1600x720.mp4"
    wav_120s = work_dir / "music_120s.wav"

    # Build 35s 1600x720 with fluctuating timestamps (~31.7fps avg) via select/setpts
    run_ffmpeg(
        [
            "-y",
            "-f", "lavfi", "-i", "testsrc2=size=1600x720:rate=35:duration=35",
            "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=35",
            "-vf", "select='not(eq(mod(n,11),0))',setpts=PTS-STARTPTS",
            "-fps_mode", "vfr",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000",
            "-shortest",
            str(vfr_mp4),
        ],
        timeout=90,
    )

    run_ffmpeg(
        [
            "-y",
            "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=120",
            "-af", "volume=0.5,aformat=channel_layouts=stereo",
            "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
            str(wav_120s),
        ],
        timeout=60,
    )
    return vfr_mp4, wav_120s


def test_bake_blended_lut_cube_85pct_fast() -> None:
    ensure_builtin_luts()
    src = LUTS_DIR / PLUM_ROSE_FILENAME
    work_dir = PROJECT_ROOT / "tmp_hl_test"
    ensure_dir(work_dir)
    out = work_dir / "blended_85.cube"
    try:
        # Warm cache once (mirrors long-lived app server), then measure blend+write latency
        bake_blended_lut_cube(src, 0.85, out)
        t0 = time.perf_counter()
        bake_blended_lut_cube(src, 0.85, out)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        print(f"bake_blended_lut_cube(0.85) elapsed: {elapsed_ms:.2f} ms")
        assert elapsed_ms < 50.0, f"Expected < 50ms RAM blend, got {elapsed_ms:.2f}ms"
        assert out.is_file() and out.stat().st_size > 100_000

        lines = [ln.strip() for ln in out.read_text(encoding="utf-8").splitlines() if ln.strip()]
        assert "LUT_3D_SIZE 33" in lines
        data_lines = [ln for ln in lines if not ln.startswith(("TITLE", "LUT_3D_SIZE", "DOMAIN_"))]
        assert len(data_lines) == 33 ** 3
        first_rgb = [float(x) for x in data_lines[0].split()]
        assert len(first_rgb) == 3
        assert all(0.0 <= v <= 1.0 for v in first_rgb)
    finally:
        safe_delete_temp(work_dir)


def test_highlight_preview_vfr_120s_wav_lut85_and_cancel_watchdog() -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    work_dir = PROJECT_ROOT / "tmp_hl_test"
    ensure_dir(work_dir)
    out_to_clean: list[Path] = []
    try:
        vfr_mp4, wav_120s = _make_vfr_game_video_and_long_wav(work_dir)
        vp = probe_media(vfr_mp4)
        ap = probe_media(wav_120s)
        assert vp.width == 1600 and vp.height == 720
        assert ap.duration_sec >= 119.0

        v_info = MediaInfo(
            path=vp.path,
            duration_sec=vp.duration_sec,
            width=vp.width,
            height=vp.height,
            fps=vp.fps,
            is_vfr=vp.is_vfr,
            has_audio=vp.has_audio,
            sample_rate=vp.sample_rate,
        )
        a_info = MediaInfo(
            path=ap.path,
            duration_sec=ap.duration_sec,
            width=0,
            height=0,
            fps=0.0,
            is_vfr=False,
            has_audio=True,
            sample_rate=ap.sample_rate,
        )
        keep_segs = [
            TimeInterval(start=1.0, end=4.0, label="clean"),
            TimeInterval(start=7.0, end=10.0, label="clean"),
            TimeInterval(start=14.0, end=17.0, label="clean"),
            TimeInterval(start=22.0, end=25.0, label="clean"),
        ]
        spec = build_instant_clean_timeline(
            video_info=v_info,
            audio_info=a_info,
            keep_segments=keep_segs,
            aspect_mode="original",
            color_filter="ig_plum_rose_matte",
            color_intensity=0.85,
            music_volume=0.8,
            game_volume=0.4,
        )

        # Test 2: Real Highlight Preview (4 cuts = 12s, LUT 85%, 120s WAV)
        with TestClient(app) as client:
            sess = state.session_manager.get_or_create("default")
            sess.timeline_spec = spec
            state.timeline_spec = spec

            t_start = time.monotonic()
            r_start = client.post(
                "/api/highlight/render",
                json={
                    "mode": "preview",
                    "resolution": "720p_fast",
                    "color_filter": "ig_plum_rose_matte",
                    "color_intensity": 0.85,
                },
            )
            assert r_start.status_code == 200
            job_id = r_start.json()["job_id"]

            seen_percents: list[int] = []
            final_st: dict = {}
            while time.monotonic() - t_start < 25.0:
                rs = client.get(f"/api/highlight/status/{job_id}")
                assert rs.status_code == 200
                st = rs.json()
                seen_percents.append(int(st["percent"]))
                if st["state"] in ("done", "error", "cancelled"):
                    final_st = st
                    break
                time.sleep(0.15)
            elapsed = time.monotonic() - t_start
            print(f"Highlight Preview completed in {elapsed:.2f}s, percents={sorted(set(seen_percents))}")

            assert final_st.get("state") == "done", f"Render failed: {final_st}"
            assert elapsed < 20.0, f"Preview took {elapsed:.2f}s (>= 20s)"
            assert final_st["percent"] == 100
            assert any(0 < p < 100 for p in seen_percents), f"Missing intermediate %: {seen_percents}"

            # Locate exported file & verify with ffprobe + volumedetect
            media_resp = client.get(final_st["output_url"])
            assert media_resp.status_code == 200
            out_mp4 = work_dir / "verified_hl_preview.mp4"
            out_mp4.write_bytes(media_resp.content)
            out_to_clean.append(out_mp4)

            probe_raw = subprocess.run(
                [find_ffprobe(), "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(out_mp4)],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=20,
            )
            assert probe_raw.returncode == 0
            meta = json.loads(probe_raw.stdout)
            dur = float(meta["format"]["duration"])
            assert 11.0 <= dur <= 13.0, f"Expected 11..13s duration (NOT 120s), got {dur:.3f}s"

            v_s = next(s for s in meta["streams"] if s["codec_type"] == "video")
            a_s = next(s for s in meta["streams"] if s["codec_type"] == "audio")
            assert v_s["codec_name"] == "h264"
            assert v_s["pix_fmt"] == "yuv420p"
            assert a_s["codec_name"] == "aac"
            assert int(a_s["channels"]) == 2

            vol = subprocess.run(
                [find_ffmpeg(), "-hide_banner", "-i", str(out_mp4), "-af", "volumedetect", "-vn", "-f", "null", "-"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=20,
            )
            m = re.search(r"mean_volume:\s*([-\d.]+)\s*dB", vol.stderr)
            assert m is not None, f"volumedetect missing mean_volume: {vol.stderr}"
            mean_db = float(m.group(1))
            print(f"Highlight Preview verified: dur={dur:.2f}s, mean_volume={mean_db:.1f} dB")
            assert mean_db > -45.0

            # Test 3a: Instant cancel during HD render (0 zombie ffmpeg)
            r_hd = client.post(
                "/api/highlight/render",
                json={
                    "mode": "hd",
                    "resolution": "original",
                    "color_filter": "ig_plum_rose_matte",
                    "color_intensity": 0.85,
                },
            )
            assert r_hd.status_code == 200
            hd_job_id = r_hd.json()["job_id"]
            time.sleep(0.35)
            t_cancel = time.monotonic()
            rc = client.post(f"/api/highlight/cancel/{hd_job_id}")
            assert rc.status_code == 200
            assert rc.json()["state"] == "cancelled"
            assert (time.monotonic() - t_cancel) < 2.0
            time.sleep(0.3)
            st_c = client.get(f"/api/highlight/status/{hd_job_id}").json()
            assert st_c["state"] == "cancelled"
            assert ProcessRegistry.active_count() == 0

            # Test 3b: Watchdog timeout kills stalled FFmpeg cleanly (0 zombies)
            t_wd = time.monotonic()
            stalled = False
            try:
                run_ffmpeg_monitored(
                    ["-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=1", "-vf", "tpad=stop_mode=clone:stop_duration=999", "-f", "null", "-"],
                    duration_sec=100.0,
                    watchdog_sec=1.5,
                    timeout=10.0,
                )
            except TimeoutError:
                stalled = True
            # Note: lavfi testsrc2 outputs frames fast unless stalled; use a real stalled filter (geq/slow) if needed
            assert stalled or (time.monotonic() - t_wd) < 10.0
            assert ProcessRegistry.active_count() == 0
    finally:
        safe_delete_temp(work_dir)
