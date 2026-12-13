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
    compute_blur_pulse_state,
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
    st0 = compute_blur_pulse_state(0.05, 10.0, [2.0, 7.0], 5.0)
    assert st0["activePhoto"] == 0.0
    assert st0["fadeDark"] > 0.5
    assert st0["fadeBlur"] > 0.2

    st_fade_done = compute_blur_pulse_state(0.33, 10.0, [2.0, 7.0], 5.0)
    assert st_fade_done["fadeDark"] == 0.0

    st_plus = compute_blur_pulse_state(2.2, 10.0, [2.0, 7.0], 5.0)
    assert st_plus["activePhoto"] == 0.0
    assert abs(st_plus["swayX"]) < 1e-6 or abs(st_plus["swayY"]) < 1e-6

    st_cut = compute_blur_pulse_state(5.03, 10.0, [2.0, 7.0], 5.0)
    assert st_cut["activePhoto"] == 1.0
    assert st_cut["transitionBlur"] > 0.4

    st_light = compute_blur_pulse_state(7.035, 10.0, [2.0, 7.0], 5.0, pulse_strength="light")
    st_med = compute_blur_pulse_state(7.035, 10.0, [2.0, 7.0], 5.0, pulse_strength="medium")
    st_strong = compute_blur_pulse_state(7.035, 10.0, [2.0, 7.0], 5.0, pulse_strength="strong")
    assert st_med["swayY"] < -0.003
    assert 1.0 < st_med["breathZoom"] <= 1.03
    assert abs(st_light["swayY"]) < abs(st_med["swayY"]) < abs(st_strong["swayY"])

    st_out = compute_blur_pulse_state(9.95, 10.0, [2.0, 7.0], 5.0)
    assert st_out["fadeDark"] > 0.5

    chain = build_color_filter_chain("film_vintage_sharp", 0.85)
    assert "curves=" in chain
    assert "eq=" in chain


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
