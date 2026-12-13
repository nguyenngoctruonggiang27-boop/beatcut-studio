"""CPU-only, low-RAM FFmpeg renderer for '2 Ảnh Giật Mờ' calibrated to reference 0890e4c8."""

from __future__ import annotations

import math
import os
import subprocess
import threading
from pathlib import Path
from typing import Callable, Literal

import cv2
import numpy as np
from PIL import Image, ImageOps

from assembler.lut_generator import get_lut_cube_path
from bootstrap.ffmpeg_utils import ProcessRegistry, find_ffmpeg, get_safe_ffmpeg_threads, probe_media
from bootstrap.safe_fs import ensure_dir
from core.models import ColorFilterId


DualQuality = Literal["1080p60", "720p30"]
PulseStrength = Literal["light", "medium", "strong"]


def _out_cubic(x: float) -> float:
    t = max(0.0, min(1.0, float(x)))
    return 1.0 - (1.0 - t) ** 3


def _biquad_filter(x: np.ndarray, sr: int, kind: Literal["lowpass", "highpass"], cutoff: float) -> np.ndarray:
    fc = max(15.0, min(cutoff, sr * 0.42))
    w0 = (2.0 * math.pi * fc) / sr
    cos_w = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * 0.7071)
    if kind == "lowpass":
        b0, b1, b2 = (1.0 - cos_w) * 0.5, 1.0 - cos_w, (1.0 - cos_w) * 0.5
    else:
        b0, b1, b2 = (1.0 + cos_w) * 0.5, -(1.0 + cos_w), (1.0 + cos_w) * 0.5
    a0 = 1.0 + alpha
    a1, a2 = -2.0 * cos_w, 1.0 - alpha
    from scipy.signal import lfilter

    return lfilter([b0 / a0, b1 / a0, b2 / a0], [1.0, a1 / a0, a2 / a0], x).astype(np.float32)


def analyze_beats_and_drop_audio(audio_path: str | Path, max_duration_sec: float = 15.0) -> tuple[list[float], float]:
    """40-150Hz bass-kick onset detector matching beatChoreographer.ts."""
    ffmpeg = find_ffmpeg()
    sr = 16000
    dur_lim = min(30.0, max(1.0, float(max_duration_sec)))
    proc = subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-t", f"{dur_lim:.3f}", "-i", str(audio_path), "-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "pipe:1"],
        capture_output=True,
    )
    mono = np.frombuffer(proc.stdout, dtype=np.float32)
    if len(mono) < 512:
        return [], round(dur_lim * 0.42, 3)

    dur = min(dur_lim, len(mono) / sr)
    hp = _biquad_filter(mono, sr, "highpass", 40.0)
    bass = _biquad_filter(hp, sr, "lowpass", 150.0)

    frame_len = max(128, int(round(0.020 * sr)))
    n_frames = max(4, len(mono) // frame_len)
    dt = frame_len / sr
    trim_len = n_frames * frame_len
    full_env = np.sqrt(np.mean(mono[:trim_len].reshape(n_frames, frame_len) ** 2, axis=1))
    bass_env = np.sqrt(np.mean(bass[:trim_len].reshape(n_frames, frame_len) ** 2, axis=1))

    max_bass = max(1e-6, float(bass_env.max()))
    max_full = max(1e-6, float(full_env.max()))
    delta = np.maximum(0.0, np.diff(bass_env, prepend=bass_env[0]))
    bass_flux = (delta / max_bass) * (0.4 + 0.6 * (bass_env / max_bass))
    max_flux = max(1e-6, float(bass_flux.max()))

    win_half = max(8, int(round(0.50 / dt)))
    beat_times: list[float] = []
    beat_scores: list[float] = []
    if max_flux > 1e-5 and max_bass >= max(1e-3, 0.04 * max_full):
        for f in range(1, n_frames - 1):
            t = f * dt
            if t < 0.55 or t > max(0.75, dur - 0.55):
                continue
            if bass_flux[f] < bass_flux[f - 1] or bass_flux[f] <= bass_flux[f + 1]:
                continue
            if bass_env[f] < 0.14 * max_bass:
                continue
            if bass_env[f] - bass_env[f - 1] < 0.12 * bass_env[f]:
                continue
            w0, w1 = max(0, f - win_half), min(n_frames, f + win_half + 1)
            thresh = max(0.08 * max_flux, float(bass_flux[w0:w1].mean()) * 1.42)
            if bass_flux[f] <= thresh:
                continue
            tr = round(t, 3)
            if not beat_times or tr - beat_times[-1] >= 0.30:
                beat_times.append(tr)
                beat_scores.append(float(bass_flux[f]))
            elif bass_flux[f] > beat_scores[-1]:
                beat_times[-1] = tr
                beat_scores[-1] = float(bass_flux[f])

    drop_min = max(0.85, dur * 0.25)
    drop_max = max(drop_min + 0.3, dur * 0.70)
    min_i = max(2, int(drop_min / dt))
    max_i = min(n_frames - 3, int(math.ceil(drop_max / dt)))
    look = max(6, int(round(0.60 / dt)))

    best_i = (min_i + max_i) // 2
    best_m = -1e9
    for f in range(min_i, max_i + 1):
        pre = float(np.mean(bass_env[max(0, f - look) : f])) / max_bass
        post = 0.65 * float(np.mean(bass_env[f : min(n_frames, f + look)])) / max_bass + 0.35 * float(np.mean(full_env[f : min(n_frames, f + look)])) / max_full
        metric = (post - pre * 0.70) + 0.75 * float(bass_flux[f] / max_flux)
        if metric > best_m:
            best_m = metric
            best_i = f

    drop_time = round(max(drop_min, min(drop_max, best_i * dt)), 3)
    best_d = 0.20
    for b in beat_times:
        if drop_min - 0.12 <= b <= drop_max + 0.12 and abs(b - drop_time) <= best_d:
            best_d = abs(b - drop_time)
            drop_time = b
    return beat_times, drop_time


def _in_out_cubic(x: float) -> float:
    u = max(0.0, min(1.0, float(x)))
    return 4.0 * u * u * u if u < 0.5 else 1.0 - ((-2.0 * u + 2.0) ** 3) * 0.5


_PHOTO1_PLUS_PATTERN: tuple[tuple[float, float], ...] = (
    (0.0, 0.0),
    (-0.042, 0.0),
    (0.0, 0.0),
    (0.042, 0.0),
    (0.0, 0.0),
    (0.0, 0.036),
    (0.0, 0.0),
    (0.0, -0.036),
)


def build_bpm_beat_grid(
    raw_beats: list[float],
    drop_time: float,
    clip_duration_sec: float,
    bass_flux_env: np.ndarray | None = None,
    frame_dt: float = 0.02,
    window_offset_sec: float = 0.0,
) -> dict[str, Any]:
    """Python parity of beatChoreographer.ts buildBpmBeatGrid (85-155 BPM anchored to dropTime)."""
    dur = max(1.0, float(clip_duration_sec))
    cut_t = round(max(0.4, min(dur - 0.3, float(drop_time))), 3)
    sorted_raw = sorted(float(b) for b in raw_beats)

    bpm = 124
    if bass_flux_env is not None and len(bass_flux_env) > 40 and frame_dt > 0.005:
        s0 = max(0, int(window_offset_sec / frame_dt))
        s1 = min(len(bass_flux_env), int(math.ceil((window_offset_sec + dur) / frame_dt)))
        use_s0, use_s1 = (s0, s1) if (s1 - s0 >= int(round(2.5 / frame_dt))) else (0, len(bass_flux_env))
        seg = bass_flux_env[use_s0:use_s1]
        min_lag = max(4, int(round(60.0 / 155.0 / frame_dt)))
        max_lag = min(len(seg) - 4, int(round(60.0 / 85.0 / frame_dt)))
        best_sc = -1e9
        for lag in range(min_lag, max_lag + 1):
            base_c = float(np.mean(seg[:-lag] * seg[lag:]))
            lag2 = lag * 2
            harm_c = float(np.mean(seg[:-lag2] * seg[lag2:])) if lag2 < len(seg) - 2 else 0.0
            cand_bpm = 60.0 / (lag * frame_dt)
            prior = 0.72 + 0.28 * math.exp(-0.5 * ((cand_bpm - 124.0) / 28.0) ** 2)
            sc = (base_c + 0.45 * harm_c) * prior
            if sc > best_sc:
                best_sc = sc
                bpm = int(round(cand_bpm))
    elif len(sorted_raw) >= 2:
        min_p, max_p = 60.0 / 155.0, 60.0 / 85.0
        cands: list[float] = []
        for i in range(1, len(sorted_raw)):
            d = sorted_raw[i] - sorted_raw[i - 1]
            if d <= 0.12:
                continue
            while d < min_p:
                d *= 2.0
            while d > max_p:
                d *= 0.5
            if min_p <= d <= max_p:
                cands.append(d)
        if cands:
            best_p, best_v = cands[0], -1.0
            for p in cands:
                votes = sum(1.0 for q in cands if abs(p - q) <= 0.035)
                bc = 60.0 / p
                wv = votes * (0.8 + 0.2 * math.exp(-0.5 * ((bc - 124.0) / 28.0) ** 2))
                if wv > best_v:
                    best_v, best_p = wv, p
            bpm = int(round(60.0 / best_p))

    bpm = max(85, min(155, bpm))
    p2_step = max(0.41, min(0.66, 60.0 / bpm))
    p2_beats = [cut_t]

    def _find_peak(target_s: float) -> float:
        best_t, best_d = target_s, 0.061
        for b in sorted_raw:
            d = abs(b - target_s)
            if d <= best_d:
                best_d, best_t = d, b
        if best_d <= 0.06:
            return best_t
        if bass_flux_env is not None and len(bass_flux_env) > 8 and frame_dt > 0.005:
            gt = window_offset_sec + target_s
            f0 = max(0, int((gt - 0.06) / frame_dt))
            f1 = min(len(bass_flux_env) - 1, int(math.ceil((gt + 0.06) / frame_dt)))
            if f1 >= f0:
                sub = bass_flux_env[f0 : f1 + 1]
                bi = int(np.argmax(sub))
                if float(sub[bi]) > 0.02:
                    return round((f0 + bi) * frame_dt - window_offset_sec, 3)
        return target_s

    gt = cut_t + p2_step
    while gt <= dur - 0.14:
        snapped = _find_peak(gt)
        prev = p2_beats[-1]
        chosen = snapped if prev + 0.36 <= snapped <= prev + 0.78 else gt
        if chosen <= dur - 0.10:
            p2_beats.append(round(chosen, 3))
        gt += p2_step
    if dur - p2_beats[-1] > 0.78 and p2_beats[-1] + p2_step <= dur - 0.10:
        p2_beats.append(round(p2_beats[-1] + p2_step, 3))

    p1_step = min(0.75, max(0.55, p2_step * 1.5)) if p2_step < 0.52 else min(0.75, max(0.55, p2_step))
    p1_rev: list[float] = []
    cur = cut_t - p1_step
    while cur >= 0.42:
        snapped = _find_peak(cur)
        nxt = p1_rev[-1] if p1_rev else cut_t
        val = snapped if 0.50 <= nxt - snapped <= 0.78 else cur
        p1_rev.append(round(val, 3))
        cur -= p1_step
    p1_keys = [0.0, *reversed(p1_rev), cut_t]
    beats = [*[t for t in p1_keys if 0.33 < t < cut_t - 0.05], *p2_beats]
    return {
        "bpm": bpm,
        "beatPeriodSec": round(p2_step, 4),
        "photo1KeyTimes": p1_keys,
        "photo2BeatTimes": p2_beats,
        "beatTimes": beats,
    }


def build_dual_photo_timeline(
    duration_sec: float,
    drop_time: float,
    beat_times: list[float],
    photo1_key_times: list[float] | None = None,
    photo2_beat_times: list[float] | None = None,
    bpm: float | None = None,
    pulse_strength: PulseStrength = "medium",
) -> dict[str, Any]:
    dur = max(1.0, float(duration_sec))
    cut_t = round(max(0.4, min(dur - 0.3, float(drop_time))), 3)
    eff_bpm = float(bpm) if (bpm and 85 <= bpm <= 155) else 124.0
    fallback = None
    if not photo1_key_times or len(photo1_key_times) < 2 or not photo2_beat_times:
        fallback = build_bpm_beat_grid(beat_times, cut_t, dur)

    p1_raw = photo1_key_times if (photo1_key_times and len(photo1_key_times) >= 2) else fallback["photo1KeyTimes"]
    p2_raw = photo2_beat_times if (photo2_beat_times and len(photo2_beat_times) >= 1) else fallback["photo2BeatTimes"]

    p1_times = sorted({round(max(0.0, min(cut_t, float(t))), 3) for t in p1_raw})
    if p1_times[0] != 0.0:
        p1_times.insert(0, 0.0)
    if p1_times[-1] != cut_t:
        p1_times.append(cut_t)

    p2_times = sorted({round(max(cut_t, float(t)), 3) for t in p2_raw if cut_t - 0.005 <= float(t) <= dur - 0.1})
    if not p2_times or abs(p2_times[0] - cut_t) > 0.05:
        p2_times.insert(0, cut_t)
    else:
        p2_times[0] = cut_t

    p1_kfs = [
        {
            "timeSec": t,
            "offsetX": _PHOTO1_PLUS_PATTERN[i % len(_PHOTO1_PLUS_PATTERN)][0],
            "offsetY": _PHOTO1_PLUS_PATTERN[i % len(_PHOTO1_PLUS_PATTERN)][1],
            "scale": 1.14,
        }
        for i, t in enumerate(p1_times)
    ]
    p1_flashes = [t for t in p1_times if 0.33 < t < cut_t - 0.05]
    return {
        "durationSec": dur,
        "dropTime": cut_t,
        "bpm": eff_bpm,
        "pulseStrength": pulse_strength,
        "photo1Keyframes": p1_kfs,
        "photo1FlashTimes": p1_flashes,
        "photo2BeatTimes": p2_times,
    }


def evaluate_dual_photo_frame(timeline: dict[str, Any], t_sec: float) -> dict[str, float]:
    """Exact Python match of keyframeTimeline.ts evaluateDualPhotoFrame."""
    dur = max(1.0, float(timeline["durationSec"]))
    t = max(0.0, min(dur, float(t_sec)))
    cut_t = float(timeline["dropTime"])

    if t < cut_t:
        fade_alpha = _out_cubic(t / 0.33) if t < 0.33 else 1.0
        kfs = timeline["photo1Keyframes"]
        offset_x, offset_y = 0.0, 0.0
        if len(kfs) >= 2:
            seg_i = len(kfs) - 2
            for i in range(len(kfs) - 1):
                if kfs[i]["timeSec"] <= t <= kfs[i + 1]["timeSec"]:
                    seg_i = i
                    break
            a, b = kfs[seg_i], kfs[seg_i + 1]
            span = max(1e-4, b["timeSec"] - a["timeSec"])
            u = _in_out_cubic((t - a["timeSec"]) / span)
            offset_x = a["offsetX"] + (b["offsetX"] - a["offsetX"]) * u
            offset_y = a["offsetY"] + (b["offsetY"] - a["offsetY"]) * u

        black_flash = 0.0
        for ft in reversed(timeline["photo1FlashTimes"]):
            if ft <= t:
                dt = t - ft
                peak = 0.36
                if dt <= 0.03:
                    black_flash = peak * (0.85 + 0.15 * (dt / 0.03))
                elif dt <= 0.23:
                    black_flash = peak * (1.0 - _out_cubic((dt - 0.03) / 0.20))
                break

        return {
            "activePhoto": 1.0,
            "offsetX": offset_x,
            "offsetY": offset_y,
            "scale": 1.14,
            "blackFlashAlpha": black_flash,
            "motionBlurY": 0.0,
            "fadeAlpha": fade_alpha,
            "timeSec": t,
        }

    rem = dur - t
    fade_alpha = _out_cubic(rem / 0.40) if rem < 0.40 else 1.0
    strength = timeline["pulseStrength"]
    lift_amp = 0.009 if strength == "light" else (0.018 if strength == "strong" else 0.013)
    zoom_boost = 0.016 if strength == "light" else (0.034 if strength == "strong" else 0.024)
    flash_peak = 0.38 if strength == "light" else (0.50 if strength == "strong" else 0.44)

    dt_cut = t - cut_t
    cut_flash = 0.0
    if 0.0 <= dt_cut <= 0.245:
        cut_flash = (
            0.60
            if dt_cut <= 0.025
            else 0.60 * (1.0 - _out_cubic((dt_cut - 0.025) / 0.22))
        )

    beats = timeline["photo2BeatTimes"]
    bi = 0
    for i in range(len(beats) - 1, -1, -1):
        if beats[i] <= t:
            bi = i
            break
    b_time = beats[bi] if beats else cut_t
    dt = max(0.0, t - b_time)
    next_gap = max(0.24, beats[bi + 1] - b_time) if bi + 1 < len(beats) else 0.48
    return_dur = max(0.18, next_gap - 0.035)

    env_y = 0.0
    if dt <= 0.035:
        env_y = 0.45 + 0.55 * _out_cubic(dt / 0.035)
    elif dt <= 0.035 + return_dur:
        env_y = 1.0 - _out_cubic((dt - 0.035) / return_dur)

    offset_y = lift_amp * env_y
    scale = 1.100 + zoom_boost * env_y

    beat_flash = 0.0
    if dt <= 0.025:
        beat_flash = flash_peak * (0.82 + 0.18 * (dt / 0.025))
    elif dt <= 0.245:
        beat_flash = flash_peak * (1.0 - _out_cubic((dt - 0.025) / 0.22))

    motion_blur_y = 0.0
    if dt <= 0.025:
        motion_blur_y = 0.0025 * (dt / 0.025)
    elif dt <= 0.10:
        motion_blur_y = 0.0025 * (1.0 - _out_cubic((dt - 0.025) / 0.075))

    return {
        "activePhoto": 2.0,
        "offsetX": 0.0,
        "offsetY": offset_y,
        "scale": scale,
        "blackFlashAlpha": max(cut_flash, beat_flash),
        "motionBlurY": motion_blur_y,
        "fadeAlpha": fade_alpha,
        "timeSec": t,
    }


def _prepare_graded_fullscreen_source(
    path: Path,
    target_w: int,
    target_h: int,
    color_filter: ColorFilterId,
    color_intensity: float,
) -> np.ndarray:
    """Load and pre-grade photo at clean cover resolution for zero-blur sub-pixel warpAffine."""
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        iw, ih = im.size
        min_fit = max(target_w, target_h)
        scale_down = min(1.0, (min_fit * 1.65) / max(1, min(iw, ih)))
        if scale_down < 0.99:
            nw = max(target_w, int(round(iw * scale_down)))
            nh = max(target_h, int(round(ih * scale_down)))
            im = im.resize((nw, nh), Image.Resampling.LANCZOS)
        src = np.asarray(im, dtype=np.float32) / 255.0
    return _apply_static_color_grade(src, color_filter, color_intensity)


def _sample_fullscreen_affine(
    graded_src: np.ndarray,
    w: int,
    h: int,
    xform: dict[str, float],
    scale_total: float,
    offset_x: float,
    offset_y: float,
) -> np.ndarray:
    """Match GLSL PhotoMotionRenderer computeSafeCoverUv math bit-for-bit using warpAffine."""
    ih, iw = graded_src.shape[:2]
    frame_aspect = w / max(1.0, float(h))
    img_aspect = iw / max(1.0, float(ih))
    cover_x = frame_aspect / img_aspect if img_aspect > frame_aspect else 1.0
    cover_y = 1.0 if img_aspect > frame_aspect else img_aspect / frame_aspect

    z = max(1.0, float(xform.get("zoom", 1.0))) * max(1.07, float(scale_total))
    max_total_x = max(0.0, 0.498 * (z / cover_x) - 0.5)
    max_total_y = max(0.0, 0.498 * (z / cover_y) - 0.5)
    max_user_x = max(0.0, max_total_x - 0.044)
    max_user_y = max(0.0, max_total_y - 0.038)

    ux = max(-max_user_x, min(max_user_x, float(xform.get("panX", 0.0))))
    uy = max(-max_user_y, min(max_user_y, float(xform.get("panY", 0.0))))
    tx = max(-max_total_x, min(max_total_x, ux + offset_x))
    ty = max(-max_total_y, min(max_total_y, uy - offset_y))

    fx = ((iw - 1) * cover_x) / (w * z)
    fy = ((ih - 1) * cover_y) / (h * z)
    ox = (iw - 1) * (0.5 - (0.5 + tx) * cover_x / z)
    oy = (ih - 1) * (0.5 - (0.5 + ty) * cover_y / z)

    m_inv = np.array([[fx, 0.0, ox], [0.0, fy, oy]], dtype=np.float32)
    return cv2.warpAffine(
        graded_src,
        m_inv,
        (w, h),
        flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
        borderMode=cv2.BORDER_REPLICATE,
    )


def _quad_curve(x: np.ndarray, y0: float, y5: float, y1: float) -> np.ndarray:
    y = y0 * (1.0 - x) * (1.0 - 2.0 * x) + 4.0 * y5 * x * (1.0 - x) + y1 * x * (2.0 * x - 1.0)
    return np.clip(y, 0.0, 1.0)


def _apply_static_color_grade(rgb: np.ndarray, preset: ColorFilterId, intensity: float) -> np.ndarray:
    a = max(0.0, min(1.0, float(intensity)))
    if preset == "none" or a <= 0.01:
        return rgb

    if preset == "ig_plum_rose_matte":
        cube_path = get_lut_cube_path("ig_plum_rose_matte", intensity=a)
        size = 33
        vals = []
        with open(cube_path, "r", encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if not s or s.startswith("#") or s[0].isalpha():
                    continue
                parts = s.split()
                if len(parts) == 3:
                    vals.append((float(parts[0]), float(parts[1]), float(parts[2])))
        if len(vals) == size * size * size:
            lut = np.array(vals, dtype=np.float32).reshape((size, size, size, 3))
            scaled = np.clip(rgb, 0.0, 1.0) * (size - 1)
            r0 = np.floor(scaled[..., 0]).astype(np.int32)
            g0 = np.floor(scaled[..., 1]).astype(np.int32)
            b0 = np.floor(scaled[..., 2]).astype(np.int32)
            r1 = np.minimum(size - 1, r0 + 1)
            g1 = np.minimum(size - 1, g0 + 1)
            b1 = np.minimum(size - 1, b0 + 1)
            fr = (scaled[..., 0] - r0)[..., None]
            fg = (scaled[..., 1] - g0)[..., None]
            fb = (scaled[..., 2] - b0)[..., None]
            c00 = lut[b0, g0, r0] * (1 - fr) + lut[b0, g0, r1] * fr
            c10 = lut[b0, g1, r0] * (1 - fr) + lut[b0, g1, r1] * fr
            c01 = lut[b1, g0, r0] * (1 - fr) + lut[b1, g0, r1] * fr
            c11 = lut[b1, g1, r0] * (1 - fr) + lut[b1, g1, r1] * fr
            c0 = c00 * (1 - fg) + c10 * fg
            c1 = c01 * (1 - fg) + c11 * fg
            return np.clip(c0 * (1 - fb) + c1 * fb, 0.0, 1.0)

    luma = (0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2])[..., None]
    if preset == "film_vintage_sharp":
        # Calibrated to reference 0890e4c8: velvety natural saturation, zero crunch/blown highlights
        soft = np.clip(luma + (rgb - luma) * 0.90, 0.0, 1.0)
        soft = np.clip((soft - 0.5) * 1.03 + 0.495, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(soft[..., 0], 0.018, 0.508, 0.925),
                _quad_curve(soft[..., 1], 0.020, 0.492, 0.875),
                _quad_curve(soft[..., 2], 0.036, 0.478, 0.805),
            ],
            axis=-1,
        )
    elif preset == "ig_dark_pink":
        c = np.clip((luma + (rgb - luma) * 0.90 - 0.5) * 1.10 + 0.47, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(c[..., 0], 0.04, 0.515, 0.945),
                _quad_curve(c[..., 1], 0.025, 0.48, 0.920),
                _quad_curve(c[..., 2], 0.045, 0.51, 0.945),
            ],
            axis=-1,
        )
    elif preset == "ig_moody_rose":
        c = np.clip((luma + (rgb - luma) * 0.92 - 0.5) * 1.16 + 0.45, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(c[..., 0], 0.055, 0.49, 0.935),
                _quad_curve(c[..., 1], 0.02, 0.43, 0.885),
                _quad_curve(c[..., 2], 0.05, 0.475, 0.925),
            ],
            axis=-1,
        )
    else:  # dark_moody
        c = np.clip(luma + (rgb - luma) * 0.80, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(c[..., 0], 0.05, 0.47, 0.92),
                _quad_curve(c[..., 1], 0.045, 0.46, 0.90),
                _quad_curve(c[..., 2], 0.045, 0.45, 0.88),
            ],
            axis=-1,
        )
    return np.clip(rgb * (1.0 - a) + graded * a, 0.0, 1.0)


def _compose_split_base(
    top_path: Path,
    bot_path: Path,
    w: int,
    h: int,
    top_xform: dict[str, float],
    bot_xform: dict[str, float],
    color_filter: ColorFilterId,
    color_intensity: float,
) -> np.ndarray:
    half_h = h // 2
    top_img = _load_slot_overscan_source(
        top_path, w, half_h,
        top_xform.get("panX", 0.0), top_xform.get("panY", 0.0), top_xform.get("zoom", 1.0)
    )
    bot_img = _load_slot_overscan_source(
        bot_path, w, h - half_h,
        bot_xform.get("panX", 0.0), bot_xform.get("panY", 0.0), bot_xform.get("zoom", 1.0)
    )
    canvas = np.empty((h, w, 3), dtype=np.float32)
    canvas[:half_h] = top_img
    canvas[half_h:] = bot_img

    # Soft feathered ~20px center seam matching 0890e4c8
    seam_r = max(8, int(round(10.0 * h / 1280.0)))
    y0 = max(0, half_h - seam_r)
    y1 = min(h, half_h + seam_r)
    if y1 > y0:
        t_vals = np.linspace(0.0, 1.0, y1 - y0, dtype=np.float32)[:, None, None]
        w_bot = 3 * t_vals * t_vals - 2 * t_vals * t_vals * t_vals
        canvas[y0:y1] = top_img[-1:] * (1.0 - w_bot) + bot_img[:1] * w_bot

    return _apply_static_color_grade(canvas, color_filter, color_intensity)


def render_dual_photo_mp4(
    *,
    top_image_path: str | Path,
    bottom_image_path: str | Path,
    audio_path: str | Path | None,
    output_path: str | Path,
    top_transform: dict[str, float] | None = None,
    bottom_transform: dict[str, float] | None = None,
    duration_sec: float = 15.0,
    beat_times: list[float] | None = None,
    photo1_key_times: list[float] | None = None,
    photo2_beat_times: list[float] | None = None,
    bpm: float | None = None,
    drop_time: float = 6.0,
    pulse_strength: PulseStrength = "medium",
    quality: DualQuality = "720p30",
    color_filter: ColorFilterId = "film_vintage_sharp",
    color_intensity: float = 0.85,
    music_volume: float = 1.0,
    music_start_sec: float = 0.0,
    progress_cb: Callable[[float, str], None] | None = None,
) -> Path:
    """Render calibrated 9:16 Dual-Photo Split Blur-Pulse MP4 via local FFmpeg pipe."""
    ffmpeg_bin = find_ffmpeg()
    out_file = Path(output_path)
    ensure_dir(out_file.parent)

    is_1080 = quality == "1080p60"
    w, h = (1080, 1920) if is_1080 else (720, 1280)
    fps = 60 if is_1080 else 30
    dur = min(30.0, max(1.0, float(duration_sec)))
    total_frames = max(fps, int(round(dur * fps)))

    if (beat_times is None or len(beat_times) == 0) and audio_path and Path(audio_path).is_file():
        beats, auto_drop = analyze_beats_and_drop_audio(audio_path, dur)
        if drop_time <= 0.1:
            drop_time = auto_drop
    else:
        beats = [float(b) for b in (beat_times or [])]

    timeline = build_dual_photo_timeline(
        duration_sec=dur,
        drop_time=drop_time,
        beat_times=beats,
        photo1_key_times=photo1_key_times,
        photo2_beat_times=photo2_beat_times,
        bpm=bpm,
        pulse_strength=pulse_strength,
    )

    if progress_cb:
        progress_cb(5.0, f"Đang chuẩn bị ảnh & bộ lọc {w}x{h} ({fps}fps)...")

    photo1_src = _prepare_graded_fullscreen_source(
        Path(top_image_path), w, h, color_filter, color_intensity
    )
    photo2_src = _prepare_graded_fullscreen_source(
        Path(bottom_image_path), w, h, color_filter, color_intensity
    )
    xform1 = top_transform or {}
    xform2 = bottom_transform or {}

    xs = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    ys = np.linspace(1.0, 0.0, h, dtype=np.float32)[:, None]
    aspect = w / max(1, h)
    leak_dist2 = ((xs - 0.05) * aspect) ** 2 + (ys - 0.94) ** 2
    leak_pattern = np.exp(-leak_dist2 * 4.2)[..., None] * np.array([0.98, 0.50, 0.16], dtype=np.float32)

    vig_d = np.sqrt(((xs - 0.5) * aspect) ** 2 + (ys - 0.5) ** 2) / math.hypot(0.5 * aspect, 0.5)
    vignette = (1.0 - 0.18 * (np.clip(vig_d, 0.0, 1.0) ** 2.0))[..., None].astype(np.float32)

    # Sparse delicate 1px analog dust specks
    rng = np.random.default_rng(42)
    n_dust = 10
    dust_x = rng.uniform(0.0, w, size=n_dust)
    dust_y = rng.uniform(0.0, h, size=n_dust)
    dust_vx = rng.uniform(-14.0, 18.0, size=n_dust)
    dust_vy = rng.uniform(18.0, 38.0, size=n_dust)

    cmd: list[str] = [
        ffmpeg_bin,
        "-y",
        "-hide_banner",
        "-loglevel",
        "warning",
        "-threads",
        str(get_safe_ffmpeg_threads()),
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{w}x{h}",
        "-r",
        str(fps),
        "-i",
        "pipe:0",
    ]
    has_audio = bool(audio_path and Path(audio_path).is_file())
    if has_audio:
        a_path = Path(audio_path)
        ap = probe_media(a_path)
        m_start = max(0.0, float(music_start_sec))
        if ap.duration_sec > 0.2 and m_start >= ap.duration_sec - 0.1:
            m_start = max(0.0, ap.duration_sec - min(dur, ap.duration_sec * 0.5))

        need_loop = bool(ap.duration_sec > 0.2 and (ap.duration_sec - m_start) < dur - 0.05)
        if need_loop:
            cmd.extend(["-stream_loop", "-1", "-i", str(a_path)])
            trim_filter = f"atrim=start={m_start:.4f},asetpts=PTS-STARTPTS,atrim=0:{dur:.4f},asetpts=PTS-STARTPTS"
        else:
            if m_start > 0.005:
                cmd.extend(["-ss", f"{m_start:.4f}"])
            cmd.extend(["-t", f"{dur + 0.1:.4f}", "-i", str(a_path)])
            trim_filter = f"atrim=0:{dur:.4f},asetpts=PTS-STARTPTS"

        fade_in_d = min(0.08, dur * 0.05)
        fade_out_d = min(0.50, dur * 0.2)
        fade_out_st = max(0.0, dur - fade_out_d)
        cmd.extend(
            [
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-af",
                f"{trim_filter},afade=t=in:st=0:d={fade_in_d:.3f},afade=t=out:st={fade_out_st:.3f}:d={fade_out_d:.3f},volume={max(0.0, min(2.0, music_volume)):.3f}",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-ar",
                "48000",
                "-ac",
                "2",
            ]
        )
    else:
        cmd.extend(["-map", "0:v:0", "-an"])

    cmd.extend(
        [
            "-t",
            f"{dur:.4f}",
            "-c:v",
            "libx264",
            "-preset",
            "superfast",
            "-crf",
            "21",
            "-profile:v",
            "main",
            "-level",
            "4.1",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(out_file),
        ]
    )

    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        creationflags=flags,
        shell=False,
    )
    ProcessRegistry.register(proc)
    stderr_lines: list[str] = []

    def _drain_stderr() -> None:
        if proc.stderr is None:
            return
        try:
            for raw in proc.stderr:
                stderr_lines.append(raw.decode("utf-8", errors="replace").rstrip())
        except Exception:
            pass

    t_err = threading.Thread(target=_drain_stderr, daemon=True)
    t_err.start()

    px_scale = max(0.5, h / 1280.0)

    try:
        assert proc.stdin is not None
        for f in range(total_frames):
            t_sec = f / fps
            st = evaluate_dual_photo_frame(timeline, t_sec)

            src_buf = photo1_src if st["activePhoto"] == 1.0 else photo2_src
            xf_active = xform1 if st["activePhoto"] == 1.0 else xform2
            frame = _sample_fullscreen_affine(
                src_buf,
                w,
                h,
                xf_active,
                st["scale"],
                st["offsetX"],
                st["offsetY"],
            )

            if st["motionBlurY"] > 0.00015:
                v_sig = max(0.35, st["motionBlurY"] * float(h) * 0.65)
                ky = int(max(3, (round(v_sig * 2.4) // 2) * 2 + 1))
                frame = cv2.GaussianBlur(frame, (1, ky), sigmaX=0.0, sigmaY=v_sig, borderType=cv2.BORDER_REPLICATE)

            frame *= vignette

            # Sparse crisp 1px floating dust
            for idx_d in range(n_dust):
                cx_d = int((dust_x[idx_d] + dust_vx[idx_d] * t_sec) % w)
                cy_d = int((dust_y[idx_d] + dust_vy[idx_d] * t_sec) % h)
                frame[cy_d, cx_d] = frame[cy_d, cx_d] * 0.86 + 0.14

            # MANDATORY FINAL PASS: Black Flash & Fade applied LAST after LUT/vignette/dust
            frame *= (1.0 - max(0.0, min(0.85, st["blackFlashAlpha"])))
            frame *= max(0.0, min(1.0, st["fadeAlpha"]))

            out_u8 = np.clip(frame * 255.0, 0.0, 255.0).astype(np.uint8)
            proc.stdin.write(out_u8.tobytes())

            if progress_cb and (f % 15 == 0 or f == total_frames - 1):
                pct = 8.0 + ((f + 1) / total_frames) * 86.0
                progress_cb(pct, f"Đang render FFmpeg PC 2 Ảnh ({pct:.0f}%)...")

        proc.stdin.close()
        rc = proc.wait(timeout=120)
        t_err.join(timeout=2.0)
        if rc != 0:
            raise RuntimeError("FFmpeg render 2 Ảnh lỗi: " + " | ".join(stderr_lines[-5:]))
    finally:
        ProcessRegistry.unregister(proc)
        if proc.stdin and not proc.stdin.closed:
            try:
                proc.stdin.close()
            except Exception:
                pass
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()

    if progress_cb:
        progress_cb(100.0, f"Hoàn tất xuất MP4 2 Ảnh Giật Mờ: {out_file.name}")
    return out_file
