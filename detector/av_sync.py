"""Auto-Sync Gunshot Estimator: 100Hz audio onset vs visual flash/motion cross-correlation."""

from __future__ import annotations

import gc
from pathlib import Path

import cv2
import numpy as np
from scipy.signal import butter, sosfiltfilt

from bootstrap.ffmpeg_utils import open_ffmpeg_pipe, probe_media
from core.models import AVSyncEstimate
from detector.proxy_stream import _read_exact, compute_scaled_dims


def _extract_100hz_audio_onset(video_path: Path, start_sec: float, dur_sec: float) -> np.ndarray:
    """Stream mono 16kHz audio and compute 100Hz (10ms) high-frequency gunshot transient onset curve."""
    sr = 16000
    args = [
        "-threads", "2",
        "-ss", f"{start_sec:.6f}",
        "-i", str(video_path),
        "-t", f"{dur_sec:.6f}",
        "-vn", "-sn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "-",
    ]
    chunks: list[bytes] = []
    with open_ffmpeg_pipe(args) as proc:
        assert proc.stdout is not None
        while True:
            buf = proc.stdout.read(64 * 1024)
            if not buf:
                break
            chunks.append(buf)
    raw = b"".join(chunks)
    if len(raw) < 640:
        return np.zeros(0, dtype=np.float32)

    usable = (len(raw) // 4) * 4
    y = np.frombuffer(raw[:usable], dtype=np.float32).copy()

    # High-pass > 400Hz to isolate sharp gunshots/hits from low background rumble
    sos = butter(3, 400.0 / (0.5 * sr), btype="highpass", output="sos")
    if len(y) > 24:
        y_hp = sosfiltfilt(sos, y).astype(np.float32)
    else:
        y_hp = y

    hop = sr // 100  # 160 samples = 10ms = 100Hz
    n_bins = len(y_hp) // hop
    if n_bins < 10:
        return np.zeros(0, dtype=np.float32)

    bins = y_hp[: n_bins * hop].reshape((n_bins, hop))
    env = 0.5 * np.sqrt(np.mean(bins * bins, axis=1)) + 0.5 * np.max(np.abs(bins), axis=1)
    onset = np.maximum(0.0, np.diff(env, prepend=env[0]))
    return onset.astype(np.float32)


def _extract_100hz_visual_spikes(video_path: Path, start_sec: float, dur_sec: float, width: int, height: int) -> np.ndarray:
    """Stream 100fps center-cropped proxy frames and compute flash + motion onset curve."""
    out_w, out_h = compute_scaled_dims(width, height, max_height=240)
    frame_bytes = out_w * out_h * 3
    cx0, cx1 = int(out_w * 0.2), int(out_w * 0.8)
    cy0, cy1 = int(out_h * 0.15), int(out_h * 0.85)

    args = [
        "-threads", "2",
        "-ss", f"{start_sec:.6f}",
        "-i", str(video_path),
        "-t", f"{dur_sec:.6f}",
        "-an", "-sn",
        "-vf", f"fps=100,scale={out_w}:{out_h}:flags=fast_bilinear",
        "-pix_fmt", "bgr24",
        "-f", "rawvideo",
        "-",
    ]
    prev_gray: np.ndarray | None = None
    prev_luma: float | None = None
    scores: list[float] = []

    with open_ffmpeg_pipe(args) as proc:
        assert proc.stdout is not None
        while True:
            raw = _read_exact(proc.stdout, frame_bytes)
            if len(raw) < frame_bytes:
                break
            frame = np.frombuffer(raw, dtype=np.uint8).reshape((out_h, out_w, 3))
            roi = frame[cy0:cy1, cx0:cx1]
            gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
            luma = float(np.mean(gray))
            if prev_gray is None or prev_luma is None:
                prev_gray = gray
                prev_luma = luma
                scores.append(0.0)
                continue
            motion = float(np.mean(cv2.absdiff(gray, prev_gray))) / 255.0
            flash = max(0.0, (luma - prev_luma) / 35.0)
            scores.append(0.55 * min(1.0, motion * 4.0) + 0.45 * min(1.0, flash))
            prev_gray = gray
            prev_luma = luma

    return np.asarray(scores, dtype=np.float32)


def _zscore_positive(arr: np.ndarray) -> np.ndarray:
    if arr.size < 10:
        return arr
    mean = float(np.mean(arr))
    std = float(np.std(arr))
    if std <= 1e-6:
        return np.zeros_like(arr)
    z = np.maximum(0.0, (arr - mean) / std)
    return z.astype(np.float32)


def auto_estimate_av_offset(
    video_path: str | Path,
    *,
    start_sec: float = 0.0,
    max_scan_sec: float = 22.0,
    search_ms: int = 600,
    step_ms: int = 10,
) -> AVSyncEstimate:
    """Estimate A/V gunshot sync lag in [-600ms, +600ms] via 100Hz cross-correlation."""
    p = Path(video_path)
    probe = probe_media(p)
    if not probe.has_audio or probe.duration_sec < 1.5:
        return AVSyncEstimate(
            recommended_offset_ms=0,
            detected_lag_ms=0,
            confidence=0.0,
            reliable=False,
            message="Video không có tiếng game hoặc quá ngắn để tự động đo độ trễ.",
        )

    safe_start = max(0.0, min(float(start_sec), max(0.0, probe.duration_sec - 2.0)))
    scan_dur = min(max_scan_sec, max(1.5, probe.duration_sec - safe_start))

    a_raw = _extract_100hz_audio_onset(p, safe_start, scan_dur)
    v_raw = _extract_100hz_visual_spikes(p, safe_start, scan_dur, probe.width, probe.height)
    n = min(len(a_raw), len(v_raw))
    if n < 150:
        return AVSyncEstimate(
            recommended_offset_ms=0,
            detected_lag_ms=0,
            confidence=0.0,
            reliable=False,
            message="Đoạn gameplay quá ngắn để bắt tương quan tiếng súng.",
        )

    a_sig = _zscore_positive(a_raw[:n])
    v_sig = _zscore_positive(v_raw[:n])

    if float(np.max(a_sig)) < 1.5 or float(np.max(v_sig)) < 1.5:
        return AVSyncEstimate(
            recommended_offset_ms=0,
            detected_lag_ms=0,
            confidence=0.0,
            reliable=False,
            message="Không đủ xung tiếng súng/hình ảnh rõ rệt — giữ nguyên 0ms.",
        )

    # Search integer lag L in [-max_lag, +max_lag] where a_sig[t + L] aligns with v_sig[t].
    # Positive L means audio occurs L*10ms AFTER visual -> recommended_offset_ms = -L*10.
    max_lag = max(1, search_ms // step_ms)
    corrs: list[tuple[int, float]] = []
    denom = float(np.sqrt(np.sum(a_sig * a_sig) * np.sum(v_sig * v_sig))) + 1e-6

    for lag in range(-max_lag, max_lag + 1):
        if lag >= 0:
            v_slice = v_sig[: n - lag]
            a_slice = a_sig[lag:]
        else:
            v_slice = v_sig[-lag:]
            a_slice = a_sig[: n + lag]
        if v_slice.size < 50:
            continue
        score = float(np.dot(v_slice, a_slice)) / denom
        corrs.append((lag, score))

    if not corrs:
        return AVSyncEstimate(
            recommended_offset_ms=0,
            detected_lag_ms=0,
            confidence=0.0,
            reliable=False,
            message="Không tính được tương quan âm-hình — giữ nguyên 0ms.",
        )

    scores_arr = np.asarray([c[1] for c in corrs], dtype=np.float32)
    best_idx = int(np.argmax(scores_arr))
    best_lag, best_score = corrs[best_idx]
    med_score = float(np.median(scores_arr))
    std_score = float(np.std(scores_arr)) + 1e-6

    # Confidence combines normalized peak correlation and margin above sidelobe floor
    margin_z = max(0.0, (best_score - med_score) / std_score)
    confidence = float(min(1.0, 0.55 * min(1.0, best_score * 2.2) + 0.45 * min(1.0, margin_z / 5.0)))

    del a_raw, v_raw, a_sig, v_sig
    gc.collect()

    if confidence < 0.22 or best_score < 0.08:
        return AVSyncEstimate(
            recommended_offset_ms=0,
            detected_lag_ms=best_lag * step_ms,
            confidence=round(confidence, 3),
            reliable=False,
            message=f"Độ tin cậy thấp ({confidence * 100:.0f}%) — giữ nguyên 0ms.",
        )

    lag_ms = best_lag * step_ms
    rec_ms = max(-search_ms, min(search_ms, -lag_ms))
    if abs(rec_ms) <= 15:
        return AVSyncEstimate(
            recommended_offset_ms=0,
            detected_lag_ms=lag_ms,
            confidence=round(confidence, 3),
            reliable=True,
            message=f"Âm thanh game đã khớp khá chuẩn (lệch ~{lag_ms:+d}ms) -> Giữ 0ms.",
        )

    if rec_ms < 0:
        msg = f"Phát hiện tiếng súng trễ ~{abs(rec_ms)}ms -> Đã tự bù {rec_ms}ms."
    else:
        msg = f"Phát hiện tiếng súng sớm ~{rec_ms}ms -> Đã tự bù +{rec_ms}ms."
    return AVSyncEstimate(
        recommended_offset_ms=rec_ms,
        detected_lag_ms=lag_ms,
        confidence=round(confidence, 3),
        reliable=True,
        message=msg,
    )
