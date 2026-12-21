"""FFmpeg / FFprobe discovery, probing, and zombie-free subprocess management."""

from __future__ import annotations

import collections
import json
import os
import shutil
import subprocess
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterator

PROJECT_ROOT = Path(__file__).resolve().parent.parent
LOCAL_BIN_DIR = PROJECT_ROOT / "bin"


def _windows_creationflags() -> int:
    if os.name == "nt":
        create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        below_normal = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0x00004000)
        return create_no_window | below_normal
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


class FFmpegCancelledError(RuntimeError):
    """Raised when a monitored FFmpeg job is cancelled by the user."""


ACTIVE_FFMPEG_JOBS: dict[str, subprocess.Popen[bytes]] = {}
ACTIVE_FFMPEG_LOCK = threading.Lock()


def kill_process_tree(proc: subprocess.Popen[bytes] | None) -> None:
    """Force-terminate an FFmpeg process and any child processes (Windows taskkill /F /T)."""
    if proc is None:
        return
    pid = getattr(proc, "pid", None)
    if proc.poll() is None:
        try:
            if os.name == "nt" and pid:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    shell=False,
                    timeout=5.0,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                )
        except Exception:
            pass
        try:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=2.0)
        except Exception:
            pass
    for stream in (proc.stdout, proc.stderr, proc.stdin):
        try:
            if stream:
                stream.close()
        except Exception:
            pass
    ProcessRegistry.unregister(proc)


def cancel_ffmpeg_job(job_id: str) -> bool:
    """Kill the active FFmpeg subprocess associated with `job_id` immediately."""
    with ACTIVE_FFMPEG_LOCK:
        proc = ACTIVE_FFMPEG_JOBS.pop(job_id, None)
    if proc is None:
        return False
    kill_process_tree(proc)
    return True


def run_ffmpeg_monitored(
    args: list[str],
    *,
    duration_sec: float | None = None,
    progress_cb: Callable[[float, str], None] | None = None,
    telemetry_cb: Callable[[dict[str, Any]], None] | None = None,
    timeout: float | None = 300.0,
    watchdog_sec: float = 15.0,
    cwd: str | Path | None = None,
    job_id: str | None = None,
    cancel_event: threading.Event | None = None,
    output_path: str | Path | None = None,
) -> str:
    """Run FFmpeg with parallel non-blocking stdout/stderr readers, stall watchdog, and instant cancel."""
    cmd = [
        find_ffmpeg(),
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "warning",
        "-progress",
        "pipe:1",
        "-nostats",
        *args,
    ]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(cwd) if cwd is not None else None,
        shell=False,
        creationflags=_windows_creationflags(),
    )
    ProcessRegistry.register(proc)
    if job_id:
        with ACTIVE_FFMPEG_LOCK:
            ACTIVE_FFMPEG_JOBS[job_id] = proc

    stderr_ring: collections.deque[str] = collections.deque(maxlen=30)
    stderr_lock = threading.Lock()
    state_lock = threading.Lock()
    last_progress_mono = time.monotonic()
    last_out_time_us = -1
    cur_speed_str = ""
    cur_speed_val = 0.0
    cur_out_us = 0
    started_mono = time.monotonic()

    def _emit_telemetry(pct: float, stage_text: str, *, speed: str = "", eta_sec: int | None = None, cur_sec: float = 0.0) -> None:
        if telemetry_cb is not None:
            telemetry_cb(
                {
                    "percent": pct,
                    "speed": speed,
                    "eta_sec": eta_sec,
                    "current_sec": round(cur_sec, 3),
                    "total_sec": round(float(duration_sec or 0.0), 3),
                    "stage_text": stage_text,
                }
            )
        if progress_cb is not None:
            progress_cb(pct, stage_text)

    def _read_stderr() -> None:
        if proc.stderr is None:
            return
        try:
            for raw in iter(proc.stderr.readline, b""):
                line = raw.decode("utf-8", errors="replace").rstrip()
                if line:
                    with stderr_lock:
                        stderr_ring.append(line)
        except Exception:
            pass

    def _read_progress() -> None:
        nonlocal last_progress_mono, last_out_time_us, cur_speed_str, cur_speed_val, cur_out_us
        if proc.stdout is None:
            return
        try:
            for raw in iter(proc.stdout.readline, b""):
                line = raw.decode("utf-8", errors="replace").strip()
                if not line or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                if key == "speed":
                    raw_sp = val.strip()
                    with state_lock:
                        cur_speed_str = raw_sp if raw_sp != "N/A" else ""
                        if raw_sp.endswith("x"):
                            try:
                                cur_speed_val = max(0.0, float(raw_sp[:-1].strip()))
                            except ValueError:
                                cur_speed_val = 0.0
                elif key == "out_time_us" or key == "out_time_ms":
                    try:
                        parsed = int(val.strip())
                    except ValueError:
                        continue
                    us = parsed if key == "out_time_us" else parsed
                    with state_lock:
                        cur_out_us = max(cur_out_us, us)
                        if us > last_out_time_us:
                            last_out_time_us = us
                            last_progress_mono = time.monotonic()
                        sp_str = cur_speed_str
                        sp_val = cur_speed_val
                    if duration_sec and duration_sec > 0.0:
                        cur_sec = max(0.0, us / 1_000_000.0)
                        pct = min(99, max(0, int(round((cur_sec / duration_sec) * 100.0))))
                        eta: int | None = None
                        if sp_val > 0.05 and cur_sec < duration_sec:
                            eta = max(0, int(round((duration_sec - cur_sec) / sp_val)))
                        if eta is not None and sp_str:
                            msg = f"Đang ghép video... {pct}% · Tốc độ {sp_str} · Còn ~{eta} giây"
                        else:
                            msg = f"Đang ghép video... {pct}%"
                        _emit_telemetry(float(pct), msg, speed=sp_str, eta_sec=eta, cur_sec=cur_sec)
                elif key == "progress" and val == "end":
                    with state_lock:
                        last_progress_mono = time.monotonic()
                        sp_str = cur_speed_str
                        cur_sec = max(0.0, cur_out_us / 1_000_000.0)
                    _emit_telemetry(99.0, "Đang hoàn tất đóng gói video...", speed=sp_str, eta_sec=0, cur_sec=cur_sec)
        except Exception:
            pass

    stderr_thread = threading.Thread(target=_read_stderr, daemon=True)
    stdout_thread = threading.Thread(target=_read_progress, daemon=True)
    stderr_thread.start()
    stdout_thread.start()

    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                kill_process_tree(proc)
                stderr_thread.join(timeout=1.5)
                stdout_thread.join(timeout=1.5)
                raise FFmpegCancelledError("Đã hủy quá trình xử lý.")
            if proc.poll() is not None:
                break
            now = time.monotonic()
            with state_lock:
                idle_sec = now - last_progress_mono
            if watchdog_sec > 0.0 and idle_sec > watchdog_sec:
                kill_process_tree(proc)
                stderr_thread.join(timeout=1.5)
                stdout_thread.join(timeout=1.5)
                with stderr_lock:
                    tail5 = "\n".join(list(stderr_ring)[-5:])
                raise TimeoutError(
                    f"Quá trình xử lý đứng yên quá {int(watchdog_sec)} giây không có khung hình mới."
                    + (f"\n{tail5}" if tail5 else "")
                )
            if timeout is not None and (now - started_mono) > timeout:
                kill_process_tree(proc)
                stderr_thread.join(timeout=1.5)
                stdout_thread.join(timeout=1.5)
                with stderr_lock:
                    tail5 = "\n".join(list(stderr_ring)[-5:])
                raise TimeoutError(
                    f"Quá trình xử lý vượt quá giới hạn {int(timeout)} giây."
                    + (f"\n{tail5}" if tail5 else "")
                )
            time.sleep(0.15)

        rc = proc.wait(timeout=3.0)
        stderr_thread.join(timeout=2.0)
        stdout_thread.join(timeout=2.0)
        with stderr_lock:
            stderr_lines = list(stderr_ring)
        stderr_text = "\n".join(stderr_lines)

        if cancel_event is not None and cancel_event.is_set():
            raise FFmpegCancelledError("Đã hủy quá trình xử lý.")
        if rc != 0:
            tail = "\n".join(stderr_lines[-15:])
            raise RuntimeError(f"FFmpeg trả về mã lỗi {rc}:\n{tail}" if tail else f"FFmpeg trả về mã lỗi {rc}.")
        if output_path is not None:
            out_p = Path(output_path)
            if not out_p.is_file() or out_p.stat().st_size <= 0:
                tail = "\n".join(stderr_lines[-10:])
                raise RuntimeError(f"File video đầu ra trống hoặc chưa được tạo.{(' ' + tail) if tail else ''}")
        _emit_telemetry(
            100.0,
            "Hoàn tất xử lý video!",
            speed=cur_speed_str,
            eta_sec=0,
            cur_sec=float(duration_sec or 0.0),
        )
        return stderr_text
    finally:
        if job_id:
            with ACTIVE_FFMPEG_LOCK:
                ACTIVE_FFMPEG_JOBS.pop(job_id, None)
        kill_process_tree(proc)


def get_safe_ffmpeg_threads() -> int:
    """Cap FFmpeg thread count so PC stays responsive (up to 6 threads on multi-core desktops)."""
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
    return max(2, min(6, cpu))


def get_software_h264_args() -> list[str]:
    """Mobile/Cloud-compatible fast x264 encoding flags."""
    from assembler.encoder import get_production_h264_args

    return get_production_h264_args(include_movflags=False)


def detect_best_video_encoder() -> tuple[str, list[str]]:
    """Use hardware H.264 encoder on Windows PC if working, else libx264 superfast."""
    from assembler.encoder import select_video_encoder

    return select_video_encoder("draft", include_movflags=False)


def _clear_detect_encoder_cache() -> None:
    from assembler.encoder import reset_encoder_cache

    reset_encoder_cache()


detect_best_video_encoder.cache_clear = _clear_detect_encoder_cache  # type: ignore[attr-defined]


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
