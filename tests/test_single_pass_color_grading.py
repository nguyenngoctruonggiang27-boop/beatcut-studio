"""Single-Pass Color Grading Invariant & OpenCV Quantitative Verification."""

from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path

import cv2
import numpy as np
from fastapi.testclient import TestClient

from assembler.color_filters import build_color_filter_chain
from assembler.linear_renderer import build_instant_ffmpeg_command, render_instant_clean_mp4
from bootstrap.ffmpeg_utils import find_ffmpeg, find_ffprobe, probe_media, run_ffmpeg
from bootstrap.safe_fs import PROJECT_ROOT, safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app


def _frame_stats_hsv_luma(img_bgr: np.ndarray) -> tuple[float, float, float, float, float]:
    hsv = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2HSV)
    rgb = img_bgr[..., ::-1].astype(np.float32)
    luma = 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]
    return (
        float(np.mean(luma)),
        float(np.mean(hsv[..., 1])),
        float(np.mean(rgb[..., 0])),
        float(np.mean(rgb[..., 1])),
        float(np.mean(rgb[..., 2])),
    )


def _extract_first_frame_bgr(media_path: Path, timestamp: float = 0.5) -> np.ndarray:
    ffmpeg_bin = find_ffmpeg()
    res = subprocess.run(
        [
            ffmpeg_bin,
            "-hide_banner",
            "-nostdin",
            "-ss",
            f"{timestamp:.3f}",
            "-i",
            str(media_path),
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "png",
            "pipe:1",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=20,
    )
    assert res.returncode == 0 and res.stdout
    arr = np.frombuffer(res.stdout, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    assert img is not None
    return img


def test_single_pass_ffmpeg_command_never_stacks_color_filters() -> None:
    vinfo = MediaInfo(
        path="dummy_src.mp4",
        duration_sec=10.0,
        width=1280,
        height=720,
        fps=30.0,
        has_audio=True,
        sample_rate=48000,
    )
    keeps = [TimeInterval(start=0.0, end=4.0, label="clean")]

    spec_pink = build_instant_clean_timeline(
        video_info=vinfo,
        audio_info=None,
        keep_segments=keeps,
        aspect_mode="original",
        color_filter="ig_dark_pink",
        color_intensity=0.75,
    )
    args_pink = build_instant_ffmpeg_command(spec_pink, "out_pink.mp4", resolution="720p_fast", force_software=True)
    fc_pink = args_pink[args_pink.index("-filter_complex") + 1]
    assert fc_pink.count("colorbalance=") == 1
    assert fc_pink.count("curves=master=") == 1

    spec_plum = build_instant_clean_timeline(
        video_info=vinfo,
        audio_info=None,
        keep_segments=keeps,
        aspect_mode="original",
        color_filter="ig_plum_rose_matte",
        color_intensity=0.85,
    )
    args_plum = build_instant_ffmpeg_command(spec_plum, "out_plum.mp4", resolution="720p_fast", force_software=True)
    fc_plum = args_plum[args_plum.index("-filter_complex") + 1]
    assert fc_plum.count("lut3d=") == 1


def test_quantitative_opencv_single_pass_vs_double_grade_and_ffprobe(tmp_path: Path) -> None:
    """
    Prove quantitatively with OpenCV + NumPy that exported `e2e_single_grade.mp4` matches
    1x single-pass `/api/preview-frame` (B) rather than 2x stacked grading (D).
    """
    src_mp4 = tmp_path / "src_raw.mp4"
    run_ffmpeg(
        [
            "-y",
            "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=2.5",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=2.5",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-shortest",
            str(src_mp4),
        ],
        timeout=60,
    )

    vp = probe_media(src_mp4)
    v_info = MediaInfo(
        path=vp.path,
        duration_sec=vp.duration_sec,
        width=vp.width,
        height=vp.height,
        fps=vp.fps,
        is_vfr=False,
        has_audio=True,
        sample_rate=vp.sample_rate,
    )
    preset = "ig_dark_pink"
    intensity = 0.75
    spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=None,
        keep_segments=[TimeInterval(start=0.0, end=2.4, label="clean")],
        aspect_mode="original",
        color_filter=preset,
        color_intensity=intensity,
    )
    out_mp4 = render_instant_clean_mp4(
        spec,
        tmp_path / "e2e_single_grade.mp4",
        resolution="720p_fast",
    )

    # (A) Raw ungraded frame
    frame_a = _extract_first_frame_bgr(src_mp4, timestamp=0.5)

    # (B) Single-pass 1x graded frame via /api/preview-frame at exact same preset & intensity
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    uploaded_path: Path | None = None
    try:
        with TestClient(app) as client:
            with open(src_mp4, "rb") as vf:
                up = client.post(
                    "/api/upload",
                    data={"kind": "video"},
                    files={"file": ("src_raw.mp4", vf, "video/mp4")},
                )
            assert up.status_code == 200
            up_data = up.json()
            uploaded_path = Path(up_data["info"]["path"])
            pf = client.post(
                "/api/preview-frame",
                json={
                    "video_id": up_data["media_id"],
                    "timestamp_sec": 0.5,
                    "color_filter": preset,
                    "color_intensity": intensity,
                },
            )
            assert pf.status_code == 200
            frame_b = cv2.imdecode(np.frombuffer(pf.content, dtype=np.uint8), cv2.IMREAD_COLOR)
            assert frame_b is not None
    finally:
        if uploaded_path and uploaded_path.exists():
            safe_delete_temp(uploaded_path)

    # (C) Frame extracted from exported `e2e_single_grade.mp4`
    frame_c = _extract_first_frame_bgr(out_mp4, timestamp=0.5)

    # (D) Simulated 2x double-graded frame (chain applied twice)
    chain = build_color_filter_chain(preset, intensity)
    double_mp4 = tmp_path / "sim_double_grade.mp4"
    run_ffmpeg(
        [
            "-y",
            "-i", str(src_mp4),
            "-vf", f"{chain},{chain}",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-an",
            str(double_mp4),
        ],
        timeout=60,
    )
    frame_d = _extract_first_frame_bgr(double_mp4, timestamp=0.5)

    luma_a, sat_a, r_a, g_a, b_a = _frame_stats_hsv_luma(frame_a)
    luma_b, sat_b, r_b, g_b, b_b = _frame_stats_hsv_luma(frame_b)
    luma_c, sat_c, r_c, g_c, b_c = _frame_stats_hsv_luma(frame_c)
    luma_d, sat_d, r_d, g_d, b_d = _frame_stats_hsv_luma(frame_d)

    dist_cb = abs(luma_c - luma_b) + abs(sat_c - sat_b) + (abs(r_c - r_b) + abs(g_c - g_b) + abs(b_c - b_b)) / 3.0
    dist_cd = abs(luma_c - luma_d) + abs(sat_c - sat_d) + (abs(r_c - r_d) + abs(g_c - g_d) + abs(b_c - b_d)) / 3.0
    dist_ca = abs(luma_c - luma_a) + abs(sat_c - sat_a)

    # Verify filter actually applied vs raw (C != A), closely matches 1x (B), and is far closer to 1x than 2x (D)
    assert dist_ca > 3.0, f"Filter was not applied cleanly: dist_CA={dist_ca:.2f}"
    assert dist_cb < 6.0, f"Exported MP4 drifted from 1x reference preview: dist_CB={dist_cb:.2f}"
    assert dist_cb < 0.45 * dist_cd, (
        f"Double-grading regression detected! dist_CB={dist_cb:.2f}, dist_CD={dist_cd:.2f}, "
        f"A=({luma_a:.1f},{sat_a:.1f}) B=({luma_b:.1f},{sat_b:.1f}) C=({luma_c:.1f},{sat_c:.1f}) D=({luma_d:.1f},{sat_d:.1f})"
    )

    # Verify ffprobe + volumedetect on e2e_single_grade.mp4
    pr = subprocess.run(
        [find_ffprobe(), "-v", "error", "-print_format", "json", "-show_streams", str(out_mp4)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert pr.returncode == 0
    streams = json.loads(pr.stdout)["streams"]
    v_s = next(s for s in streams if s["codec_type"] == "video")
    a_s = next(s for s in streams if s["codec_type"] == "audio")
    assert v_s["codec_name"] == "h264"
    assert v_s["pix_fmt"] == "yuv420p"
    assert a_s["codec_name"] == "aac"

    vd = subprocess.run(
        [find_ffmpeg(), "-hide_banner", "-i", str(out_mp4), "-af", "volumedetect", "-f", "null", "-"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert vd.returncode == 0
    m_vol = re.search(r"mean_volume:\s*([-\d.]+)\s*dB", vd.stderr)
    assert m_vol is not None and float(m_vol.group(1)) > -40.0


def test_pc_webui_single_pass_guard_wiring() -> None:
    app_js = (PROJECT_ROOT / "webui" / "app.js").read_text(encoding="utf-8")
    assert "isBakedPreview" in app_js
    assert "getLiveFilterDecision" in app_js
    assert 'video.style.filter = "none"' in app_js
    assert 'overlay.style.opacity = "0"' in app_js
