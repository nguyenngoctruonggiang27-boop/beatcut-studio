"""Tests for VFR 90000fps safe FPS resolution and browser H.264 proxy generation."""

from __future__ import annotations

import os
from pathlib import Path

from fastapi.testclient import TestClient

from bootstrap.ffmpeg_utils import probe_media, resolve_safe_fps, run_ffmpeg
from bootstrap.safe_fs import safe_delete_temp
from server.app import app


def test_resolve_safe_fps_handles_90000_vfr_timebase() -> None:
    # Typical Android / Free Fire Max replay stream: r_frame_rate=90000/1, avg_frame_rate=60000/1001
    fps, avg_fps, raw_r, is_vfr = resolve_safe_fps(
        {"r_frame_rate": "90000/1", "avg_frame_rate": "60000/1001", "nb_frames": "600"},
        duration_sec=10.01,
    )
    assert abs(fps - 59.94) < 0.05
    assert abs(avg_fps - 59.94) < 0.05
    assert raw_r == 90000.0
    assert is_vfr is True

    # Missing avg_frame_rate -> falls back to nb_frames / duration
    fps2, _, _, is_vfr2 = resolve_safe_fps(
        {"r_frame_rate": "90000/1", "avg_frame_rate": "0/0", "nb_frames": "300"},
        duration_sec=10.0,
    )
    assert abs(fps2 - 30.0) < 0.1
    assert is_vfr2 is True

    # Completely bogus values -> safe 60.0 fallback
    fps3, _, _, _ = resolve_safe_fps(
        {"r_frame_rate": "90000/1", "avg_frame_rate": "0/0", "nb_frames": "0"},
        duration_sec=0.0,
    )
    assert fps3 == 60.0


def test_upload_non_h264_video_generates_browser_proxy_and_range_206(tmp_path: Path) -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    # Encode with mpeg4 (non-H.264 codec, triggers browser H.264 proxy generation)
    mpeg4_vid = tmp_path / "replay_mpeg4.mp4"
    run_ffmpeg(
        [
            "-y",
            "-f", "lavfi", "-i", "color=c=#202838:s=640x360:r=60:d=3.0",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=3.0",
            "-c:v", "mpeg4", "-q:v", "5",
            "-c:a", "aac", "-b:a", "128k",
            "-shortest",
            str(mpeg4_vid),
        ],
        timeout=60,
    )

    uploaded_files: list[Path] = []
    try:
        with TestClient(app) as client:
            with open(mpeg4_vid, "rb") as vf:
                resp = client.post(
                    "/api/upload",
                    data={"kind": "video"},
                    files={"file": ("replay_mpeg4.mp4", vf, "video/mp4")},
                )
            assert resp.status_code == 200, resp.text
            data = resp.json()
            assert data["proxy_generated"] is True
            assert 1.0 <= data["info"]["fps"] <= 240.0
            uploaded_files.append(Path(data["info"]["path"]))

            # Browser media_url serves the H.264 proxy with HTTP Range 206 support
            r206 = client.get(data["media_url"], headers={"Range": "bytes=0-2047"})
            assert r206.status_code == 206
            assert r206.headers.get("accept-ranges") == "bytes"
            assert len(r206.content) == 2048

            # Verify proxy media file is valid H.264 CFR 60fps
            proxy_mid = data["media_url"].rsplit("/", 1)[-1]
            from server.app import state

            proxy_path = state.media_registry[proxy_mid]
            uploaded_files.append(proxy_path)
            p_probe = probe_media(proxy_path)
            assert p_probe.codec_video.lower() == "h264"
            assert abs(p_probe.fps - 60.0) < 0.2
    finally:
        for p in uploaded_files:
            if p.exists():
                safe_delete_temp(p)
