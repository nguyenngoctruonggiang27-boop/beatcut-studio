"""FFmpeg / FFprobe discovery, probing, and zombie-free subprocess management."""

from __future__ import annotations

import functools
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterator

PROJECT_ROOT = Path(__file__).resolve().parent.parent
LOCAL_BIN_DIR = PROJECT_ROOT / "bin"


def _windows_creationflags() -> int:
    if os.name == "nt":
        return getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return 0


def find_ffmpeg() -> str:
    local = LOCAL_BIN_DIR / ("ffmpeg.exe" if os.name == "nt" else "ffmpeg")
    if local.is_file():
        return str(local)
    found = shutil.which("ffmpeg")
    if found:
        return found
    raise FileNotFoundError(
        "Không tìm thấy ffmpeg.exe trong ./bin/ hoặc PATH. Hãy chạy bootstrap.ensure_ffmpeg."
    )


def find_ffprobe() -> str:
    local = LOCAL_BIN_DIR / ("ffprobe.exe" if os.name == "nt" else "ffprobe")
    if local.is_file():
        return str(local)
    found = shutil.which("ffprobe")
    if found:
        return found
    raise FileNotFoundError(
        "Không tìm thấy ffprobe.exe trong ./bin/ hoặc PATH. Hãy chạy bootstrap.ensure_ffmpeg."
    )


class ProcessRegistry:
    """Thread-safe registry tracking active FFmpeg subprocesses to prevent zombies."""

    _lock = threading.Lock()
    _procs: dict[int, subprocess.Popen[bytes]] = {}

    @classmethod
    def register(cls, proc: subprocess.Popen[bytes]) -> None:
        with cls._lock:
            cls._procs[proc.pid] = proc

    @classmethod
    def unregister(cls, proc: subprocess.Popen[bytes]) -> None:
        with cls._lock:
            cls._procs.pop(proc.pid, None)

    @classmethod
    def active_count(cls) -> int:
        with cls._lock:
            dead = [pid for pid, p in cls._procs.items() if p.poll() is not None]
            for pid in dead:
                cls._procs.pop(pid, None)
            return len(cls._procs)

    @classmethod
    def terminate_all(cls, timeout: float = 2.0) -> int:
        with cls._lock:
            procs = list(cls._procs.values())
        killed = 0
        for p in procs:
            if p.poll() is None:
                try:
                    p.terminate()
                    p.wait(timeout=timeout)
                except Exception:
                    try:
                        p.kill()
                        p.wait(timeout=1.0)
                    except Exception:
                        pass
                killed += 1
            cls.unregister(p)
        return killed


def terminate_process(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None:
        return
    try:
        if proc.stdout:
            proc.stdout.close()
    except Exception:
        pass
    try:
        if proc.stderr:
            proc.stderr.close()
    except Exception:
        pass
    try:
        if proc.stdin:
            proc.stdin.close()
    except Exception:
        pass
    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=2.0)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=1.0)
            except Exception:
                pass
    ProcessRegistry.unregister(proc)


@contextmanager
def open_ffmpeg_pipe(
    args: list[str],
    *,
    capture_stderr: bool = False,
) -> Iterator[subprocess.Popen[bytes]]:
    """Launch an FFmpeg subprocess with stdout pipe and guarantee cleanup on exit."""
    cmd = [find_ffmpeg(), "-hide_banner", "-nostdin", *args]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE if capture_stderr else subprocess.DEVNULL,
        shell=False,
        creationflags=_windows_creationflags(),
    )
    ProcessRegistry.register(proc)
    try:
        yield proc
    finally:
        terminate_process(proc)


def run_ffmpeg(
    args: list[str],
    *,
    duration_sec: float | None = None,
    progress_cb: Callable[[float, str], None] | None = None,
    timeout: float | None = None,
) -> str:
    """Execute FFmpeg synchronously with optional `-progress pipe:1` telemetry."""
    cmd = [find_ffmpeg(), "-hide_banner", "-nostdin"]
    if progress_cb is not None:
        cmd.extend(["-progress", "pipe:1", "-nostats"])
    cmd.extend(args)

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE if progress_cb is not None else subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        shell=False,
        creationflags=_windows_creationflags(),
    )
    ProcessRegistry.register(proc)
    stderr_chunks: list[bytes] = []

    def _read_stderr() -> None:
        if proc.stderr is None:
            return
        try:
            while True:
                chunk = proc.stderr.read(4096)
                if not chunk:
                    break
                stderr_chunks.append(chunk)
        except Exception:
            pass

    stderr_thread = threading.Thread(target=_read_stderr, daemon=True)
    stderr_thread.start()

    start_time = time.monotonic()
    try:
        if progress_cb is not None and proc.stdout is not None:
            while True:
                if timeout is not None and (time.monotonic() - start_time) > timeout:
                    raise TimeoutError(f"FFmpeg vượt quá thời gian {timeout}s")
                raw_line = proc.stdout.readline()
                if not raw_line:
                    break
                line = raw_line.decode("utf-8", errors="replace").strip()
                if line.startswith("out_time_us=") and duration_sec and duration_sec > 0:
                    try:
                        us = int(line.split("=", 1)[1])
                        pct = max(0.0, min(98.0, (us / 1_000_000.0) / duration_sec * 100.0))
                        msg = (
                            "Đang xả buffer & ghi moov atom..."
                            if pct >= 98.0
                            else f"Đang render FFmpeg ({pct:.1f}%)"
                        )
                        progress_cb(pct, msg)
                    except ValueError:
                        pass
                elif line == "progress=end":
                    progress_cb(99.0, "Đang hoàn tất đóng gói MP4...")
        rc = proc.wait(timeout=timeout)
        stderr_thread.join(timeout=2.0)
        stderr_text = b"".join(stderr_chunks).decode("utf-8", errors="replace")
        if rc != 0:
            tail = "\n".join(stderr_text.splitlines()[-15:])
            raise RuntimeError(f"FFmpeg trả về mã lỗi {rc}:\n{tail}")
        if progress_cb is not None:
            progress_cb(100.0, "Hoàn tất xử lý FFmpeg (100%)")
        return stderr_text
    finally:
        terminate_process(proc)


@dataclass
class ProbeResult:
    path: str
    duration_sec: float
    width: int
    height: int
    fps: float
    avg_fps: float
    is_vfr: bool
    has_video: bool
    has_audio: bool
    sample_rate: int
    codec_video: str
    codec_audio: str
    raw_r_fps: float = 0.0
    video_start_time: float = 0.0
    audio_start_time: float = 0.0
    pix_fmt: str = ""


def resolve_safe_fps(v_stream: dict | None, duration_sec: float) -> tuple[float, float, float, bool]:
    """Resolve real FPS safely without trusting bogus VFR container timebases like 90000/1."""
    if not v_stream:
        return 0.0, 0.0, 0.0, False

    raw_r_fps = _parse_rate(v_stream.get("r_frame_rate"))
    avg_fps = _parse_rate(v_stream.get("avg_frame_rate"))

    nb_frames = 0
    try:
        nb_frames = int(v_stream.get("nb_frames") or 0)
    except (ValueError, TypeError):
        nb_frames = 0

    if 0.0 < avg_fps <= 240.0:
        fps = avg_fps
    elif nb_frames > 0 and duration_sec > 0.0:
        calc_fps = nb_frames / duration_sec
        fps = calc_fps if 0.0 < calc_fps <= 240.0 else (raw_r_fps if 0.0 < raw_r_fps <= 240.0 else 60.0)
    elif 0.0 < raw_r_fps <= 240.0:
        fps = raw_r_fps
    else:
        fps = 60.0

    is_vfr = bool(
        raw_r_fps > 240.0
        or (raw_r_fps > 0.0 and avg_fps > 0.0 and abs(raw_r_fps - avg_fps) > 0.5)
    )
    return round(fps, 3), round(avg_fps or fps, 3), round(raw_r_fps, 3), is_vfr


def get_safe_ffmpeg_threads() -> int:
    """Cap FFmpeg thread count so PC stays responsive and 2-vCPU Docker runs smoothly."""
    env_val = os.environ.get("BEATCUT_FFMPEG_THREADS", "").strip()
    if env_val:
        try:
            n = int(env_val)
            if n >= 1:
                return n
        except ValueError:
            pass
    cpu = os.cpu_count() or 2
    if cpu <= 2:
        return max(1, cpu)
    return max(2, min(4, cpu // 2))


def get_software_h264_args() -> list[str]:
    """Mobile/Cloud-compatible fast x264 baseline encoding flags."""
    return [
        "-c:v",
        "libx264",
        "-profile:v",
        "main",
        "-level",
        "4.1",
        "-preset",
        "superfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
    ]


@functools.lru_cache(maxsize=1)
def detect_best_video_encoder() -> tuple[str, list[str]]:
    """Use hardware H.264 encoder on Windows PC if working, else libx264 superfast."""
    is_cloud = os.environ.get("BEATCUT_MODE", "").strip().lower() == "cloud"
    disable_hw = os.environ.get("BEATCUT_DISABLE_HWENC", "").strip() in ("1", "true", "yes")
    if os.name != "nt" or is_cloud or disable_hw:
        return "libx264", get_software_h264_args()

    ffmpeg_bin = find_ffmpeg()
    candidates: list[tuple[str, list[str]]] = [
        (
            "h264_qsv",
            [
                "-c:v",
                "h264_qsv",
                "-profile:v",
                "main",
                "-global_quality",
                "23",
                "-preset",
                "veryfast",
                "-look_ahead",
                "0",
                "-pix_fmt",
                "nv12",
            ],
        ),
        (
            "h264_mf",
            [
                "-c:v",
                "h264_mf",
                "-rate_control",
                "quality",
                "-quality",
                "75",
                "-pix_fmt",
                "yuv420p",
            ],
        ),
    ]
    for name, enc_args in candidates:
        try:
            with tempfile.TemporaryDirectory() as td:
                probe_mp4 = Path(td) / "hw_probe.mp4"
                cmd = [
                    ffmpeg_bin,
                    "-hide_banner",
                    "-nostdin",
                    "-y",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=c=black:s=320x240:r=30:d=0.2",
                    *enc_args,
                    "-movflags",
                    "+faststart",
                    str(probe_mp4),
                ]
                res = subprocess.run(
                    cmd,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    shell=False,
                    creationflags=_windows_creationflags(),
                    timeout=10,
                )
                if res.returncode == 0 and probe_mp4.is_file() and probe_mp4.stat().st_size > 0:
                    return name, list(enc_args)
        except Exception:
            continue

    return "libx264", get_software_h264_args()


def _parse_rate(rate_str: str | None) -> float:
    if not rate_str or rate_str in ("0/0", "N/A"):
        return 0.0
    if "/" in rate_str:
        num, den = rate_str.split("/", 1)
        try:
            d = float(den)
            return float(num) / d if d != 0 else 0.0
        except ValueError:
            return 0.0
    try:
        return float(rate_str)
    except ValueError:
        return 0.0


def probe_media(path: str | Path) -> ProbeResult:
    """Inspect video/audio streams using ffprobe."""
    p = str(Path(path))
    if not os.path.exists(p):
        raise FileNotFoundError(f"Không tìm thấy file media: {p}")
    cmd = [
        find_ffprobe(),
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        p,
    ]
    res = subprocess.run(
        cmd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        shell=False,
        creationflags=_windows_creationflags(),
        timeout=20,
    )
    if res.returncode != 0:
        err = res.stderr.decode("utf-8", errors="replace")
        raise RuntimeError(f"ffprobe lỗi với {p}: {err}")
    data = json.loads(res.stdout.decode("utf-8", errors="replace"))
    fmt = data.get("format", {})
    streams = data.get("streams", [])
    v_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
    a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)

    duration = float(fmt.get("duration") or 0.0)
    if duration <= 0 and v_stream:
        duration = float(v_stream.get("duration") or 0.0)
    if duration <= 0 and a_stream:
        duration = float(a_stream.get("duration") or 0.0)

    fps, avg_fps, raw_r_fps, is_vfr = resolve_safe_fps(v_stream, duration)
    v_start = float(v_stream.get("start_time") or 0.0) if v_stream else 0.0
    a_start = float(a_stream.get("start_time") or 0.0) if a_stream else 0.0

    return ProbeResult(
        path=p,
        duration_sec=duration,
        width=int(v_stream.get("width") or 0) if v_stream else 0,
        height=int(v_stream.get("height") or 0) if v_stream else 0,
        fps=fps,
        avg_fps=avg_fps,
        is_vfr=is_vfr,
        has_video=v_stream is not None,
        has_audio=a_stream is not None,
        sample_rate=int(a_stream.get("sample_rate") or 0) if a_stream else 0,
        codec_video=str(v_stream.get("codec_name") or "") if v_stream else "",
        codec_audio=str(a_stream.get("codec_name") or "") if a_stream else "",
        raw_r_fps=raw_r_fps,
        video_start_time=v_start,
        audio_start_time=a_start,
        pix_fmt=str(v_stream.get("pix_fmt") or "") if v_stream else "",
    )
