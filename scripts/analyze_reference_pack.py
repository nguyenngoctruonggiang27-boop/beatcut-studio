"""Analyze all CapCut/TikTok reference MP4 clips in reference/ and emit calibrated blueprint JSON."""

from __future__ import annotations

import json
import math
import subprocess
from pathlib import Path
from typing import Any

import cv2
import numpy as np

PROJECT_ROOT = Path(__file__).resolve().parent.parent
REFERENCE_DIR = PROJECT_ROOT / "reference"
OUT_JSON = PROJECT_ROOT / "web-hw" / "src" / "engine" / "referenceBlueprint.json"


def _find_ffmpeg() -> str:
    local_bin = PROJECT_ROOT / "bin" / "ffmpeg.exe"
    return str(local_bin) if local_bin.is_file() else "ffmpeg"


def _analyze_single_video(mp4_path: Path, ffmpeg_bin: str) -> dict[str, Any]:
    cap = cv2.VideoCapture(str(mp4_path))
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 720)
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 1280)

    lumas: list[float] = []
    lap_vars: list[float] = []
    gray_small: list[np.ndarray] = []

    while len(lumas) < 1200:
        ok, frame = cap.read()
        if not ok:
            break
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float32)
        cy, cx = gray.shape[0] // 2, gray.shape[1] // 2
        roi = gray[max(0, cy - h // 5) : min(h, cy + h // 5), max(0, cx - w // 5) : min(w, cx + w // 5)]
        lumas.append(float(roi.mean()))
        lap_vars.append(float(cv2.Laplacian(roi, cv2.CV_32F).var()))
        gray_small.append(cv2.resize(gray, (180, 320), interpolation=cv2.INTER_AREA))
    cap.release()

    if len(lumas) < 15:
        return {"filename": mp4_path.name, "error": "too_short"}

    luma_arr = np.array(lumas, dtype=np.float32)
    lap_arr = np.array(lap_vars, dtype=np.float32)
    dur_sec = len(luma_arr) / max(1.0, fps)

    # 1. Intro fade-in duration (from dark frame 0 until reaching 92% of Photo 1 plateau)
    p1_window = luma_arr[: min(len(luma_arr), int(round(min(3.5, dur_sec * 0.45) * fps)))]
    plateau = float(np.percentile(p1_window[len(p1_window) // 4 :], 80)) if len(p1_window) >= 8 else float(luma_arr.max())
    intro_fade_sec = 0.65
    if luma_arr[0] < plateau * 0.72 and plateau > 20.0:
        for idx, val in enumerate(p1_window):
            if val >= plateau * 0.92:
                intro_fade_sec = max(0.35, min(0.95, idx / fps))
                break

    # 2. Optical phase correlation drift across Photo 1 (first 40% after intro fade)
    start_f = max(1, int(round(intro_fade_sec * fps)))
    end_f = min(len(gray_small) - 1, max(start_f + 8, int(round(min(dur_sec * 0.40, 4.5) * fps))))
    acc_dx, acc_dy = 0.0, 0.0
    max_uv_x, max_uv_y = 0.0, 0.0
    hann = cv2.createHanningWindow((180, 320), cv2.CV_32F)
    for idx in range(start_f, end_f):
        (dx, dy), resp = cv2.phaseCorrelate(gray_small[idx], gray_small[idx + 1], hann)
        if resp > 0.15 and abs(dx) < 12.0 and abs(dy) < 18.0:
            acc_dx = max(-8.0, min(8.0, acc_dx * 0.94 + dx))
            acc_dy = max(-10.0, min(10.0, acc_dy * 0.94 + dy))
            max_uv_x = max(max_uv_x, abs(acc_dx) / 180.0)
            max_uv_y = max(max_uv_y, abs(acc_dy) / 320.0)

    # 3. Drop transition blur peak vs bass peak offset (ms)
    search_s = int(round(min(dur_sec * 0.20, 1.5) * fps))
    search_e = min(len(lap_arr) - 2, int(round(min(dur_sec * 0.75, dur_sec - 1.0) * fps)))
    drop_visual_sec = dur_sec * 0.42
    if search_e > search_s + 4:
        lap_slice = lap_arr[search_s:search_e]
        local_med = float(np.median(lap_slice))
        blur_score = np.maximum(0.0, local_med - lap_slice)
        drop_idx = search_s + int(np.argmax(blur_score))
        drop_visual_sec = drop_idx / fps

    sr = 16000
    proc = subprocess.run(
        [ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-i", str(mp4_path), "-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "pipe:1"],
        capture_output=True,
    )
    mono = np.frombuffer(proc.stdout, dtype=np.float32)
    drop_offset_ms = 0.0
    beat_period_sec = 0.468
    if len(mono) > sr:
        hop = int(0.01 * sr)
        n_aud = len(mono) // hop
        rms = np.sqrt(np.mean(mono[: n_aud * hop].reshape(n_aud, hop) ** 2, axis=1))
        flux = np.maximum(0.0, np.diff(rms, prepend=rms[0]))
        a0 = max(0, int((drop_visual_sec - 0.35) / 0.01))
        a1 = min(n_aud, int((drop_visual_sec + 0.35) / 0.01))
        if a1 > a0 + 2:
            aud_peak_sec = (a0 + int(np.argmax(flux[a0:a1]))) * 0.01
            drop_offset_ms = round((aud_peak_sec - drop_visual_sec) * 1000.0, 1)

        # Photo 2 luma autocorrelation for beat period + optical exposure dip measurement
        measured_dip = 0.19
        p2_s = min(len(luma_arr) - 10, int(round((drop_visual_sec + 0.4) * fps)))
        if len(luma_arr) - p2_s > int(1.5 * fps):
            p2_raw = luma_arr[p2_s:]
            p2_sig = p2_raw - np.mean(p2_raw)
            best_lag = int(round(0.47 * fps))
            best_ac = -1e9
            for lag in range(max(4, int(round(0.36 * fps))), min(len(p2_sig) // 2, int(round(0.62 * fps)))):
                ac = float(np.mean(p2_sig[:-lag] * p2_sig[lag:]))
                if ac > best_ac:
                    best_ac = ac
                    best_lag = lag
            beat_period_sec = round(best_lag / fps, 4)

            step_w = max(5, best_lag)
            rel_dips: list[float] = []
            for j in range(0, len(p2_raw) - step_w + 1, max(3, step_w // 2)):
                seg = p2_raw[j : j + step_w]
                hi = float(np.max(seg))
                lo = float(np.min(seg))
                if hi > 25.0:
                    rel_dips.append((hi - lo) / hi)
            if rel_dips:
                med_rel = float(np.median(rel_dips))
                measured_dip = round(max(0.14, min(0.24, med_rel / 0.85)), 3)
    else:
        measured_dip = 0.19

    return {
        "filename": mp4_path.name,
        "durationSec": round(dur_sec, 2),
        "fps": round(fps, 2),
        "introFadeSec": round(intro_fade_sec, 3),
        "measuredDriftUvX": round(min(0.016, max(0.006, max_uv_x)), 4),
        "measuredDriftUvY": round(min(0.016, max(0.006, max_uv_y)), 4),
        "measuredExposureDip": measured_dip,
        "dropVisualSec": round(drop_visual_sec, 3),
        "dropOffsetMs": drop_offset_ms,
        "beatPeriodSec": beat_period_sec,
    }


def main() -> None:
    ffmpeg_bin = _find_ffmpeg()
    videos = sorted(REFERENCE_DIR.glob("*.mp4")) if REFERENCE_DIR.is_dir() else []
    print(f"Scanning {len(videos)} reference MP4 file(s) in {REFERENCE_DIR}:")
    samples: list[dict[str, Any]] = []
    for idx, p in enumerate(videos, start=1):
        res = _analyze_single_video(p, ffmpeg_bin)
        samples.append(res)
        if "error" in res:
            print(f"  [{idx:02d}/{len(videos):02d}] {p.name} -> ERROR: {res['error']}")
        else:
            print(
                f"  [{idx:02d}/{len(videos):02d}] {res['filename']} | dur={res['durationSec']}s "
                f"fade={res['introFadeSec']}s drift=({res['measuredDriftUvX']:.4f}, {res['measuredDriftUvY']:.4f}) "
                f"dip={res['measuredExposureDip']:.3f} dropOff={res['dropOffsetMs']:+.1f}ms beat={res['beatPeriodSec']:.4f}s"
            )
    valid = [s for s in samples if "error" not in s]

    avg_fade = float(np.median([s["introFadeSec"] for s in valid])) if valid else 0.65
    avg_dx = float(np.median([s["measuredDriftUvX"] for s in valid])) if valid else 0.011
    avg_dy = float(np.median([s["measuredDriftUvY"] for s in valid])) if valid else 0.0095
    avg_dip = float(np.median([s["measuredExposureDip"] for s in valid])) if valid else 0.19
    med_drop_off = float(np.median([s["dropOffsetMs"] for s in valid])) if valid else 0.0

    blueprint = {
        "version": 1,
        "referenceCount": len(valid),
        "samples": samples,
        "calibratedDefaults": {
            "introFadeSec": round(max(0.50, min(0.75, avg_fade)), 3),
            "introBlur": round(max(0.015, min(0.022, 0.018)), 3),
            "photo1DriftX": round(min(0.014, max(0.009, avg_dx)), 4),
            "photo1DriftY": round(min(0.012, max(0.008, avg_dy)), 4),
            "photo1StepBeats": 2,
            "exposurePeakAlpha": round(max(0.16, min(0.22, avg_dip)), 3),
            "exposureDecayExp": 1.65,
            "doubleFlashMaxRgbSplit": 0.0042,
            "filmGrainStrength": 0.018,
            "maxMicroSnapMs": 18,
            "medianDropOffsetMs": round(med_drop_off, 1),
        },
    }
    OUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_JSON.write_text(json.dumps(blueprint, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"WROTE {OUT_JSON} (references={len(valid)})")
    print(json.dumps(blueprint["calibratedDefaults"], indent=2))


if __name__ == "__main__":
    main()
