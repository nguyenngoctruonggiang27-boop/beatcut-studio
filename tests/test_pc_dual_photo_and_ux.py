"""Tests for PC Dual-Photo Split Blur-Pulse FFmpeg renderer and Tab 1 UX upgrades."""

from __future__ import annotations

import os
import re
import subprocess
import wave
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

from assembler.color_filters import build_color_filter_chain
from assembler.dual_photo_renderer import (
    analyze_beats_and_drop_audio,
    build_bpm_beat_grid,
    build_dual_photo_timeline,
    detect_pure_kick_times,
    evaluate_double_flash_transition,
    evaluate_dual_photo_frame,
    pick_music_keyframes,
    render_dual_photo_mp4,
)
from assembler.linear_renderer import build_instant_ffmpeg_command
from bootstrap.ffmpeg_utils import find_ffmpeg, probe_media, run_ffmpeg
from bootstrap.safe_fs import safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app


def _make_wav(path: Path, dur: float = 2.0, sr: int = 44100) -> None:
    t = np.arange(int(dur * sr)) / sr
    sig = 0.65 * np.sin(2 * np.pi * 110 * t)
    pcm = (np.clip(sig, -0.95, 0.95) * 32767).astype(np.int16)
    stereo = np.column_stack([pcm, pcm]).tobytes()
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(stereo)


def test_blur_pulse_state_and_film_vintage_sharp_filter():
    grid = pick_music_keyframes([1.0, 2.0, 5.0, 5.47, 5.94, 6.41], 5.0, 10.0)
    assert 105 <= grid["bpm"] <= 168
    assert grid["photo2BeatTimes"][0] == 5.0

    # Anti-half-tempo: 0.80s spacing folds to 0.36-0.56s cleanly
    slow_grid = pick_music_keyframes([0.4 + i * 0.80 for i in range(14)], 4.8, 12.0)
    all_kf = sorted({*slow_grid["photo1KeyTimes"], *slow_grid["photo2BeatTimes"]})
    avg_gap = (all_kf[-1] - all_kf[0]) / max(1, len(all_kf) - 1)
    assert 0.35 <= avg_gap <= 0.58

    p1_keys = [0.0, 0.45, 0.90, 1.35, 1.80, 2.25, 2.70, 3.15, 3.60]
    p2_beats = [3.60, 4.05, 4.50, 4.95, 5.40, 5.85, 6.30, 6.75, 7.20, 7.65, 8.10, 8.55, 9.00, 9.45]
    tl_light = build_dual_photo_timeline(10.0, 3.60, [], p1_keys, p2_beats, 130, "light")
    tl_med = build_dual_photo_timeline(10.0, 3.60, [], p1_keys, p2_beats, 130, "medium")
    tl_strong = build_dual_photo_timeline(10.0, 3.60, [], p1_keys, p2_beats, 130, "strong")

    st0 = evaluate_dual_photo_frame(tl_med, 0.0)
    assert st0["activePhoto"] == 1 and st0["applyPhoto1Filter"] is True and st0["vignetteEnabled"] is True and st0["fadeAlpha"] == 0.0
    assert 0.75 < evaluate_dual_photo_frame(tl_med, 0.33)["fadeAlpha"] < 1.0
    assert evaluate_dual_photo_frame(tl_med, 0.65)["fadeAlpha"] == 1.0

    # Calm Photo 1 Bezier Ease-Out (>45% moved by u=0.25 on 0.45->0.90) + Optical Exposure Dip (~18.7%)
    st_u25 = evaluate_dual_photo_frame(tl_med, 0.45 + 0.25 * 0.45)
    assert abs((st_u25["offsetX"] - (-0.014)) / 0.014) > 0.45
    assert abs(evaluate_dual_photo_frame(tl_med, 0.45)["offsetX"] - (-0.014)) < 1e-4
    assert evaluate_dual_photo_frame(tl_med, 0.46)["blackFlashAlpha"] == 0.0
    assert 0.175 <= evaluate_dual_photo_frame(tl_med, 0.90 + 0.01 * 0.45)["blackFlashAlpha"] <= 0.195
    assert evaluate_dual_photo_frame(tl_med, 0.90 + 0.50 * 0.45)["blackFlashAlpha"] > 0.05
    assert evaluate_dual_photo_frame(tl_med, 0.90 + 0.99 * 0.45)["blackFlashAlpha"] < 0.01
    assert abs(evaluate_dual_photo_frame(tl_med, 1.35)["offsetX"] - 0.014) < 1e-4
    assert abs(evaluate_dual_photo_frame(tl_med, 2.25)["offsetY"] - 0.0118) < 1e-4

    # Photo 1 drift scales calmly by photo1_motion_strength (subtle < medium < strong)
    tl_p1_sub = build_dual_photo_timeline(10.0, 3.60, [], p1_keys, p2_beats, 130, "medium", photo1_motion_strength="subtle")
    tl_p1_str = build_dual_photo_timeline(10.0, 3.60, [], p1_keys, p2_beats, 130, "medium", photo1_motion_strength="strong")
    assert abs(evaluate_dual_photo_frame(tl_p1_sub, 0.45)["offsetX"]) < abs(evaluate_dual_photo_frame(tl_med, 0.45)["offsetX"])
    assert abs(evaluate_dual_photo_frame(tl_med, 0.45)["offsetX"]) < abs(evaluate_dual_photo_frame(tl_p1_str, 0.45)["offsetX"]) <= 0.016

    st_cut = evaluate_dual_photo_frame(tl_med, 3.60)
    assert st_cut["activePhoto"] == 2 and st_cut["applyPhoto1Filter"] is False and st_cut["vignetteEnabled"] is True
    assert st_cut["blurAmount"] >= 0.02 and 0.003 <= st_cut["rgbSplit"] <= 0.0045
    assert abs(st_cut["visualZoom"] - 1.10) < 1e-3
    assert abs(st_cut["rotationRad"] * 180.0 / 3.14159265 - 2.0) < 0.1

    # Photo 2 Zoom 110% -> 105% -> 100% + Tilt +2 -> 0 -> -2 deg
    t2 = 10.0 - 3.60
    st_mid_tilt = evaluate_dual_photo_frame(tl_med, 3.60 + 0.5 * t2)
    st_end = evaluate_dual_photo_frame(tl_med, 10.0)
    assert abs(st_mid_tilt["visualZoom"] - 1.05) < 1e-3
    assert abs(st_mid_tilt["rotationRad"] * 180.0 / 3.14159265) < 0.05
    assert abs(st_end["visualZoom"] - 1.00) < 1e-3
    assert abs(st_end["rotationRad"] * 180.0 / 3.14159265 - (-2.0)) < 0.1
    assert st_end["scale"] >= 1.07

    # Photo 2 Y=0 at beat, Y=5 (0.0052) at midpoint, Full-Interval Black Overlay Fade-Out
    for kf in p2_beats:
        assert abs(evaluate_dual_photo_frame(tl_med, kf)["offsetY"]) < 1e-5
    mid_beat = (p2_beats[2] + p2_beats[3]) / 2.0
    bl = evaluate_dual_photo_frame(tl_light, mid_beat)
    bm = evaluate_dual_photo_frame(tl_med, mid_beat)
    bs = evaluate_dual_photo_frame(tl_strong, mid_beat)
    assert bm["offsetX"] == 0.0 and abs(bm["offsetY"] - 0.0052) < 1e-4
    assert bl["offsetY"] < bm["offsetY"] < bs["offsetY"]
    b_span = p2_beats[3] - p2_beats[2]
    assert 0.175 <= evaluate_dual_photo_frame(tl_med, p2_beats[2] + 0.01 * b_span)["blackFlashAlpha"] <= 0.195
    assert evaluate_dual_photo_frame(tl_med, p2_beats[2] + 0.50 * b_span)["blackFlashAlpha"] > 0.05
    assert evaluate_dual_photo_frame(tl_med, p2_beats[2] + 0.99 * b_span)["blackFlashAlpha"] < 0.01

    st_out = evaluate_dual_photo_frame(tl_med, 9.95)
    assert st_out["fadeAlpha"] < 0.45 and st_out["blurAmount"] > 0.01

    chain_warm = build_color_filter_chain("film_vintage_sharp", 0.85)
    chain_cool = build_color_filter_chain("film_cool", 0.85)
    assert "curves=" in chain_warm and "eq=" in chain_warm
    assert "curves=" in chain_cool and "eq=" in chain_cool


def test_double_flash_transition_curve():
    drop_t = 5.0
    st_dip = evaluate_double_flash_transition(drop_t - 0.18, drop_t, "double_flash")
    assert st_dip["darkDip"] >= 0.45

    st_p1 = evaluate_double_flash_transition(drop_t, drop_t, "double_flash")
    assert st_p1["blurAmount"] >= 0.025 and st_p1["bloomGain"] >= 0.25 and 0.003 <= st_p1["rgbSplit"] <= 0.0045

    st_val = evaluate_double_flash_transition(drop_t + 0.11, drop_t, "double_flash")
    assert st_val["blurAmount"] < 0.011 and st_val["bloomGain"] < 0.08

    st_p2 = evaluate_double_flash_transition(drop_t + 0.18, drop_t, "double_flash")
    assert st_p2["blurAmount"] >= 0.015 and st_p2["bloomGain"] >= 0.14
    assert st_p2["blurAmount"] >= st_val["blurAmount"] * 1.8
    assert st_p2["bloomGain"] >= st_val["bloomGain"] * 1.8

    st_end = evaluate_double_flash_transition(drop_t + 0.36, drop_t, "double_flash")
    assert st_end["blurAmount"] == 0.0 and st_end["bloomGain"] == 0.0 and st_end["darkDip"] == 0.0
    assert st_end["rgbSplit"] == 0.0 and st_end["zoomPulse"] == 0.0 and st_end["photoMix"] == 1.0


def test_pure_kick_anti_false_positive_and_rotation():
    sr = 16000
    dur = 12.0
    pcm = np.zeros(int(sr * dur), dtype=np.float32)
    t_arr = np.arange(len(pcm), dtype=np.float32) / sr

    # 0.0-3.5s vocal/synth + 2000Hz claps
    m0 = t_arr < 3.5
    pcm[m0] = 0.22 * np.sin(2 * np.pi * 580 * t_arr[m0]) + 0.16 * np.sin(2 * np.pi * 1120 * t_arr[m0])
    for sec in np.arange(0.5, 3.4, 0.5):
        i0 = int(sec * sr)
        k = np.arange(int(0.06 * sr))
        pcm[i0 : i0 + len(k)] += 0.65 * np.sin(2 * np.pi * 2000 * k / sr) * np.exp(-k / 180.0)

    k1 = [3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5]
    k2 = [10.0, 10.5, 11.0, 11.5]
    for sec in [*k1, *k2]:
        i0 = int(sec * sr)
        k = np.arange(int(0.18 * sr))
        if i0 + len(k) <= len(pcm):
            pcm[i0 : i0 + len(k)] += 0.85 * np.sin(2 * np.pi * 60 * k / sr) * np.exp(-k / 1400.0)

    m_br = (t_arr >= 8.0) & (t_arr < 10.0)
    pcm[m_br] += 0.25 * np.sin(2 * np.pi * 800 * t_arr[m_br])

    detected = detect_pure_kick_times(pcm, sr)
    assert [k for k in detected if 0.0 <= k <= 3.3] == []
    assert [k for k in detected if 8.2 <= k <= 9.8] == []
    for target in [*k1, *k2]:
        assert any(abs(d - target) < 0.04 for d in detected)

    tl = build_dual_photo_timeline(
        duration_sec=12.0,
        drop_time=3.5,
        beat_times=[],
        motion_grid_times=[0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5],
        kick_times=detected,
        bpm=120,
    )
    for ts in (0.5, 1.0, 1.5, 2.0, 2.5, 3.0):
        assert evaluate_dual_photo_frame(tl, ts)["blackFlashAlpha"] == 0.0
    for ts in (8.6, 9.0, 9.4, 9.8):
        st_g = evaluate_dual_photo_frame(tl, ts)
        assert st_g["blackFlashAlpha"] == 0.0 and st_g["offsetY"] == 0.0

    p0 = evaluate_dual_photo_frame(tl, 3.5)
    ph = evaluate_dual_photo_frame(tl, 3.5 + 0.5 * (12.0 - 3.5))
    p1 = evaluate_dual_photo_frame(tl, 12.0)
    assert abs(p0["rotationRad"] * 180.0 / 3.14159265 - 2.0) < 0.05 and abs(p0["visualZoom"] - 1.10) < 1e-3
    assert abs(ph["rotationRad"] * 180.0 / 3.14159265) < 0.05 and abs(ph["visualZoom"] - 1.05) < 1e-3
    assert abs(p1["rotationRad"] * 180.0 / 3.14159265 - (-2.0)) < 0.05 and abs(p1["visualZoom"] - 1.00) < 1e-3


def test_pc_bass_kick_analyzer_detects_kicks_and_drop(tmp_path: Path):
    sr = 16000
    dur = 8.0
    sig = np.zeros(int(sr * dur), dtype=np.float32)
    for sec in (1.0, 2.0, 3.0):
        i0 = int(sec * sr)
        k = np.arange(int(0.14 * sr))
        sig[i0 : i0 + len(k)] = 0.25 * np.sin(2 * np.pi * 80 * k / sr) * np.exp(-k / 1200.0)
    for sec in (4.0, 4.6, 5.2, 5.8):
        i0 = int(sec * sr)
        k = np.arange(int(0.22 * sr))
        sig[i0 : i0 + len(k)] = 0.90 * np.sin(2 * np.pi * 65 * k / sr) * np.exp(-k / 2000.0)
    pcm = (np.clip(sig, -0.95, 0.95) * 32767).astype(np.int16)
    wav_path = tmp_path / "kicks.wav"
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(np.column_stack([pcm, pcm]).tobytes())

    beats, drop = analyze_beats_and_drop_audio(wav_path, dur)
    assert len(beats) >= 4
    assert 2.0 <= drop <= 5.8


def test_instant_linear_impact_and_blur_bg():
    vinfo = MediaInfo(
        path="dummy.mp4", duration_sec=10.0, width=1280, height=720, fps=30.0, has_audio=True, sample_rate=48000
    )
    keeps = [TimeInterval(start=0.0, end=3.0, label="clean"), TimeInterval(start=4.0, end=7.0, label="clean")]
    spec = build_instant_clean_timeline(
        video_info=vinfo,
        audio_info=None,
        keep_segments=keeps,
        aspect_mode="9_16_blur_bg",
        impact_mode="zoom_punch",
        pan_x=0.25,
        color_filter="film_vintage_sharp",
        color_intensity=0.85,
    )
    args = build_instant_ffmpeg_command(spec, "out.mp4", resolution="720p_fast")
    fc = args[args.index("-filter_complex") + 1]
    assert "force_original_aspect_ratio=decrease" in fc
    assert "pad=720:1280" in fc
    assert "720:1280" in fc
    assert "crop=w=720:h=1280" in fc  # zoom_punch applied on segment 1


def test_render_dual_photo_mp4_produces_valid_h264_and_aac(tmp_path: Path):
    top_img = tmp_path / "top.png"
    bot_img = tmp_path / "bot.png"
    wav_file = tmp_path / "music.wav"
    out_mp4 = tmp_path / "dual_out.mp4"

    Image.new("RGB", (400, 400), (220, 120, 45)).save(top_img)
    Image.new("RGB", (400, 400), (40, 130, 225)).save(bot_img)
    _make_wav(wav_file, dur=3.0)

    render_dual_photo_mp4(
        top_image_path=top_img,
        bottom_image_path=bot_img,
        audio_path=wav_file,
        output_path=out_mp4,
        top_transform={"panX": 0.05, "panY": -0.05, "zoom": 1.1},
        bottom_transform={"panX": 0.0, "panY": 0.0, "zoom": 1.0},
        duration_sec=2.0,
        beat_times=[0.8, 1.4],
        drop_time=1.0,
        quality="720p30",
        color_filter="none",
        color_intensity=0.0,
        music_volume=1.0,
        music_start_sec=0.5,
    )
    assert out_mp4.is_file() and out_mp4.stat().st_size > 10_000
    probe = probe_media(out_mp4)
    assert probe.width == 720 and probe.height == 1280
    assert probe.codec_video == "h264"
    assert probe.has_audio and probe.codec_audio == "aac" and probe.sample_rate > 0

    ffmpeg = find_ffmpeg()
    vd = subprocess.run([ffmpeg, "-i", str(out_mp4), "-af", "volumedetect", "-f", "null", "-"], capture_output=True, text=True)
    m = re.search(r"mean_volume:\s*([-\d.]+)\s*dB", vd.stderr)
    assert m is not None and float(m.group(1)) > -55.0

    # Verify full-screen sequential frames (zero 50/50 split): 0.5s = Photo 1 orange everywhere; 1.4s = Photo 2 blue everywhere
    f1_png = tmp_path / "f1.png"
    f2_png = tmp_path / "f2.png"
    subprocess.run([ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-ss", "0.50", "-i", str(out_mp4), "-frames:v", "1", str(f1_png)], check=True)
    subprocess.run([ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-ss", "1.40", "-i", str(out_mp4), "-frames:v", "1", str(f2_png)], check=True)
    a1 = np.asarray(Image.open(f1_png), dtype=np.float32)
    a2 = np.asarray(Image.open(f2_png), dtype=np.float32)
    assert a1[:500].mean(axis=(0, 1))[0] > a1[:500].mean(axis=(0, 1))[2] + 40
    assert a1[780:].mean(axis=(0, 1))[0] > a1[780:].mean(axis=(0, 1))[2] + 40
    assert a2[:500].mean(axis=(0, 1))[2] > a2[:500].mean(axis=(0, 1))[0] + 40
    assert a2[780:].mean(axis=(0, 1))[2] > a2[780:].mean(axis=(0, 1))[0] + 40


def test_api_dual_photo_export_endpoint(tmp_path: Path):
    top_img = tmp_path / "top.png"
    bot_img = tmp_path / "bot.png"
    wav_file = tmp_path / "music.wav"
    Image.new("RGB", (320, 320), (180, 90, 110)).save(top_img)
    Image.new("RGB", (320, 320), (40, 110, 190)).save(bot_img)
    _make_wav(wav_file, dur=1.8)

    old_env = os.environ.get("BEATCUT_NO_AUTOSHUTDOWN")
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    try:
        with TestClient(app) as client:
            r_health = client.get("/api/health")
            assert r_health.status_code == 200

            with open(top_img, "rb") as f1, open(bot_img, "rb") as f2, open(wav_file, "rb") as fa:
                resp = client.post(
                    "/api/dual-photo/export",
                    files={
                        "top_image": ("top.png", f1, "image/png"),
                        "bottom_image": ("bot.png", f2, "image/png"),
                        "audio_file": ("music.wav", fa, "audio/wav"),
                    },
                    data={
                        "duration_sec": "1.5",
                        "beat_times": "[0.6, 1.1]",
                        "drop_time": "0.8",
                        "pulse_strength": "strong",
                        "quality": "720p30",
                        "color_filter": "ig_plum_rose_matte",
                        "color_intensity": "0.85",
                        "music_volume": "1.0",
                        "music_start_sec": "0.6",
                    },
                )
            assert resp.status_code == 200, resp.text
            payload = resp.json()
            assert payload["engine"] == "ffmpeg_pc"
            out_p = Path(payload["output_path"])
            assert out_p.is_file()
            safe_delete_temp(out_p)
    finally:
        if old_env is None:
            os.environ.pop("BEATCUT_NO_AUTOSHUTDOWN", None)
        else:
            os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = old_env


def test_deepseek_config_never_leaks_key(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-test-123")
    with TestClient(app) as client:
        r = client.get("/api/deepseek/config")
        assert r.status_code == 200
        assert "sk-test-123" not in r.text
        data = r.json()
        assert data["configured"] is True
        assert "baseUrl" in data and "model" in data


def test_capcut_lut_file_blocks_traversal_and_outside_paths(tmp_path: Path):
    outside = tmp_path / "evil.cube"
    outside.write_text("TITLE evil\n", encoding="utf-8")
    with TestClient(app) as client:
        r = client.get("/api/capcut/lut-file", params={"path": str(outside)})
        assert r.status_code == 403


def test_whisper_endpoint_returns_501_when_missing(tmp_path: Path, monkeypatch):
    import importlib.util

    orig_find = importlib.util.find_spec
    monkeypatch.setattr(importlib.util, "find_spec", lambda name, *a, **kw: None if name == "faster_whisper" else orig_find(name, *a, **kw))
    wav_file = tmp_path / "a.wav"
    _make_wav(wav_file, dur=0.5)
    with TestClient(app) as client:
        with open(wav_file, "rb") as fa:
            r = client.post("/api/lyrics/whisper", files={"audio_file": ("a.wav", fa, "audio/wav")})
        assert r.status_code == 501


def test_bw_drop_reveal_recipe_timeline_parity():
    recipe = {
        "archetypeId": "bw_drop_reveal",
        "transitionStyle": "double_flash",
        "photo2Filter": "original",
        "overlays": {"vignette": True, "lightLeakIntro": False, "bwReveal": True},
        "motionParams": {
            "photo1DriftAmp": 0.008,
            "photo2TiltStartDeg": 1.5,
            "photo2TiltEndDeg": -1.5,
            "photo2ZoomStart": 1.08,
            "photo2ZoomEnd": 1.0,
            "midBeatLiftY": 0.0052,
            "exposurePulseAmp": 0.187,
        },
    }
    tl = build_dual_photo_timeline(12.0, 5.0, [], recipe=recipe)
    assert evaluate_dual_photo_frame(tl, 4.0)["bwAmount"] == 1.0
    assert evaluate_dual_photo_frame(tl, 5.3)["bwAmount"] < 0.05


def test_pc_api_video_normalize_from_msi_mp4v(tmp_path: Path):
    src_mp4v = tmp_path / "msi_fake_mp4v.mp4"
    run_ffmpeg(
        [
            "-y",
            "-f", "lavfi", "-i", "testsrc=duration=2:size=320x180:rate=24",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
            "-c:v", "mpeg4", "-vtag", "mp4v", "-q:v", "5",
            "-c:a", "aac", "-b:a", "96k", "-shortest",
            str(src_mp4v),
        ],
        timeout=60,
    )
    src_probe = probe_media(src_mp4v)
    assert src_probe.codec_video.lower() == "mpeg4"

    norm_path = None
    orig_path = None
    old_env = os.environ.get("BEATCUT_NO_AUTOSHUTDOWN")
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    try:
        with TestClient(app) as client:
            with open(src_mp4v, "rb") as f:
                up = client.post(
                    "/api/upload",
                    data={"kind": "video"},
                    files={"file": ("msi_fake_mp4v.mp4", f, "video/mp4")},
                )
            assert up.status_code == 200
            up_data = up.json()
            orig_path = Path(up_data["info"]["path"])
            assert up_data["proxy_generated"] is True

            res = client.post("/api/video/normalize", json={"video_id": up_data["media_id"]})
            assert res.status_code == 200
            ndata = res.json()
            assert ndata["normalized"] is True
            assert ndata["original_codec"].lower() == "mpeg4"
            norm_path = Path(ndata["info"]["path"])
            nprobe = probe_media(norm_path)
            assert nprobe.codec_video.lower() == "h264"
            assert nprobe.pix_fmt.lower() in ("yuv420p", "yuvj420p")
            assert nprobe.has_audio is True
    finally:
        if norm_path and norm_path.exists():
            safe_delete_temp(norm_path)
        if orig_path and orig_path.exists():
            safe_delete_temp(orig_path)
        if old_env is None:
            os.environ.pop("BEATCUT_NO_AUTOSHUTDOWN", None)
        else:
            os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = old_env
