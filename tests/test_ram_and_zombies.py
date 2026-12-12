"""RAM (< 500MB RSS) and Zero-Zombie FFmpeg Process Audit."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

from bootstrap.safe_fs import PROJECT_ROOT
from tests.conftest import make_synthetic_flash_mp4, make_synthetic_wav


def test_ram_under_500mb_and_no_zombie_ffmpeg(tmp_path: Path) -> None:
    """Measure peak combined RSS (Python + FFmpeg children) in a clean runtime process."""
    flashes = [2.5, 6.5, 10.5, 14.5, 18.0]
    video_path = make_synthetic_flash_mp4(
        tmp_path / "1080p60_long.mp4",
        duration_sec=20.0,
        flash_times=flashes,
        width=1920,
        height=1080,
        fps=60,
    )
    audio_path = make_synthetic_wav(tmp_path / "long_beat.wav", duration_sec=20.0, beat_times=flashes)
    out_mp4 = tmp_path / "ram_out.mp4"

    script = f"""
import json, os, threading, time
import psutil
from pathlib import Path
from assembler.aligner import build_timeline
from assembler.preview_renderer import render_preview_mp4
from beat_engine.analyzer import analyze_beats
from bootstrap.ffmpeg_utils import ProcessRegistry, probe_media
from core.models import MediaInfo
from detector.fusion import detect_highlights

proc = psutil.Process(os.getpid())
peak_total_mb = 0.0
stop_flag = threading.Event()

def sampler():
    global peak_total_mb
    while not stop_flag.is_set():
        try:
            total = proc.memory_info().rss
            for ch in proc.children(recursive=True):
                try:
                    total += ch.memory_info().rss
                except psutil.NoSuchProcess:
                    pass
            mb = total / 1048576.0
            if mb > peak_total_mb:
                peak_total_mb = mb
        except Exception:
            pass
        time.sleep(0.05)

t = threading.Thread(target=sampler, daemon=True)
t.start()
try:
    br = analyze_beats(Path({repr(str(audio_path))}))
    vi, hls = detect_highlights(Path({repr(str(video_path))}), cooldown_sec=1.5)
    ap = probe_media(Path({repr(str(audio_path))}))
    ai = MediaInfo(path=ap.path, duration_sec=br.duration_sec, width=0, height=0, fps=0.0, has_audio=True, sample_rate=44100)
    spec = build_timeline(video_info=vi, audio_info=ai, beat_analysis=br, highlights=hls, style_preset="hard_bass_shake")
    render_preview_mp4(spec, Path({repr(str(out_mp4))}), resolution="720p")
finally:
    stop_flag.set()
    t.join(timeout=2.0)

zombies = [
    ch.name() for ch in proc.children(recursive=True)
    if "ffmpeg" in ch.name().lower() or "ffprobe" in ch.name().lower()
]
print(json.dumps({{"peak_total_mb": round(peak_total_mb, 2), "active_reg": ProcessRegistry.active_count(), "zombies": zombies}}))
"""
    res = subprocess.run(
        [sys.executable, "-c", script],
        cwd=str(PROJECT_ROOT),
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert res.returncode == 0, f"Worker failed:\n{res.stderr}"
    import json

    metrics = json.loads(res.stdout.strip().splitlines()[-1])
    assert out_mp4.is_file() and out_mp4.stat().st_size > 10_000
    assert metrics["peak_total_mb"] < 500.0, f"Peak combined RSS {metrics['peak_total_mb']} MB >= 500 MB"
    assert metrics["active_reg"] == 0
    assert metrics["zombies"] == []
