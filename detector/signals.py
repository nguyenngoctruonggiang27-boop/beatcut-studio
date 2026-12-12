"""Multi-signal detectors: Visual ROI Matcher, Audio Transient, and Zero-Setup Action Spike."""

from __future__ import annotations

from collections import deque
from pathlib import Path

import cv2
import numpy as np

from core.models import HSVRange, NormalizedROI


def crop_normalized(frame_bgr: np.ndarray, roi: NormalizedROI) -> np.ndarray:
    h, w = frame_bgr.shape[:2]
    x0 = max(0, min(w - 2, int(round(roi.x * w))))
    y0 = max(0, min(h - 2, int(round(roi.y * h))))
    x1 = max(x0 + 2, min(w, int(round((roi.x + roi.w) * w))))
    y1 = max(y0 + 2, min(h, int(round((roi.y + roi.h) * h))))
    return frame_bgr[y0:y1, x0:x1]


def load_template_image(template_path: str | Path) -> np.ndarray | None:
    if not template_path:
        return None
    p = Path(template_path)
    if not p.is_file():
        return None
    data = np.fromfile(str(p), dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    return img


def compute_hsv_burst_score(crop_bgr: np.ndarray, hsv_ranges: list[HSVRange]) -> float:
    if crop_bgr.size == 0 or not hsv_ranges:
        return 0.0
    hsv = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2HSV)
    combined_mask = np.zeros(hsv.shape[:2], dtype=np.uint8)
    for r in hsv_ranges:
        lo = np.asarray(r.lower, dtype=np.uint8)
        hi = np.asarray(r.upper, dtype=np.uint8)
        mask = cv2.inRange(hsv, lo, hi)
        combined_mask = cv2.bitwise_or(combined_mask, mask)
    ratio = float(np.count_nonzero(combined_mask)) / float(combined_mask.size)
    # 12% vivid killfeed/headshot color saturation inside ROI is a strong signal
    return float(min(1.0, ratio / 0.12))


def compute_template_match_score(crop_bgr: np.ndarray, template_bgr: np.ndarray | None) -> float:
    if crop_bgr.size == 0 or template_bgr is None or template_bgr.size == 0:
        return 0.0
    ch, cw = crop_bgr.shape[:2]
    th, tw = template_bgr.shape[:2]
    if th > ch or tw > cw:
        scale = min(cw / max(1, tw), ch / max(1, th))
        new_w = max(4, int(tw * scale))
        new_h = max(4, int(th * scale))
        tpl = cv2.resize(template_bgr, (new_w, new_h), interpolation=cv2.INTER_AREA)
    else:
        tpl = template_bgr
    if tpl.shape[0] > ch or tpl.shape[1] > cw:
        return 0.0
    res = cv2.matchTemplate(crop_bgr, tpl, cv2.TM_CCOEFF_NORMED)
    _, max_val, _, _ = cv2.minMaxLoc(res)
    return float(max(0.0, min(1.0, max_val)))


def compute_visual_roi_score(
    frame_bgr: np.ndarray,
    roi_norm: NormalizedROI,
    template_bgr: np.ndarray | None = None,
    hsv_ranges: list[HSVRange] | None = None,
) -> float:
    crop = crop_normalized(frame_bgr, roi_norm)
    has_tpl = template_bgr is not None
    has_hsv = bool(hsv_ranges)
    if not has_tpl and not has_hsv:
        return 0.0
    tpl_score = compute_template_match_score(crop, template_bgr) if has_tpl else 0.0
    hsv_score = compute_hsv_burst_score(crop, hsv_ranges or []) if has_hsv else 0.0
    if has_tpl and has_hsv:
        return 0.65 * tpl_score + 0.35 * hsv_score
    return tpl_score if has_tpl else hsv_score


class MotionFlashTracker:
    """Streaming O(1)-RAM tracker for motion delta + sudden luma flash spikes."""

    def __init__(self, window_size: int = 15) -> None:
        self._prev_gray: np.ndarray | None = None
        self._luma_hist: deque[float] = deque(maxlen=window_size)

    def update(self, frame_bgr: np.ndarray) -> tuple[float, float]:
        gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
        mean_luma = float(np.mean(gray))
        if self._prev_gray is None:
            self._prev_gray = gray
            self._luma_hist.append(mean_luma)
            return 0.0, 0.0

        diff = cv2.absdiff(gray, self._prev_gray)
        motion = float(np.mean(diff)) / 255.0
        baseline = float(np.median(self._luma_hist)) if self._luma_hist else mean_luma
        flash = max(0.0, (mean_luma - baseline) / 45.0)
        self._prev_gray = gray
        self._luma_hist.append(mean_luma)
        combined = min(1.0, 0.55 * min(1.0, motion * 4.0) + 0.45 * min(1.0, flash))
        return combined, mean_luma


def normalize_transient_curve(values: np.ndarray) -> np.ndarray:
    """Compute positive transient rise above local baseline normalized to [0, 1]."""
    if values.size == 0:
        return values
    arr = values.astype(np.float32)
    diff = np.diff(arr, prepend=arr[0])
    pos = np.maximum(0.0, diff)
    # Combine positive jump with raw amplitude so sustained bursts still score well
    raw = 0.65 * pos + 0.35 * arr
    peak = float(np.max(raw))
    if peak <= 0.015:
        return np.zeros_like(raw)
    med = float(np.median(raw))
    mad = max(0.01, float(np.median(np.abs(raw - med))))
    z = np.maximum(0.0, (raw - med) / (mad * 4.0))
    # Cap smoothly to [0, 1] using relative peak floor
    scaled = np.maximum(raw / peak, np.minimum(1.0, z))
    return np.clip(scaled, 0.0, 1.0)
