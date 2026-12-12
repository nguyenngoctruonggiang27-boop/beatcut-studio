"""Interactive ROI Template Grabber & Game Preset Manager."""

from __future__ import annotations

import json
import re
from pathlib import Path

import cv2
import numpy as np

from bootstrap.ffmpeg_utils import open_ffmpeg_pipe
from bootstrap.safe_fs import PROJECT_ROOT, atomic_write_json, ensure_dir
from core.models import HSVRange, NormalizedROI, ROIPreset
from detector.signals import crop_normalized

PRESETS_DIR = PROJECT_ROOT / "presets" / "games"


def _sanitize_name(name: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", name.strip().lower()).strip("_")
    return cleaned or "custom_game"


def grab_frame_jpeg(video_path: str | Path, timestamp_sec: float = 0.0) -> bytes:
    """Extract a single frame at `timestamp_sec` as JPEG bytes via FFmpeg."""
    safe_t = max(0.0, float(timestamp_sec))
    args = [
        "-ss",
        f"{safe_t:.6f}",
        "-i",
        str(Path(video_path)),
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-q:v",
        "3",
        "-",
    ]
    with open_ffmpeg_pipe(args) as proc:
        assert proc.stdout is not None
        data = proc.stdout.read()
    if not data:
        raise RuntimeError(f"Không thể trích khung hình tại {safe_t:.2f}s từ {video_path}")
    return data


def _infer_hsv_ranges(crop_bgr: np.ndarray) -> list[HSVRange]:
    """Infer dominant vibrant color range (killfeed/headshot badge) from ROI crop."""
    hsv = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2HSV)
    # Keep high saturation & value pixels (typical HUD/killfeed highlights)
    sat_mask = (hsv[:, :, 1] > 110) & (hsv[:, :, 2] > 110)
    if np.count_nonzero(sat_mask) < 10:
        return []
    hues = hsv[:, :, 0][sat_mask]
    med_h = int(np.median(hues))
    lo_h = max(0, med_h - 14)
    hi_h = min(180, med_h + 14)
    return [HSVRange(lower=[lo_h, 110, 110], upper=[hi_h, 255, 255])]


def save_roi_preset(
    video_path: str | Path,
    timestamp_sec: float,
    roi_norm: NormalizedROI,
    preset_name: str,
    display_name: str | None = None,
    game: str = "Custom",
    hsv_ranges: list[HSVRange] | None = None,
) -> ROIPreset:
    """Grab frame at `timestamp_sec`, crop ROI, save template PNG + preset JSON."""
    ensure_dir(PRESETS_DIR)
    safe_name = _sanitize_name(preset_name)
    jpeg_bytes = grab_frame_jpeg(video_path, timestamp_sec)
    arr = np.frombuffer(jpeg_bytes, dtype=np.uint8)
    frame_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if frame_bgr is None:
        raise RuntimeError("Không giải mã được ảnh khung hình vừa trích xuất.")

    crop = crop_normalized(frame_bgr, roi_norm)
    tpl_path = PRESETS_DIR / f"{safe_name}_template.png"
    ok, encoded = cv2.imencode(".png", crop)
    if not ok:
        raise RuntimeError("Không mã hóa được ảnh mẫu ROI PNG.")
    tpl_path.write_bytes(encoded.tobytes())

    inferred_hsv = hsv_ranges if hsv_ranges is not None else _infer_hsv_ranges(crop)
    preset = ROIPreset(
        name=safe_name,
        display_name=display_name or preset_name,
        game=game,
        roi_norm=roi_norm,
        template_path=str(tpl_path),
        match_threshold=0.58,
        hsv_ranges=inferred_hsv,
    )
    json_path = PRESETS_DIR / f"{safe_name}.json"
    atomic_write_json(json_path, preset.model_dump())
    return preset


def list_presets() -> list[ROIPreset]:
    ensure_dir(PRESETS_DIR)
    presets: list[ROIPreset] = []
    for p in sorted(PRESETS_DIR.glob("*.json")):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            presets.append(ROIPreset.model_validate(data))
        except Exception:
            continue
    return presets


def load_preset(name: str) -> ROIPreset | None:
    if not name:
        return None
    candidate = PRESETS_DIR / f"{_sanitize_name(name)}.json"
    if not candidate.is_file():
        return None
    data = json.loads(candidate.read_text(encoding="utf-8"))
    return ROIPreset.model_validate(data)
