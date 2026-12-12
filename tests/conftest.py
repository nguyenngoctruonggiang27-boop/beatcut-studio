"""Shared synthetic media generators for BeatCut Studio real end-to-end tests."""

from __future__ import annotations

import math
import wave
from pathlib import Path

import numpy as np

from bootstrap.ffmpeg_utils import run_ffmpeg


def make_synthetic_wav(
    out_path: Path,
    *,
    duration_sec: float = 10.0,
    beat_times: list[float] | None = None,
    sr: int = 44100,
) -> Path:
    """Generate a synthetic Drill-like WAV with sharp 65Hz sub-bass + click transients at exact beat_times."""
    beats = beat_times or [2.0, 5.0, 8.0]
    n_samples = int(round(duration_sec * sr))
    t = np.arange(n_samples, dtype=np.float32) / float(sr)
    # Subtle low-level bed so track isn't dead silent
    audio = 0.015 * np.sin(2.0 * math.pi * 110.0 * t)

    for tb in beats:
        idx0 = int(round(tb * sr))
        burst_len = int(0.18 * sr)
        idx1 = min(n_samples, idx0 + burst_len)
        if idx1 <= idx0:
            continue
        local_t = np.arange(idx1 - idx0, dtype=np.float32) / float(sr)
        # Sharp attack + 65Hz sub-bass kick + 220Hz punch
        env = np.exp(-local_t * 18.0)
        kick = 0.90 * np.sin(2.0 * math.pi * 65.0 * local_t) + 0.35 * np.sin(2.0 * math.pi * 220.0 * local_t)
        audio[idx0:idx1] += env * kick

    audio = np.clip(audio, -0.98, 0.98)
    pcm = (audio * 32767.0).astype(np.int16)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(out_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())
    return out_path


def make_synthetic_flash_mp4(
    out_path: Path,
    *,
    duration_sec: float = 10.0,
    flash_times: list[float] | None = None,
    width: int = 640,
    height: int = 360,
    fps: int = 60,
    with_audio: bool = True,
) -> Path:
    """Generate a synthetic 60fps MP4 with bright white flash + red HUD badge at exact flash_times."""
    flashes = flash_times or [2.0, 5.0, 8.0]
    out_path.parent.mkdir(parents=True, exist_ok=True)

    # Build FFmpeg enable expression for exact 3-frame flash bursts starting at each flash_time
    conds = [f"between(t,{tb:.4f},{tb + 0.05:.4f})" for tb in flashes]
    expr = "+".join(conds)

    # Dark blue-gray studio background; white/red burst box on flash frames
    vf = (
        f"drawbox=x=0:y=0:w=iw:h=ih:color=white@0.95:t=fill:enable='{expr}',"
        f"drawbox=x=iw*0.42:y=ih*0.68:w=iw*0.16:h=ih*0.14:color=red@1.0:t=fill:enable='{expr}'"
    )

    wav_tmp = out_path.with_suffix(".tmp_src.wav")
    if with_audio:
        make_synthetic_wav(wav_tmp, duration_sec=duration_sec, beat_times=flashes)
        args = [
            "-y",
            "-f", "lavfi", "-i", f"color=c=#141824:s={width}x{height}:r={fps}:d={duration_sec:.3f}",
            "-i", str(wav_tmp),
            "-vf", vf,
            "-r", str(fps), "-fps_mode", "cfr",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-shortest",
            str(out_path),
        ]
    else:
        args = [
            "-y",
            "-f", "lavfi", "-i", f"color=c=#141824:s={width}x{height}:r={fps}:d={duration_sec:.3f}",
            "-vf", vf,
            "-r", str(fps), "-fps_mode", "cfr",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-pix_fmt", "yuv420p",
            str(out_path),
        ]
    try:
        run_ffmpeg(args, timeout=90)
    finally:
        if wav_tmp.exists():
            wav_tmp.unlink()
    return out_path
