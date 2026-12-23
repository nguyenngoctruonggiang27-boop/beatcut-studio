"""End-to-end tests ensuring exported MP4 ALWAYS preserves background music across Smart Cut, Single-Pass LUT, and post-scan music upload."""

from __future__ import annotations

import json
import math
import re
import subprocess
import time
import wave
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from assembler.linear_renderer import render_instant_clean_mp4
from beat_engine.analyzer import decode_audio_mono
from bootstrap.ffmpeg_utils import find_ffmpeg, find_ffprobe, probe_media, run_ffmpeg
from bootstrap.safe_fs import safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app


def _make_sine_wav(out_path: Path, freq_hz: float, duration_sec: float, sr: int = 48000, amp: float = 0.65) -> Path:
    n = int(duration_sec * sr)
    t = np.arange(n, dtype=np.float32) / float(sr)
    sig = amp * np.sin(2.0 * math.pi * freq_hz * t)
    stereo = np.stack([sig, sig], axis=1)
    pcm = (np.clip(stereo, -0.98, 0.98) * 32767.0).astype(np.int16)
    with wave.open(str(out_path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())
    return out_path


def _make_game_video(out_path: Path, duration_sec: float = 6.0, with_audio: bool = True) -> Path:
    src_filter = "color=c=#2b4238:size=640x360:rate=30:duration={d:.2f}".format(d=duration_sec)
    vf = "drawbox=x=120:y=180:w=120:h=120:color=0x3a6ea5@1.0:t=fill"
    if with_audio:
        wav_tmp = out_path.with_suffix(".game440.wav")
        _make_sine_wav(wav_tmp, freq_hz=440.0, duration_sec=duration_sec, amp=0.18)
        try:
            run_ffmpeg(
                [
                    "-y",
                    "-f", "lavfi", "-i", src_filter,
                    "-i", str(wav_tmp),
                    "-vf", vf,
                    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
                    "-shortest",
                    str(out_path),
                ],
                timeout=90,
            )
        finally:
            if wav_tmp.exists():
                wav_tmp.unlink()
    else:
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", src_filter,
                "-vf", vf,
                "-an",
                "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p",
                str(out_path),
            ],
            timeout=90,
        )
    return out_path


def _assert_mp4_has_1200hz_aac(mp4_path: Path) -> None:
    ffprobe_bin = find_ffprobe()
    ffmpeg_bin = find_ffmpeg()

    # 1. ffprobe audio stream check
    pr = subprocess.run(
        [ffprobe_bin, "-v", "error", "-show_streams", "-of", "json", str(mp4_path)],
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    streams = json.loads(pr.stdout).get("streams", [])
    a_streams = [s for s in streams if s.get("codec_type") == "audio"]
    assert a_streams, f"No audio stream found in {mp4_path}"
    assert a_streams[0].get("codec_name") == "aac", f"Expected aac, got {a_streams[0].get('codec_name')}"
    assert int(a_streams[0].get("channels", 0)) == 2, f"Expected stereo (2ch), got {a_streams[0].get('channels')}"

    # 2. volumedetect mean_volume > -40 dB
    vr = subprocess.run(
        [ffmpeg_bin, "-v", "info", "-i", str(mp4_path), "-af", "volumedetect", "-f", "null", "-"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    m = re.search(r"mean_volume:\s*([-\d.]+)\s*dB", vr.stderr)
    assert m is not None, f"Could not parse mean_volume from ffmpeg stderr:\n{vr.stderr}"
    mean_db = float(m.group(1))
    assert mean_db > -40.0, f"Output audio too quiet/silent ({mean_db:.1f} dB) in {mp4_path}"

    # 3. FFT dominant peak near 1200 Hz (1100-1300 Hz)
    sample_rate = 22050
    y, _dur = decode_audio_mono(mp4_path, sr=sample_rate)
    assert y.size > sample_rate // 2, f"Decoded audio too short ({y.size} samples)"
    i0 = int(len(y) // 4)
    i1 = i0 + int(min(len(y) // 2, sample_rate * 2))
    mid = y[i0:i1]
    win = np.hanning(len(mid))
    spec = np.abs(np.fft.rfft(mid * win))
    freqs = np.fft.rfftfreq(len(mid), d=1.0 / sample_rate)
    peak_hz = float(freqs[int(np.argmax(spec))])
    assert 1100.0 <= peak_hz <= 1300.0, f"Expected dominant ~1200 Hz music peak, got {peak_hz:.1f} Hz"


def _run_render_case(
    tmp_path: Path,
    *,
    video_path: Path,
    music_path: Path,
    tag: str,
    color_filter: str,
    color_intensity: float,
    music_start_sec: float = 5.0,
) -> None:
    vp = probe_media(video_path)
    ap = probe_media(music_path)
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
        sample_rate=ap.sample_rate or 48000,
    )
    keeps = [
        TimeInterval(start=0.5, end=2.5, label="clean"),
        TimeInterval(start=3.2, end=5.4, label="clean"),
    ]
    spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=a_info,
        keep_segments=keeps,
        game_volume=0.25 if vp.has_audio else 0.0,
        music_volume=1.0,
        aspect_mode="original",
        impact_mode="none",
        color_filter=color_filter,
        color_intensity=color_intensity,
        audio_offset_sec=music_start_sec,
        music_start_mode="manual",
    )
    out_mp4 = tmp_path / f"{tag}.mp4"
    render_instant_clean_mp4(spec, out_mp4, resolution="original")
    _assert_mp4_has_1200hz_aac(out_mp4)


def test_smart_cut_and_lut_preserve_music_with_and_without_game_audio(tmp_path: Path) -> None:
    music_wav = _make_sine_wav(tmp_path / "music_1200hz_40s.wav", freq_hz=1200.0, duration_sec=40.0, amp=0.7)
    game_with_audio = _make_game_video(tmp_path / "game_with_audio.mp4", duration_sec=6.0, with_audio=True)
    game_silent = _make_game_video(tmp_path / "game_silent.mp4", duration_sec=6.0, with_audio=False)

    # Smart Cut (-c:v copy)
    _run_render_case(
        tmp_path,
        video_path=game_with_audio,
        music_path=music_wav,
        tag="sc_with_audio",
        color_filter="none",
        color_intensity=0.0,
    )
    _run_render_case(
        tmp_path,
        video_path=game_silent,
        music_path=music_wav,
        tag="sc_silent",
        color_filter="none",
        color_intensity=0.0,
    )

    # Single-Pass LUT (ig_plum_rose_matte 85%)
    _run_render_case(
        tmp_path,
        video_path=game_with_audio,
        music_path=music_wav,
        tag="lut_with_audio",
        color_filter="ig_plum_rose_matte",
        color_intensity=0.85,
    )
    _run_render_case(
        tmp_path,
        video_path=game_silent,
        music_path=music_wav,
        tag="lut_silent",
        color_filter="ig_plum_rose_matte",
        color_intensity=0.85,
    )


def test_api_upload_music_after_analyze_still_exports_music(tmp_path: Path) -> None:
    music_wav = _make_sine_wav(tmp_path / "music_after_1200hz.wav", freq_hz=1200.0, duration_sec=40.0, amp=0.7)
    game_mp4 = _make_game_video(tmp_path / "game_for_api.mp4", duration_sec=5.5, with_audio=True)
    headers = {"X-Session-ID": "test-export-audio-after-scan"}

    with TestClient(app) as client:
        with open(game_mp4, "rb") as vf:
            up_v = client.post(
                "/api/upload",
                headers=headers,
                data={"kind": "video"},
                files={"file": ("game.mp4", vf, "video/mp4")},
            )
        assert up_v.status_code == 200, up_v.text
        vid = up_v.json()["media_id"]

        # 1. Analyze FIRST without music uploaded
        ana = client.post(
            "/api/instant/analyze",
            headers=headers,
            json={"video_id": vid, "audio_id": None, "game_volume": 0.2, "music_volume": 1.0},
        )
        assert ana.status_code == 200, ana.text

        # 2. Upload 1200 Hz music AFTER scan
        with open(music_wav, "rb") as af:
            up_a = client.post(
                "/api/upload",
                headers=headers,
                data={"kind": "audio"},
                files={"file": ("music_1200.wav", af, "audio/wav")},
            )
        assert up_a.status_code == 200, up_a.text
        aid = up_a.json()["media_id"]

        # 3. Render with audio_id passed explicitly (Smart Cut path: none + original)
        ren = client.post(
            "/api/highlight/render",
            headers=headers,
            json={
                "mode": "hd",
                "resolution": "original",
                "audio_id": aid,
                "game_volume": 0.2,
                "music_volume": 1.0,
                "music_start_mode": "manual",
                "music_start_sec": 3.0,
                "aspect_mode": "original",
                "impact_mode": "none",
                "color_filter": "none",
                "color_intensity": 0.0,
            },
        )
        assert ren.status_code == 200, ren.text
        job_id = ren.json()["job_id"]

        final_st = None
        for _ in range(120):
            st_r = client.get(f"/api/highlight/status/{job_id}", headers=headers)
            assert st_r.status_code == 200
            st = st_r.json()
            if st["state"] in ("done", "error", "cancelled"):
                final_st = st
                break
            time.sleep(0.25)

        assert final_st is not None and final_st["state"] == "done", f"Render failed: {final_st}"
        dl = client.get(final_st["download_url"], headers=headers)
        assert dl.status_code == 200
        out_path = tmp_path / "api_exported.mp4"
        out_path.write_bytes(dl.content)
        try:
            _assert_mp4_has_1200hz_aac(out_path)
        finally:
            safe_delete_temp(out_path)
