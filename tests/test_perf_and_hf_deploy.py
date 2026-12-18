"""Tests for Zero-Transcode upload, adaptive FPS, 720p_fast quality, HW encoder detection, and HF Docker config."""

from __future__ import annotations

import os
from pathlib import Path

from fastapi.testclient import TestClient

from assembler.linear_renderer import (
    ensure_cfr_intermediate,
    render_instant_clean_mp4,
    resolve_target_fps,
)
from bootstrap.ffmpeg_utils import detect_best_video_encoder, get_safe_ffmpeg_threads, probe_media
from bootstrap.safe_fs import PROJECT_ROOT, safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app
from tests.conftest import make_synthetic_flash_mp4


def test_zero_transcode_upload_h264_mp4(tmp_path: Path) -> None:
    """Browser-safe H.264/AAC MP4 upload must NOT re-encode a preview proxy (proxy_generated=False)."""
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    h264_vid = make_synthetic_flash_mp4(tmp_path / "safe_h264_30fps.mp4", duration_sec=2.5, fps=30, with_audio=True)
    uploaded_path: Path | None = None
    try:
        with TestClient(app) as client:
            with open(h264_vid, "rb") as vf:
                resp = client.post(
                    "/api/upload",
                    data={"kind": "video"},
                    files={"file": ("safe_h264_30fps.mp4", vf, "video/mp4")},
                )
            assert resp.status_code == 200, resp.text
            data = resp.json()
            assert data["proxy_generated"] is False
            uploaded_path = Path(data["info"]["path"])
            assert data["media_url"] == f"/api/media/{data['media_id']}"
    finally:
        if uploaded_path and uploaded_path.exists():
            safe_delete_temp(uploaded_path)


def test_adaptive_fps_direct_cut_and_720p_fast_quality(tmp_path: Path) -> None:
    assert resolve_target_fps(30.0) == 30
    assert resolve_target_fps(35.0) == 30
    assert resolve_target_fps(50.0) == 60
    assert resolve_target_fps(60.0) == 60

    src_30 = make_synthetic_flash_mp4(
        tmp_path / "src_1080p_30fps.mp4",
        duration_sec=3.0,
        flash_times=[1.5],
        width=1920,
        height=1080,
        fps=30,
        with_audio=True,
    )
    # No start_time mismatch -> single-pass direct cut returns src path itself
    assert ensure_cfr_intermediate(src_30, target_fps=30) == src_30

    vp = probe_media(src_30)
    v_info = MediaInfo(
        path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
        fps=vp.fps, is_vfr=vp.is_vfr, has_audio=True, sample_rate=vp.sample_rate,
    )
    spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=None,
        keep_segments=[TimeInterval(start=0.0, end=2.5, label="clean")],
        aspect_mode="original",
    )

    out_fast = render_instant_clean_mp4(spec, tmp_path / "out_720p_fast.mp4", resolution="720p_fast")
    p_fast = probe_media(out_fast)
    assert abs(p_fast.fps - 30.0) <= 0.5, f"Expected ~30fps instead of forced 60fps, got {p_fast.fps}"
    assert p_fast.width == 1280 and p_fast.height == 720

    out_orig = render_instant_clean_mp4(spec, tmp_path / "out_original.mp4", resolution="original")
    p_orig = probe_media(out_orig)
    assert p_orig.width == 1920 and p_orig.height == 1080
    assert abs(p_orig.fps - 30.0) <= 0.5


def test_encoder_detection_and_cloud_fallback(monkeypatch) -> None:
    assert 1 <= get_safe_ffmpeg_threads() <= 4
    detect_best_video_encoder.cache_clear()
    enc_name, enc_args = detect_best_video_encoder()
    assert enc_name in ("h264_qsv", "h264_mf", "libx264")
    assert "-c:v" in enc_args

    monkeypatch.setenv("BEATCUT_MODE", "cloud")
    detect_best_video_encoder.cache_clear()
    cloud_name, cloud_args = detect_best_video_encoder()
    assert cloud_name == "libx264"
    assert "superfast" in cloud_args
    assert "21" in cloud_args or "23" in cloud_args
    detect_best_video_encoder.cache_clear()


def test_huggingface_spaces_docker_and_readme_config() -> None:
    dockerfile = (PROJECT_ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert "useradd -m -u 1000 user" in dockerfile
    assert "USER user" in dockerfile
    assert "${PORT:-7860}" in dockerfile
    assert "MALLOC_ARENA_MAX=2" in dockerfile
    assert "BEATCUT_FFMPEG_THREADS=1" in dockerfile
    for writable_dir in ("/app/temp_work", "/app/exports", "/app/.beatcut_trash", "/app/presets"):
        assert writable_dir in dockerfile
    assert "chmod -R 777" in dockerfile

    readme = (PROJECT_ROOT / "README.md").read_text(encoding="utf-8")
    assert readme.startswith("---\n")
    assert "sdk: docker" in readme
    assert "app_port: 7860" in readme

    gitignore = (PROJECT_ROOT / ".gitignore").read_text(encoding="utf-8")
    for pattern in (".venv/", "temp_work/", "exports/", ".beatcut_trash/", "bin/", "*.mp4", "*.wav", "*.exe"):
        assert pattern in gitignore
