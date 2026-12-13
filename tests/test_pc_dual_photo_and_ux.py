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
    evaluate_double_flash_transition,
    evaluate_dual_photo_frame,
    pick_music_keyframes,
    render_dual_photo_mp4,
)
from assembler.linear_renderer import build_instant_ffmpeg_command
from bootstrap.ffmpeg_utils import find_ffmpeg, probe_media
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
    assert evaluate_dual_photo_frame(tl_med, 0.33)["fadeAlpha"] == 1.0

    # Photo 1 Ease-Out CapCut curve (>45% moved by u=0.25 on 0.45->0.90) + Full-Interval Black Overlay Fade-Out (default 24%)
    st_u25 = evaluate_dual_photo_frame(tl_med, 0.45 + 0.25 * 0.45)
    assert abs((st_u25["offsetX"] - (-0.032)) / 0.032) > 0.45
    assert abs(evaluate_dual_photo_frame(tl_med, 0.45)["offsetX"] - (-0.032)) < 1e-4
    assert 0.22 <= evaluate_dual_photo_frame(tl_med, 0.45 + 0.01 * 0.45)["blackFlashAlpha"] <= 0.25
    assert evaluate_dual_photo_frame(tl_med, 0.45 + 0.50 * 0.45)["blackFlashAlpha"] > 0.08
    assert evaluate_dual_photo_frame(tl_med, 0.45 + 0.99 * 0.45)["blackFlashAlpha"] < 0.01
    assert abs(evaluate_dual_photo_frame(tl_med, 1.35)["offsetX"] - 0.032) < 1e-4
    assert abs(evaluate_dual_photo_frame(tl_med, 2.25)["offsetY"] - 0.028) < 1e-4

    st_cut = evaluate_dual_photo_frame(tl_med, 3.60)
    assert st_cut["activePhoto"] == 2 and st_cut["applyPhoto1Filter"] is False and st_cut["vignetteEnabled"] is True
    assert st_cut["blurAmount"] >= 0.02 and st_cut["rgbSplit"] >= 0.005
    assert abs(st_cut["visualZoom"] - 1.10) < 1e-3
    assert abs(st_cut["rotationRad"]) < 1e-5

    # Photo 2 Zoom 110% -> 105% -> 100% + Tilt 0 -> +2 -> -2 deg
    t2 = 10.0 - 3.60
    st_mid_tilt = evaluate_dual_photo_frame(tl_med, 3.60 + 0.5 * t2)
    st_q3 = evaluate_dual_photo_frame(tl_med, 3.60 + 0.75 * t2)
    st_end = evaluate_dual_photo_frame(tl_med, 10.0)
    assert abs(st_mid_tilt["visualZoom"] - 1.05) < 1e-3
    assert abs(st_mid_tilt["rotationRad"] * 180.0 / 3.14159265 - 2.0) < 0.1
    assert abs(st_q3["rotationRad"] * 180.0 / 3.14159265) < 0.05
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
    assert 0.22 <= evaluate_dual_photo_frame(tl_med, p2_beats[2] + 0.01 * b_span)["blackFlashAlpha"] <= 0.25
    assert evaluate_dual_photo_frame(tl_med, p2_beats[2] + 0.50 * b_span)["blackFlashAlpha"] > 0.08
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
    assert st_p1["blurAmount"] >= 0.025 and st_p1["bloomGain"] >= 0.25 and st_p1["rgbSplit"] >= 0.008

    st_val = evaluate_double_flash_transition(drop_t + 0.11, drop_t, "double_flash")
    assert st_val["blurAmount"] < 0.011 and st_val["bloomGain"] < 0.08

    st_p2 = evaluate_double_flash_transition(drop_t + 0.18, drop_t, "double_flash")
    assert st_p2["blurAmount"] >= 0.015 and st_p2["bloomGain"] >= 0.14
    assert st_p2["blurAmount"] >= st_val["blurAmount"] * 1.8
    assert st_p2["bloomGain"] >= st_val["bloomGain"] * 1.8

    st_end = evaluate_double_flash_transition(drop_t + 0.36, drop_t, "double_flash")
    assert st_end["blurAmount"] == 0.0 and st_end["bloomGain"] == 0.0 and st_end["darkDip"] == 0.0
    assert st_end["rgbSplit"] == 0.0 and st_end["zoomPulse"] == 0.0 and st_end["photoMix"] == 1.0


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
    assert "boxblur=24:6" in fc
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
