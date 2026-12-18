"""Safe FFmpeg H.264 encoder probing (3-frame dummy test), caching, and Windows low-priority flags."""

from __future__ import annotations

import functools
import os
import subprocess
import tempfile
from pathlib import Path

from bootstrap.ffmpeg_utils import find_ffmpeg


def windows_encoder_creationflags() -> int:
    """Return CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS on Windows so UI stays responsive."""
    if os.name == "nt":
        create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        below_normal = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0x00004000)
        return create_no_window | below_normal
    return 0


def get_production_h264_args(*, include_movflags: bool = True) -> list[str]:
    """Production-grade software H.264 args (libx264 superfast CRF 21, main@4.1, 6 threads)."""
    args = [
        "-c:v",
        "libx264",
        "-preset",
        "superfast",
        "-crf",
        "21",
        "-pix_fmt",
        "yuv420p",
        "-profile:v",
        "main",
        "-level",
        "4.1",
        "-threads",
        "6",
    ]
    if include_movflags:
        args.extend(["-movflags", "+faststart"])
    return args


def get_qsv_draft_h264_args() -> list[str]:
    """Intel QuickSync H.264 args for fast draft rendering."""
    return [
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
    ]


def get_mf_draft_h264_args() -> list[str]:
    """Windows Media Foundation H.264 args for fast draft rendering."""
    return [
        "-c:v",
        "h264_mf",
        "-hw_encoding",
        "1",
        "-rate_control",
        "u_vbr",
        "-b:v",
        "8M",
        "-pix_fmt",
        "yuv420p",
    ]


def _probe_single_encoder(
    ffmpeg_bin: str,
    enc_args: list[str],
    *,
    reject_mfx_err: bool = False,
) -> bool:
    """Test-encode 3 black frames (640x360) and reject Haswell MFX session -9 errors cleanly."""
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
                "color=c=black:s=640x360:d=0.1",
                "-frames:v",
                "3",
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
                creationflags=windows_encoder_creationflags(),
                timeout=12,
            )
            if reject_mfx_err:
                stderr_txt = res.stderr.decode("utf-8", errors="replace").lower()
                if "mfx session: -9" in stderr_txt or "error creating a mfx session" in stderr_txt:
                    return False
            return res.returncode == 0 and probe_mp4.is_file() and probe_mp4.stat().st_size > 0
    except Exception:
        return False


@functools.lru_cache(maxsize=1)
def probe_available_encoders() -> dict[str, bool]:
    """Probe working hardware encoders once and cache the result."""
    is_cloud = os.environ.get("BEATCUT_MODE", "").strip().lower() == "cloud"
    disable_hw = os.environ.get("BEATCUT_DISABLE_HWENC", "").strip().lower() in ("1", "true", "yes")
    if os.name != "nt" or is_cloud or disable_hw:
        return {"h264_qsv": False, "h264_mf": False, "libx264": True}

    try:
        ffmpeg_bin = find_ffmpeg()
    except FileNotFoundError:
        return {"h264_qsv": False, "h264_mf": False, "libx264": True}

    qsv_ok = _probe_single_encoder(ffmpeg_bin, get_qsv_draft_h264_args(), reject_mfx_err=True)
    mf_ok = _probe_single_encoder(ffmpeg_bin, get_mf_draft_h264_args(), reject_mfx_err=False)
    return {"h264_qsv": qsv_ok, "h264_mf": mf_ok, "libx264": True}


def reset_encoder_cache() -> None:
    """Clear the cached hardware encoder probe result."""
    probe_available_encoders.cache_clear()


def select_video_encoder(
    mode: str = "production",
    *,
    include_movflags: bool = False,
) -> tuple[str, list[str]]:
    """Select safest H.264 encoder for 'draft' (QSV -> MF -> libx264) or 'production' (always libx264)."""
    if mode == "draft":
        avail = probe_available_encoders()
        if avail.get("h264_qsv"):
            args = get_qsv_draft_h264_args()
            if include_movflags:
                args.extend(["-movflags", "+faststart"])
            return "h264_qsv", args
        if avail.get("h264_mf"):
            args = get_mf_draft_h264_args()
            if include_movflags:
                args.extend(["-movflags", "+faststart"])
            return "h264_mf", args

    return "libx264", get_production_h264_args(include_movflags=include_movflags)
