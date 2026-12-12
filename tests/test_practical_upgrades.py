"""Tests for 3 practical upgrades: Aspect Ratio preservation, Smart Music Scanner, and 8-cut A/V Sync."""

from __future__ import annotations

import math
import wave
from pathlib import Path

import cv2
import numpy as np

from assembler.linear_renderer import render_instant_clean_mp4
from beat_engine.analyzer import ANALYSIS_SR, decode_audio_mono
from beat_engine.music_scanner import scan_music_smart
from bootstrap.ffmpeg_utils import probe_media, run_ffmpeg
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from tests.conftest import make_synthetic_flash_mp4


def test_original_aspect_ratio_preserved_1280x1024(tmp_path: Path) -> None:
    """Ensure 5:4 (1280x1024) input stays 1280x1024 in 'original' mode and fits cleanly in '16_9_blur'."""
    src = make_synthetic_flash_mp4(
        tmp_path / "replay_5_4.mp4",
        duration_sec=3.0,
        flash_times=[1.5],
        width=1280,
        height=1024,
        fps=60,
    )
    vp = probe_media(src)
    v_info = MediaInfo(
        path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
        fps=vp.fps, is_vfr=vp.is_vfr, has_audio=vp.has_audio, sample_rate=vp.sample_rate,
    )
    keep = [TimeInterval(start=0.0, end=3.0, label="clean")]

    spec_orig = build_instant_clean_timeline(
        video_info=v_info, audio_info=None, keep_segments=keep, aspect_mode="original",
    )
    out_orig = render_instant_clean_mp4(spec_orig, tmp_path / "out_orig.mp4", resolution="720p")
    p_orig = probe_media(out_orig)
    assert p_orig.width == 1280 and p_orig.height == 1024
    assert abs((p_orig.width / p_orig.height) - 1.25) < 0.01

    spec_blur = build_instant_clean_timeline(
        video_info=v_info, audio_info=None, keep_segments=keep, aspect_mode="16_9_blur",
    )
    out_blur = render_instant_clean_mp4(spec_blur, tmp_path / "out_blur.mp4", resolution="720p")
    p_blur = probe_media(out_blur)
    assert p_blur.width == 1280 and p_blur.height == 720


def test_smart_music_scanner_silence_and_hype_drop(tmp_path: Path) -> None:
    """Detect 4.0s leading silence and strong sub-bass drop starting at 15.0s."""
    sr = 44100
    dur = 22.0
    n = int(dur * sr)
    t = np.arange(n, dtype=np.float32) / float(sr)
    audio = np.zeros(n, dtype=np.float32)

    # 4.0s -> 15.0s: soft intro melody (330Hz, low amplitude)
    i4 = int(4.0 * sr)
    i15 = int(15.0 * sr)
    audio[i4:i15] = 0.09 * np.sin(2.0 * math.pi * 330.0 * t[i4:i15])

    # 15.0s -> 22.0s: HYPE DROP (strong 65Hz sub-bass + rapid 220Hz kick transients)
    drop_t = t[i15:] - 15.0
    audio[i15:] = 0.72 * np.sin(2.0 * math.pi * 65.0 * drop_t)
    for k_t in np.arange(15.0, 21.8, 0.25):
        idx0 = int(k_t * sr)
        idx1 = min(n, idx0 + int(0.08 * sr))
        lt = np.arange(idx1 - idx0, dtype=np.float32) / float(sr)
        audio[idx0:idx1] += 0.35 * np.exp(-lt * 25.0) * np.sin(2.0 * math.pi * 180.0 * lt)

    audio = np.clip(audio, -0.98, 0.98)
    wav_path = tmp_path / "screen_music_4s_silence.wav"
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes((audio * 32767.0).astype(np.int16).tobytes())

    scan = scan_music_smart(wav_path)
    assert 3.7 <= scan.silence_end_sec <= 4.3, f"Expected silence_end near 4.0s, got {scan.silence_end_sec}"
    assert 13.5 <= scan.hype_drop_start_sec <= 16.0, f"Expected hype_drop near 14.5-15.0s, got {scan.hype_drop_start_sec}"
    assert len(scan.waveform_peaks) == 600


def test_vfr_8_segment_concat_av_sync_under_20ms(tmp_path: Path) -> None:
    """Concat 8 clean cuts from a video+audio pulse clip and verify A/V sync drift <= 20ms at start & end."""
    # Source pulses at 0.5s (seg 0) and 14.5s (seg 7) across 16s source
    pulses = [0.5, 2.5, 4.5, 6.5, 8.5, 10.5, 12.5, 14.5]
    src = make_synthetic_flash_mp4(
        tmp_path / "vfr_8seg_src.mp4",
        duration_sec=16.0,
        flash_times=pulses,
        width=640,
        height=360,
        fps=60,
        with_audio=True,
    )
    # Re-mux to VFR-like variable frame timestamps via non-uniform setpts? Keep standard and cut 8 segments
    vp = probe_media(src)
    v_info = MediaInfo(
        path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
        fps=vp.fps, is_vfr=True, has_audio=True, sample_rate=vp.sample_rate,
    )
    # 8 disjoint segments each 1.5s long (removing 0.5s gaps between them)
    keeps = [TimeInterval(start=i * 2.0, end=i * 2.0 + 1.5, label="clean") for i in range(8)]
    spec = build_instant_clean_timeline(
        video_info=v_info, audio_info=None, keep_segments=keeps,
        aspect_mode="original", game_volume=1.0,
    )
    out_mp4 = render_instant_clean_mp4(spec, tmp_path / "concat_8seg.mp4", resolution="720p")

    # Measure video flash rising edges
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

    # Measure audio bursts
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

    assert len(v_flashes) == 8 and len(a_bursts) == 8
    for idx in (0, 3, 7):
        drift_ms = abs(v_flashes[idx] - a_bursts[idx]) * 1000.0
        assert drift_ms <= 20.0, f"Segment #{idx} A/V drift {drift_ms:.2f}ms > 20ms"
