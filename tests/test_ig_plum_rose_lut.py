"""QA tests for IG Plum Rose Matte 33x33x33 3D LUT, Soft IG Haze filter, /api/preview-frame & PWA."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import cv2
import numpy as np
from fastapi.testclient import TestClient

from assembler.color_filters import COLOR_FILTER_PRESETS, build_color_filter_chain
from assembler.linear_renderer import render_instant_clean_mp4
from assembler.lut_generator import (
    LUTS_DIR,
    PLUM_ROSE_FILENAME,
    compute_ig_plum_rose_matte_table,
    ensure_builtin_luts,
)
from bootstrap.ffmpeg_utils import find_ffprobe, probe_media, run_ffmpeg
from bootstrap.safe_fs import PROJECT_ROOT, safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app


def test_ig_plum_rose_matte_cube_math_and_file() -> None:
    ensure_builtin_luts()
    cube_path = LUTS_DIR / PLUM_ROSE_FILENAME
    assert cube_path.is_file()

    lines = [l.strip() for l in cube_path.read_text(encoding="utf-8").splitlines() if l.strip()]
    assert "LUT_3D_SIZE 33" in lines
    data_lines = [l for l in lines if not l.startswith(("TITLE", "LUT_3D_SIZE", "DOMAIN_"))]
    assert len(data_lines) == 33 ** 3

    table = compute_ig_plum_rose_matte_table(intensity=1.0)
    assert table.shape == (33 ** 3, 3)

    # First grid point (0,0,0) -> black lift RGB(0.135, 0.072, 0.122): R > B > G
    r0, g0, b0 = table[0]
    assert abs(r0 - 0.135) < 1e-5
    assert abs(g0 - 0.072) < 1e-5
    assert abs(b0 - 0.122) < 1e-5
    assert r0 > b0 > g0

    # Middle neutral grid point (0.5,0.5,0.5) at index (16*33*33 + 16*33 + 16)
    mid_idx = 16 * 33 * 33 + 16 * 33 + 16
    rm, gm, bm = table[mid_idx]
    assert abs(rm - 0.532) < 1e-4
    assert abs(gm - 0.478) < 1e-4
    assert abs(bm - 0.486) < 1e-4

    # White highlight roll-off (1,1,1) -> RGB(0.96, 0.935, 0.942)
    rw, gw, bw = table[-1]
    assert abs(rw - 0.960) < 1e-5
    assert abs(gw - 0.935) < 1e-5
    assert abs(bw - 0.942) < 1e-5

    # Selective HSL check: pure green (idx g=32,r=0,b=0 -> 32*33) is strongly muted & darkened,
    # while pure red (idx r=32,g=0,b=0 -> 32) retains higher saturation spread than green
    rg_r, rg_g, rg_b = table[32 * 33]
    rr_r, rr_g, rr_b = table[32]
    assert (rr_r - min(rr_g, rr_b)) > (rg_g - min(rg_r, rg_b))

    # Preset ordering: ig_plum_rose_matte is first IG preset right after none
    keys = list(COLOR_FILTER_PRESETS.keys())
    assert keys[0] == "none"
    assert keys[1] == "ig_plum_rose_matte"


def test_render_ig_plum_rose_matte_yuv420p_and_black_lift_ratio(tmp_path: Path) -> None:
    chain = build_color_filter_chain("ig_plum_rose_matte", intensity=0.85)
    assert "lut3d=" in chain
    assert "gblur=sigma=6" in chain
    assert "vignette=PI/6" in chain

    # Create pure black synthetic 30fps MP4 with AAC audio
    src = tmp_path / "pure_black_src.mp4"
    run_ffmpeg(
        [
            "-y",
            "-f", "lavfi", "-i", "color=c=black:s=640x360:r=30:d=2.0",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=2.0",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-shortest",
            str(src),
        ],
        timeout=60,
    )
    vp = probe_media(src)
    v_info = MediaInfo(
        path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
        fps=vp.fps, is_vfr=False, has_audio=True, sample_rate=vp.sample_rate,
    )
    spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=None,
        keep_segments=[TimeInterval(start=0.0, end=2.0, label="clean")],
        aspect_mode="original",
        color_filter="ig_plum_rose_matte",
        color_intensity=0.85,
    )
    out_mp4 = render_instant_clean_mp4(spec, tmp_path / "plum_out.mp4", resolution="720p_fast")

    probe_raw = subprocess.run(
        [find_ffprobe(), "-v", "error", "-print_format", "json", "-show_streams", str(out_mp4)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert probe_raw.returncode == 0
    streams = json.loads(probe_raw.stdout)["streams"]
    v_s = next(s for s in streams if s["codec_type"] == "video")
    a_s = next(s for s in streams if s["codec_type"] == "audio")
    assert v_s["codec_name"] == "h264"
    assert v_s["pix_fmt"] == "yuv420p"
    assert a_s["codec_name"] == "aac"

    cap = cv2.VideoCapture(str(out_mp4))
    ok, frame = cap.read()
    cap.release()
    assert ok and frame is not None
    # Center pixel of pure black input lifted to plum rose matte -> BGR order in OpenCV: R > B > G
    h, w, _ = frame.shape
    patch = frame[h // 2 - 10 : h // 2 + 10, w // 2 - 10 : w // 2 + 10]
    b_mean, g_mean, r_mean = np.mean(patch, axis=(0, 1))
    assert r_mean > b_mean > g_mean, f"Expected plum tint R > B > G on black, got R={r_mean:.1f}, B={b_mean:.1f}, G={g_mean:.1f}"


def test_preview_frame_endpoint_and_pwa_frontend(tmp_path: Path) -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    src = tmp_path / "frame_test.mp4"
    run_ffmpeg(
        [
            "-y",
            "-f", "lavfi", "-i", "color=c=#206020:s=640x360:r=30:d=2.0",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            str(src),
        ],
        timeout=60,
    )
    uploaded_path: Path | None = None
    try:
        with TestClient(app) as client:
            with open(src, "rb") as vf:
                up = client.post(
                    "/api/upload",
                    data={"kind": "video"},
                    files={"file": ("frame_test.mp4", vf, "video/mp4")},
                )
            assert up.status_code == 200
            up_data = up.json()
            uploaded_path = Path(up_data["info"]["path"])

            pf = client.post(
                "/api/preview-frame",
                json={
                    "video_id": up_data["media_id"],
                    "timestamp_sec": 0.5,
                    "color_filter": "ig_plum_rose_matte",
                    "color_intensity": 0.85,
                },
            )
            assert pf.status_code == 200
            assert pf.headers.get("content-type", "").startswith("image/jpeg")
            assert pf.content[:3] == b"\xff\xd8\xff"
    finally:
        if uploaded_path and uploaded_path.exists():
            safe_delete_temp(uploaded_path)

    sw_txt = (PROJECT_ROOT / "webui" / "sw.js").read_text(encoding="utf-8")
    assert "beatcut-pwa-v19" in sw_txt

    html_txt = (PROJECT_ROOT / "webui" / "index.html").read_text(encoding="utf-8")
    idx_plum = html_txt.find('value="ig_plum_rose_matte"')
    idx_pink = html_txt.find('value="ig_dark_pink"')
    assert 0 < idx_plum < idx_pink
