"""Multi-track OBS Studio audio probing (volumedetect) and clean 48kHz stereo WAV extraction."""

from __future__ import annotations

import json
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from bootstrap.ffmpeg_utils import (
    _windows_creationflags,
    find_ffmpeg,
    find_ffprobe,
    run_ffmpeg,
)
from bootstrap.safe_fs import ensure_dir

_MEAN_VOL_RE = re.compile(r"mean_volume:\s*([-+]?\d+(?:\.\d+)?|-inf)\s*dB", re.IGNORECASE)
_MAX_VOL_RE = re.compile(r"max_volume:\s*([-+]?\d+(?:\.\d+)?|-inf)\s*dB", re.IGNORECASE)
_SILENT_FLOOR_DB = -91.0


@dataclass
class ObsAudioTrackInfo:
    relative_index: int
    stream_index: int
    codec_name: str
    channels: int
    sample_rate: int
    start_time: float
    title: str
    mean_volume_db: float
    max_volume_db: float
    is_silent: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "relative_index": self.relative_index,
            "index": self.relative_index,
            "stream_index": self.stream_index,
            "codec_name": self.codec_name,
            "channels": self.channels,
            "sample_rate": self.sample_rate,
            "start_time": self.start_time,
            "title": self.title,
            "mean_volume_db": self.mean_volume_db,
            "max_volume_db": self.max_volume_db,
            "is_silent": self.is_silent,
        }


@dataclass
class ObsAudioProbeReport:
    path: str
    tracks: list[ObsAudioTrackInfo]
    selected_track_index: int
    audible_track_indices: list[int]
    all_silent: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "tracks": [t.to_dict() for t in self.tracks],
            "selected_track_index": self.selected_track_index,
            "audible_track_indices": list(self.audible_track_indices),
            "all_silent": self.all_silent,
        }


def _parse_db_match(pattern: re.Pattern[str], text: str) -> float:
    m = pattern.search(text)
    if not m:
        return _SILENT_FLOOR_DB
    raw = m.group(1).strip().lower()
    if raw in ("-inf", "inf", "nan"):
        return _SILENT_FLOOR_DB
    try:
        return float(raw)
    except ValueError:
        return _SILENT_FLOOR_DB


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        return float(val) if val is not None else default
    except (ValueError, TypeError):
        return default


def _safe_int(val: Any, default: int = 0) -> int:
    try:
        return int(val) if val is not None else default
    except (ValueError, TypeError):
        return default


def _extract_track_title(stream: dict[str, Any], rel_idx: int) -> str:
    tags = stream.get("tags") or {}
    if isinstance(tags, dict):
        for key in ("title", "TITLE", "handler_name", "HANDLER_NAME"):
            val = tags.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return f"Track {rel_idx + 1}"


def probe_audio_tracks(
    input_path: str | Path,
    *,
    sample_sec: float = 20.0,
) -> ObsAudioProbeReport:
    """Inspect all audio streams via ffprobe and measure loudness of each track via volumedetect."""
    src = Path(input_path)
    if not os.path.exists(src):
        raise FileNotFoundError(f"Không tìm thấy file media: {src}")

    probe_cmd = [
        find_ffprobe(),
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(src),
    ]
    res = subprocess.run(
        probe_cmd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        shell=False,
        creationflags=_windows_creationflags(),
        timeout=25,
    )
    if res.returncode != 0:
        err = res.stderr.decode("utf-8", errors="replace")
        raise RuntimeError(f"ffprobe lỗi với {src}: {err}")

    data = json.loads(res.stdout.decode("utf-8", errors="replace"))
    streams = data.get("streams") or []
    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    if not audio_streams:
        raise ValueError("File không có track âm thanh (silent/no audio). Vui lòng chọn file có tiếng!")

    ffmpeg_bin = find_ffmpeg()
    tracks: list[ObsAudioTrackInfo] = []

    for rel_idx, stream in enumerate(audio_streams):
        cmd = [
            ffmpeg_bin,
            "-hide_banner",
            "-nostdin",
            "-nostats",
            "-t",
            str(sample_sec),
            "-i",
            str(src),
            "-map",
            f"0:a:{rel_idx}",
            "-af",
            "volumedetect",
            "-f",
            "null",
            "-",
        ]
        mean_vol = _SILENT_FLOOR_DB
        max_vol = _SILENT_FLOOR_DB
        try:
            v_res = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                shell=False,
                creationflags=_windows_creationflags(),
                timeout=30,
            )
            stderr_txt = v_res.stderr.decode("utf-8", errors="replace")
            if v_res.returncode == 0 or "mean_volume:" in stderr_txt or "max_volume:" in stderr_txt:
                mean_vol = _parse_db_match(_MEAN_VOL_RE, stderr_txt)
                max_vol = _parse_db_match(_MAX_VOL_RE, stderr_txt)
        except Exception:
            mean_vol = _SILENT_FLOOR_DB
            max_vol = _SILENT_FLOOR_DB

        is_silent = (max_vol <= -60.0) or (mean_vol <= -75.0)
        tracks.append(
            ObsAudioTrackInfo(
                relative_index=rel_idx,
                stream_index=_safe_int(stream.get("index"), rel_idx),
                codec_name=str(stream.get("codec_name") or ""),
                channels=_safe_int(stream.get("channels"), 0),
                sample_rate=_safe_int(stream.get("sample_rate"), 0),
                start_time=_safe_float(stream.get("start_time"), 0.0),
                title=_extract_track_title(stream, rel_idx),
                mean_volume_db=mean_vol,
                max_volume_db=max_vol,
                is_silent=is_silent,
            )
        )

    audible = [t for t in tracks if not t.is_silent]
    audible_track_indices = [t.relative_index for t in audible]
    all_silent = len(audible) == 0
    selected_track_index = (
        max(audible, key=lambda t: t.mean_volume_db).relative_index if audible else 0
    )

    return ObsAudioProbeReport(
        path=str(src),
        tracks=tracks,
        selected_track_index=selected_track_index,
        audible_track_indices=audible_track_indices,
        all_silent=all_silent,
    )


def extract_clean_wav(
    input_path: str | Path,
    output_wav: str | Path,
    *,
    track_index: int | str | None = "auto",
    probe_report: ObsAudioProbeReport | None = None,
) -> tuple[Path, ObsAudioProbeReport, int | str]:
    """Extract clean 48kHz stereo PCM WAV from OBS MKV/Hybrid MP4/audio container."""
    src = Path(input_path)
    dst = Path(output_wav)
    ensure_dir(dst.parent)

    report = probe_report or probe_audio_tracks(src)

    want_mix = False
    sel_idx: int = report.selected_track_index

    if track_index is None:
        sel_idx = report.selected_track_index
    elif isinstance(track_index, str):
        norm = track_index.strip().lower()
        if norm in ("", "auto"):
            sel_idx = report.selected_track_index
        elif norm == "mix":
            want_mix = True
        else:
            try:
                parsed = int(norm)
            except ValueError as exc:
                raise ValueError(f"track_index không hợp lệ: {track_index}") from exc
            if parsed == -1:
                want_mix = True
            else:
                sel_idx = parsed
    else:
        try:
            parsed = int(track_index)
        except (ValueError, TypeError) as exc:
            raise ValueError(f"track_index không hợp lệ: {track_index}") from exc
        if parsed == -1:
            want_mix = True
        else:
            sel_idx = parsed

    if want_mix and len(report.audible_track_indices) >= 2:
        indices = report.audible_track_indices
        n = len(indices)
        inputs_str = "".join(f"[0:a:{i}]" for i in indices)
        run_ffmpeg(
            [
                "-y",
                "-fflags",
                "+genpts+discardcorrupt",
                "-err_detect",
                "ignore_err",
                "-i",
                str(src),
                "-vn",
                "-filter_complex",
                f"{inputs_str}amix=inputs={n}:duration=longest:normalize=0,aresample=async=1:first_pts=0[aout]",
                "-map",
                "[aout]",
                "-ar",
                "48000",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                str(dst),
            ],
            timeout=180,
        )
        if not dst.is_file() or dst.stat().st_size <= 44:
            raise RuntimeError(f"Không trích xuất được file âm thanh WAV gộp từ {src.name}")
        return dst, report, "mix"

    if want_mix:
        sel_idx = report.selected_track_index

    if not (0 <= sel_idx < len(report.tracks)):
        raise ValueError(
            f"Track âm thanh #{sel_idx} không tồn tại (chỉ có {len(report.tracks)} track)."
        )

    run_ffmpeg(
        [
            "-y",
            "-fflags",
            "+genpts+discardcorrupt",
            "-err_detect",
            "ignore_err",
            "-i",
            str(src),
            "-vn",
            "-map",
            f"0:a:{sel_idx}",
            "-af",
            "aresample=async=1:first_pts=0",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-c:a",
            "pcm_s16le",
            str(dst),
        ],
        timeout=180,
    )
    if not dst.is_file() or dst.stat().st_size <= 44:
        raise RuntimeError(f"Không trích xuất được file âm thanh WAV từ {src.name}")
    return dst, report, sel_idx
