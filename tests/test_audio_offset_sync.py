"""Unit tests for negative game_audio_offset_ms (-400ms pull-forward) and rapid 5s sync test."""

from __future__ import annotations

import math
import os
import wave
from pathlib import Path

import cv2
import numpy as np
from fastapi.testclient import TestClient

from assembler.linear_renderer import build_instant_ffmpeg_command, render_instant_clean_mp4
from beat_engine.analyzer import ANALYSIS_SR, decode_audio_mono
from bootstrap.ffmpeg_utils import probe_media, run_ffmpeg
from bootstrap.safe_fs import safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app


def _make_delayed_audio_video(out_path: Path, flashes: list[float], delay_sec: float = 0.4) -> Path:
    """Create a 60fps MP4 where audio beeps intentionally lag video flashes by +delay_sec."""
    sr = 44100
    dur = 6.5
    n = int(dur * sr)
    audio = np.zeros(n, dtype=np.float32)
    for f_t in flashes:
        beep_t = f_t + delay_sec
        i0 = int(beep_t * sr)
        i1 = min(n, i0 + int(0.12 * sr))
        if i1 > i0:
            lt = np.arange(i1 - i0, dtype=np.float32) / float(sr)
            audio[i0:i1] += 0.90 * np.exp(-lt * 16.0) * np.sin(2.0 * math.pi * 440.0 * lt)

    wav_tmp = out_path.with_suffix(".delayed.wav")
    with wave.open(str(wav_tmp), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes((np.clip(audio, -0.98, 0.98) * 32767.0).astype(np.int16).tobytes())

    expr = "+".join(f"between(t,{tb:.4f},{tb + 0.05:.4f})" for tb in flashes)
    vf = f"drawbox=x=0:y=0:w=iw:h=ih:color=white@0.95:t=fill:enable='{expr}'"
    try:
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", f"color=c=#141824:s=640x360:r=60:d={dur:.2f}",
                "-i", str(wav_tmp),
                "-vf", vf,
                "-r", "60", "-fps_mode", "cfr",
                "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k", "-shortest",
                str(out_path),
            ],
            timeout=90,
        )
    finally:
        if wav_tmp.exists():
            wav_tmp.unlink()
    return out_path


def test_negative_offset_400ms_pulls_delayed_audio_into_sync(tmp_path: Path) -> None:
    """Audio delayed +400ms behind white flashes -> offset_ms=-400 pulls audio earlier within <= 20ms."""
    flashes = [1.5, 4.0]
    src = _make_delayed_audio_video(tmp_path / "delayed_400ms.mp4", flashes=flashes, delay_sec=0.4)

    vp = probe_media(src)
    v_info = MediaInfo(
        path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
        fps=vp.fps, is_vfr=vp.is_vfr, has_audio=True, sample_rate=vp.sample_rate,
    )
    keeps = [TimeInterval(start=0.0, end=5.5, label="clean")]
    spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=None,
        keep_segments=keeps,
        game_volume=1.0,
        game_audio_offset_ms=-400,
    )

    out_mp4 = tmp_path / "fixed_sync.mp4"
    cmd = build_instant_ffmpeg_command(spec, out_mp4, resolution="720p")
    fc = cmd[cmd.index("-filter_complex") + 1]
    assert "adelay" not in fc  # negative offset must shift trim window, NOT use adelay
    assert "first_pts=0" not in fc

    render_instant_clean_mp4(spec, out_mp4, resolution="720p")

    cap = cv2.VideoCapture(str(out_mp4))
    fps = cap.get(cv2.CAP_PROP_FPS) or 60.0
    lumas: list[float] = []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        lumas.append(float(np.mean(frame)))
    cap.release()
    arr = np.asarray(lumas, dtype=np.float32)
    above = arr > (float(np.median(arr)) + 45.0)
    v_flashes: list[float] = []
    in_f = False
    for idx, flag in enumerate(above.tolist()):
        if flag and not in_f:
            if not v_flashes or (idx / fps) - v_flashes[-1] > 0.5:
                v_flashes.append(idx / fps)
            in_f = True
        elif not flag:
            in_f = False

    y, _ = decode_audio_mono(out_mp4, sr=ANALYSIS_SR)
    win = max(16, int(0.005 * ANALYSIS_SR))
    env = np.convolve(np.abs(y), np.ones(win, dtype=np.float32) / win, mode="same")
    thresh = max(0.15, float(np.max(env)) * 0.40)
    a_bursts: list[float] = []
    i = 0
    cooldown = int(0.5 * ANALYSIS_SR)
    while i < len(env):
        if env[i] >= thresh:
            a_bursts.append(i / float(ANALYSIS_SR))
            i += cooldown
        else:
            i += 1

    assert len(v_flashes) == 2 and len(a_bursts) == 2
    for idx in range(2):
        err_ms = abs(v_flashes[idx] - a_bursts[idx]) * 1000.0
        assert err_ms <= 20.0, f"Impact #{idx} sync error after -400ms fix = {err_ms:.2f}ms > 20ms"


def test_api_sync_test_5s_endpoint(tmp_path: Path) -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    src = _make_delayed_audio_video(tmp_path / "sync5s_src.mp4", flashes=[2.0], delay_sec=0.35)
    out_p: Path | None = None
    try:
        with TestClient(app) as client:
            with open(src, "rb") as vf:
                up = client.post("/api/upload", data={"kind": "video"}, files={"file": ("sync5s.mp4", vf, "video/mp4")})
            assert up.status_code == 200
            res = client.post("/api/export/sync-test", json={"game_audio_offset_ms": -350, "game_volume": 1.0})
            assert res.status_code == 200, res.text
            out_p = Path(res.json()["output_path"])
            assert out_p.is_file()
            pr = probe_media(out_p)
            assert 4.5 <= pr.duration_sec <= 5.2
    finally:
        if out_p and out_p.exists():
            safe_delete_temp(out_p)
