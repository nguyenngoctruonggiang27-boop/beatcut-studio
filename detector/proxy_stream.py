"""Low-RAM FFmpeg pipe streaming for proxy frames, banner ROI scanning, 60fps refinement windows, and 0s ingest remux."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Iterator

import numpy as np

from bootstrap.ffmpeg_utils import ProbeResult, open_ffmpeg_pipe, probe_media, run_ffmpeg

DIRECT_PLAY_CONTAINERS = {".mp4", ".m4v", ".mov"}
DIRECT_PLAY_MP4_ACODECS = {"aac", "mp3"}
REMUX_CONTAINERS = {".mkv", ".ts", ".flv", ".m2ts"}
WEBM_DIRECT_VCODECS = {"vp8", "vp9"}
WEBM_DIRECT_ACODECS = {"opus", "vorbis"}
H264_VCODECS = {"h264", "avc1"}


def classify_browser_ingest(probe: ProbeResult) -> str:
    """Classify video ingest strategy: 'direct' (0s), 'remux_copy' (<1s), 'remux_audio_aac' (<1s), or 'transcode'."""
    ext = Path(probe.path).suffix.lower()
    vcodec = (probe.codec_video or "").lower()
    acodec = (probe.codec_audio or "").lower()
    pfmt = (probe.pix_fmt or "").lower()

    if pfmt and pfmt not in ("yuv420p", "yuvj420p"):
        return "transcode"

    if ext in DIRECT_PLAY_CONTAINERS:
        if vcodec in H264_VCODECS:
            if not probe.has_audio or acodec in DIRECT_PLAY_MP4_ACODECS:
                return "direct"
            return "remux_audio_aac"
        return "transcode"

    if ext == ".webm":
        if vcodec in WEBM_DIRECT_VCODECS and (not probe.has_audio or acodec in WEBM_DIRECT_ACODECS):
            return "direct"
        return "transcode"

    if ext in REMUX_CONTAINERS and vcodec in H264_VCODECS:
        if not probe.has_audio or acodec in DIRECT_PLAY_MP4_ACODECS:
            return "remux_copy"
        return "remux_audio_aac"

    return "transcode"


def remux_h264_to_mp4(
    src_path: str | Path,
    out_path: str | Path,
    *,
    has_audio: bool = False,
    transcode_audio_aac: bool = False,
) -> Path:
    """Remux H.264 container (e.g. OBS MKV) to faststart MP4 with zero video re-encoding."""
    src = Path(src_path)
    dst = Path(out_path)
    dst.parent.mkdir(parents=True, exist_ok=True)
    args = [
        "-y",
        "-i",
        str(src),
        "-map",
        "0:v:0",
    ]
    if has_audio:
        args.extend(["-map", "0:a:0?"])
    if transcode_audio_aac and has_audio:
        args.extend(["-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"])
    elif has_audio:
        args.extend(["-c", "copy"])
    else:
        args.extend(["-c:v", "copy", "-an"])
    args.extend(["-movflags", "+faststart", str(dst)])
    run_ffmpeg(args, timeout=120)
    return dst


def compute_banner_roi_dims(
    width: int,
    height: int,
    *,
    crop_ratio: float = 0.60,
    target_w: int = 240,
) -> tuple[int, int, int, int]:
    """Return (crop_w, crop_h, out_w, out_h) for the top banner ROI band matching FFmpeg crop+scale."""
    src_w = max(2, int(width or 640))
    src_h = max(2, int(height or 360))
    crop_w = max(2, (src_w // 2) * 2)
    crop_h = max(2, (int(src_h * crop_ratio) // 2) * 2)
    out_w = max(2, min(target_w, crop_w))
    out_w = max(2, (out_w // 2) * 2)
    out_h = max(2, int(round((crop_h * out_w / float(crop_w)) / 2.0)) * 2)
    return crop_w, crop_h, out_w, out_h


def iter_banner_roi_frames(
    video_path: str | Path,
    *,
    fps: float = 3.0,
    crop_ratio: float = 0.60,
    target_w: int = 240,
    start_sec: float | None = None,
    duration_sec: float | None = None,
    probe: ProbeResult | None = None,
) -> Iterator[tuple[int, float, np.ndarray]]:
    """Stream cropped & downscaled banner ROI BGR24 frames via a single fast FFmpeg pipe."""
    info = probe if probe is not None else probe_media(video_path)
    crop_w, crop_h, out_w, out_h = compute_banner_roi_dims(
        info.width,
        info.height,
        crop_ratio=crop_ratio,
        target_w=target_w,
    )
    frame_size = out_w * out_h * 3
    safe_fps = max(0.5, float(fps))
    base_start = max(0.0, float(start_sec)) if start_sec is not None else 0.0

    args: list[str] = ["-threads", "0", "-skip_loop_filter", "all", "-skip_frame", "noref", "-flags2", "fast"]
    if start_sec is not None and base_start > 0.0:
        args.extend(["-ss", f"{base_start:.6f}"])
    if duration_sec is not None:
        args.extend(["-t", f"{max(0.05, float(duration_sec)):.6f}"])
    args.extend(
        [
            "-i",
            str(Path(video_path)),
            "-an",
            "-sn",
            "-vf",
            f"fps={safe_fps:.3f},crop={crop_w}:{crop_h}:0:0,scale={out_w}:{out_h}:flags=fast_bilinear",
            "-pix_fmt",
            "bgr24",
            "-f",
            "rawvideo",
            "-",
        ]
    )
    with open_ffmpeg_pipe(args) as proc:
        assert proc.stdout is not None
        idx = 0
        while True:
            raw = _read_exact(proc.stdout, frame_size)
            if len(raw) < frame_size:
                break
            frame = np.frombuffer(raw, dtype=np.uint8).reshape((out_h, out_w, 3))
            yield idx, base_start + idx / safe_fps, frame
            idx += 1


def _read_exact(stream, size: int) -> bytes:
    chunks: list[bytes] = []
    remaining = size
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def compute_scaled_dims(width: int, height: int, max_height: int = 480) -> tuple[int, int]:
    if width <= 0 or height <= 0:
        return 640, 360
    if height > max_height:
        out_h = max(2, max_height - (max_height % 2))
        out_w = int(round(width * (out_h / height)))
        out_w = max(2, out_w - (out_w % 2))
        return out_w, out_h
    return max(2, width - (width % 2)), max(2, height - (height % 2))


def iter_proxy_frames(
    video_path: str | Path,
    *,
    proxy_fps: int = 10,
    max_height: int = 480,
) -> Iterator[tuple[int, float, np.ndarray]]:
    """Stream downscaled BGR24 frames one-by-one from FFmpeg without buffering in RAM."""
    probe = probe_media(video_path)
    out_w, out_h = compute_scaled_dims(probe.width, probe.height, max_height=max_height)
    frame_size = out_w * out_h * 3
    args = [
        "-threads",
        "2",
        "-i",
        str(Path(video_path)),
        "-an",
        "-sn",
        "-vf",
        f"fps={proxy_fps},scale={out_w}:{out_h}:flags=fast_bilinear",
        "-pix_fmt",
        "bgr24",
        "-f",
        "rawvideo",
        "-",
    ]
    with open_ffmpeg_pipe(args) as proc:
        assert proc.stdout is not None
        idx = 0
        while True:
            raw = _read_exact(proc.stdout, frame_size)
            if len(raw) < frame_size:
                break
            frame = np.frombuffer(raw, dtype=np.uint8).reshape((out_h, out_w, 3))
            yield idx, idx / float(proxy_fps), frame
            idx += 1


def extract_window_frames_60fps(
    video_path: str | Path,
    *,
    start_sec: float,
    duration_sec: float,
    max_height: int = 480,
) -> list[tuple[float, np.ndarray]]:
    """Decode a short time window at CFR 60fps for frame-accurate impact refinement."""
    probe = probe_media(video_path)
    out_w, out_h = compute_scaled_dims(probe.width, probe.height, max_height=max_height)
    frame_size = out_w * out_h * 3
    safe_start = max(0.0, float(start_sec))
    safe_dur = max(0.05, float(duration_sec))
    # Seek slightly before when > 0.1s to avoid keyframe decode inaccuracies, or accurate -ss after -i for short clips
    args = [
        "-threads",
        "2",
        "-ss",
        f"{safe_start:.6f}",
        "-i",
        str(Path(video_path)),
        "-t",
        f"{safe_dur:.6f}",
        "-an",
        "-sn",
        "-vf",
        f"fps=60,scale={out_w}:{out_h}:flags=fast_bilinear",
        "-pix_fmt",
        "bgr24",
        "-f",
        "rawvideo",
        "-",
    ]
    frames: list[tuple[float, np.ndarray]] = []
    with open_ffmpeg_pipe(args) as proc:
        assert proc.stdout is not None
        idx = 0
        while True:
            raw = _read_exact(proc.stdout, frame_size)
            if len(raw) < frame_size:
                break
            frame = np.frombuffer(raw, dtype=np.uint8).reshape((out_h, out_w, 3)).copy()
            frames.append((safe_start + idx / 60.0, frame))
            idx += 1
    return frames


def extract_audio_transient_envelope(
    video_path: str | Path,
    *,
    target_hz: int = 10,
    start_sec: float = 0.0,
    duration_sec: float | None = None,
) -> np.ndarray:
    """Stream mono 16kHz f32le audio in small chunks and compute transient peak+RMS envelope."""
    probe = probe_media(video_path)
    total_dur = duration_sec if duration_sec is not None else probe.duration_sec
    expected_len = max(1, int(math.ceil(max(0.1, total_dur) * target_hz)))
    if not probe.has_audio:
        return np.zeros(expected_len, dtype=np.float32)

    sr = 16000
    samples_per_bin = max(1, sr // target_hz)
    bin_bytes = samples_per_bin * 4
    chunk_bins = 20  # 2s chunk at 10Hz (~128KB per read)

    args: list[str] = []
    if start_sec > 0.0:
        args.extend(["-ss", f"{start_sec:.6f}"])
    args.extend(["-i", str(Path(video_path))])
    if duration_sec is not None:
        args.extend(["-t", f"{duration_sec:.6f}"])
    args.extend(["-vn", "-sn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"])

    values: list[float] = []
    leftover = b""
    with open_ffmpeg_pipe(args) as proc:
        assert proc.stdout is not None
        while True:
            chunk = proc.stdout.read(bin_bytes * chunk_bins)
            if not chunk:
                break
            buf = leftover + chunk
            usable = (len(buf) // bin_bytes) * bin_bytes
            leftover = buf[usable:]
            if usable > 0:
                arr = np.frombuffer(buf[:usable], dtype=np.float32).reshape((-1, samples_per_bin))
                rms = np.sqrt(np.mean(arr * arr, axis=1))
                peak = np.max(np.abs(arr), axis=1)
                score = 0.45 * rms + 0.55 * peak
                values.extend(score.tolist())
    if len(leftover) >= 4:
        usable_samples = len(leftover) // 4
        arr = np.frombuffer(leftover[: usable_samples * 4], dtype=np.float32)
        rms = float(np.sqrt(np.mean(arr * arr)))
        peak = float(np.max(np.abs(arr)))
        values.append(0.45 * rms + 0.55 * peak)

    if not values:
        return np.zeros(expected_len, dtype=np.float32)
    return np.asarray(values, dtype=np.float32)
