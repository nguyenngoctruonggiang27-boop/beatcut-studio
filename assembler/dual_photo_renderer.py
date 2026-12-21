"""CPU-only, low-RAM FFmpeg renderer for '2 Ảnh Giật Mờ' calibrated to reference 0890e4c8."""

from __future__ import annotations

import collections
import json
import math
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable, Literal

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

from assembler.encoder import select_video_encoder, windows_encoder_creationflags
from assembler.lut_generator import get_lut_cube_path
from bootstrap.ffmpeg_utils import (
    ACTIVE_FFMPEG_JOBS,
    ACTIVE_FFMPEG_LOCK,
    FFmpegCancelledError,
    ProcessRegistry,
    find_ffmpeg,
    get_safe_ffmpeg_threads,
    kill_process_tree,
    probe_media,
)
from bootstrap.safe_fs import ensure_dir
from core.models import ColorFilterId


DualQuality = Literal["1080p60", "720p30"]
PulseStrength = Literal["light", "medium", "strong"]
TransitionStyle = Literal["double_flash", "soft_blur", "none"]
Photo1MotionStrength = Literal["subtle", "medium", "strong"]


def _lerp(a: float, b: float, u: float) -> float:
    return a + (b - a) * u


def _smooth01(x: float) -> float:
    u = max(0.0, min(1.0, float(x)))
    return u * u * (3.0 - 2.0 * u)


def _out_cubic(x: float) -> float:
    t = max(0.0, min(1.0, float(x)))
    return 1.0 - (1.0 - t) ** 3


def _out_quart(x: float) -> float:
    t = max(0.0, min(1.0, float(x)))
    return 1.0 - (1.0 - t) ** 4


def ease_out_capcut(u: float) -> float:
    """CapCut 'Ra chậm dần' (Ease-Out) curve: fast start at keyframe, smooth deceleration."""
    x = max(0.0, min(1.0, float(u)))
    return 1.0 - (1.0 - x) ** 2.4


def ease_out_smooth_capcut(u: float) -> float:
    """Calm organic Ease-Out Cubic Bezier (0.22, 0.88, 0.36, 1.0) matching natural editor keyframes."""
    target = max(0.0, min(1.0, float(u)))
    if target <= 0.0:
        return 0.0
    if target >= 1.0:
        return 1.0
    p1x, p1y, p2x, p2y = 0.22, 0.88, 0.36, 1.0
    t = target
    for _ in range(5):
        inv = 1.0 - t
        bx = 3.0 * inv * inv * t * p1x + 3.0 * inv * t * t * p2x + t * t * t
        dbx = 3.0 * inv * inv * p1x + 6.0 * inv * t * (p2x - p1x) + 3.0 * t * t * (1.0 - p2x)
        if abs(dbx) < 1e-5:
            break
        t = max(0.0, min(1.0, t - (bx - target) / dbx))
    inv = 1.0 - t
    by = 3.0 * inv * inv * t * p1y + 3.0 * inv * t * t * p2y + t * t * t
    return max(0.0, min(1.0, by))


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


def detect_pure_kick_times(mono: np.ndarray, sample_rate: int, min_spacing_sec: float = 0.26) -> list[float]:
    """Python parity of beatChoreographer.ts detectPureKickTimes (narrowband 38-110Hz + 3 gates, NO synthetic fill)."""
    if len(mono) < 512:
        return []
    sr = max(8000, int(sample_rate))
    decim = max(1, sr // 16000)
    if decim > 1:
        out_len = len(mono) // decim
        work = np.mean(mono[: out_len * decim].reshape(out_len, decim), axis=1).astype(np.float32)
        eff_sr = sr / decim
    else:
        work = mono.astype(np.float32, copy=False)
        eff_sr = float(sr)

    dur = len(work) / eff_sr
    if dur < 0.2:
        return []

    hp_k = _biquad_filter(work, int(round(eff_sr)), "highpass", 38.0)
    lp_k1 = _biquad_filter(hp_k, int(round(eff_sr)), "lowpass", 110.0)
    kick_band = _biquad_filter(lp_k1, int(round(eff_sr)), "lowpass", 110.0)

    hp_m = _biquad_filter(work, int(round(eff_sr)), "highpass", 300.0)
    mid_band = _biquad_filter(hp_m, int(round(eff_sr)), "lowpass", min(3500.0, eff_sr * 0.42))

    hop_len = max(64, int(round(0.010 * eff_sr)))
    win30 = max(hop_len, int(round(0.030 * eff_sr)))
    win40 = max(hop_len, int(round(0.040 * eff_sr)))
    hop_dt = hop_len / eff_sr
    n_frames = max(4, (len(work) - win40) // hop_len + 1)

    kick_rms = np.zeros(n_frames, dtype=np.float32)
    kick_rms40 = np.zeros(n_frames, dtype=np.float32)
    mid_rms40 = np.zeros(n_frames, dtype=np.float32)
    for f in range(n_frames):
        s0 = f * hop_len
        e30 = min(len(work), s0 + win30)
        e40 = min(len(work), s0 + win40)
        kick_rms[f] = float(np.sqrt(np.mean(kick_band[s0:e30] ** 2)))
        kick_rms40[f] = float(np.sqrt(np.mean(kick_band[s0:e40] ** 2)))
        mid_rms40[f] = float(np.sqrt(np.mean(mid_band[s0:e40] ** 2)))

    kick_flux = np.zeros(n_frames, dtype=np.float32)
    for f in range(2, n_frames):
        prev = min(kick_rms[f - 1], kick_rms[f - 2])
        kick_flux[f] = max(0.0, float(kick_rms[f] - prev))

    p95_kick = float(np.percentile(kick_rms, 95))
    p95_flux = float(np.percentile(kick_flux, 95))
    if p95_kick < 0.025 or p95_flux <= 1e-6:
        return []
    global_floor = max(0.025, 0.28 * p95_kick)
    win_half = max(12, int(round(0.60 / hop_dt)))

    kicks: list[float] = []
    scores: list[float] = []
    for f in range(3, n_frames - 1):
        t = f * hop_dt
        if t < 0.05 or t > dur - 0.05:
            continue
        if kick_flux[f] < kick_flux[f - 1] or kick_flux[f] <= kick_flux[f + 1]:
            continue
        if kick_rms[f] < global_floor:
            continue
        if kick_rms40[f] < 0.25 * mid_rms40[f]:
            continue
        base_pre = min(kick_rms[f - 1], kick_rms[f - 2], kick_rms[f - 3])
        if kick_rms[f] - base_pre < 0.14 * kick_rms[f]:
            continue
        a = max(0, f - win_half)
        b = min(n_frames, f + win_half + 1)
        seg_f = kick_flux[a:b]
        mean = float(np.mean(seg_f))
        std = float(np.std(seg_f))
        thresh = max(0.06 * p95_flux, mean + 1.35 * std)
        if kick_flux[f] <= thresh:
            continue
        tr = round(t, 3)
        if not kicks or tr - kicks[-1] >= min_spacing_sec:
            kicks.append(tr)
            scores.append(float(kick_flux[f]))
        elif kick_flux[f] > scores[-1]:
            kicks[-1] = tr
            scores[-1] = float(kick_flux[f])
    return kicks


def analyze_beats_and_drop_audio(audio_path: str | Path, max_duration_sec: float = 20.0) -> tuple[list[float], float]:
    """40-150Hz bass-kick onset detector matching beatChoreographer.ts."""
    ffmpeg = find_ffmpeg()
    sr = 16000
    dur_lim = min(60.0, max(1.0, float(max_duration_sec)))
    proc = subprocess.run(
        [
            ffmpeg,
            "-hide_banner",
            "-nostdin",
            "-loglevel",
            "error",
            "-t",
            f"{dur_lim:.3f}",
            "-i",
            str(audio_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(sr),
            "-f",
            "f32le",
            "pipe:1",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        shell=False,
        creationflags=windows_encoder_creationflags(),
        timeout=60,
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


def _cubic_bezier_snap(x: float) -> float:
    """CapCut snappy Cubic Bezier (0.16, 1.0, 0.3, 1.0)."""
    target = max(0.0, min(1.0, float(x)))
    if target <= 0.0:
        return 0.0
    if target >= 1.0:
        return 1.0
    p1x, p2x = 0.16, 0.30
    u = target
    for _ in range(5):
        inv = 1.0 - u
        bx = 3.0 * inv * inv * u * p1x + 3.0 * inv * u * u * p2x + u * u * u
        dbx = 3.0 * inv * inv * p1x + 6.0 * inv * u * (p2x - p1x) + 3.0 * u * u * (1.0 - p2x)
        if abs(dbx) < 1e-5:
            break
        u = max(0.0, min(1.0, u - (bx - target) / dbx))
    inv = 1.0 - u
    return max(0.0, min(1.0, 1.0 - inv * inv * inv))


def _load_reference_blueprint_defaults() -> dict[str, float]:
    bp_path = Path(__file__).resolve().parent.parent / "web-hw" / "src" / "engine" / "referenceBlueprint.json"
    defaults: dict[str, float] = {
        "introFadeSec": 0.65,
        "introBlur": 0.018,
        "photo1DriftX": 0.014,
        "photo1DriftY": 0.0118,
        "exposurePeakAlpha": 0.187,
        "exposureDecayExp": 1.65,
    }
    try:
        if bp_path.is_file():
            raw = json.loads(bp_path.read_text(encoding="utf-8")).get("calibratedDefaults", {})
            if isinstance(raw, dict):
                for k in list(defaults.keys()):
                    if isinstance(raw.get(k), (int, float)):
                        defaults[k] = float(raw[k])
    except Exception:
        pass
    defaults["introFadeSec"] = min(0.75, max(0.50, defaults["introFadeSec"]))
    defaults["introBlur"] = min(0.022, max(0.015, defaults["introBlur"]))
    defaults["photo1DriftX"] = min(0.016, max(0.008, defaults["photo1DriftX"]))
    defaults["photo1DriftY"] = min(0.016, max(0.007, defaults["photo1DriftY"]))
    defaults["exposurePeakAlpha"] = min(0.22, max(0.16, defaults["exposurePeakAlpha"]))
    defaults["exposureDecayExp"] = min(2.0, max(1.3, defaults["exposureDecayExp"]))
    return defaults


_BP = _load_reference_blueprint_defaults()
_BASE_DRIFT_X = _BP["photo1DriftX"]
_BASE_DRIFT_Y = _BP["photo1DriftY"]
_INTRO_FADE_SEC = _BP["introFadeSec"]
_INTRO_BLUR_AMP = _BP["introBlur"]
_BASE_EXPOSURE_PEAK = _BP["exposurePeakAlpha"]
_EXPOSURE_DECAY_EXP = _BP["exposureDecayExp"]

_PHOTO1_PLUS_PATTERN: tuple[tuple[float, float], ...] = (
    (0.0, 0.0),
    (-_BASE_DRIFT_X, 0.0),
    (0.0, 0.0),
    (_BASE_DRIFT_X, 0.0),
    (0.0, 0.0),
    (0.0, _BASE_DRIFT_Y),
    (0.0, 0.0),
    (0.0, -_BASE_DRIFT_Y),
)


def pick_music_keyframes(
    raw_beats: list[float],
    drop_time: float,
    clip_duration_sec: float,
    onset_env: np.ndarray | None = None,
    frame_dt: float = 0.02,
    window_offset_sec: float = 0.0,
    beat_density: str = "1x",
) -> dict[str, Any]:
    """Python parity of beatChoreographer.ts pickMusicKeyframes (anti-half-tempo 0.36-0.56s + equal Photo 1/2 density)."""
    dur = max(1.0, float(clip_duration_sec))
    cut_t = round(max(0.4, min(dur - 0.3, float(drop_time))), 3)
    sorted_raw = sorted(float(b) for b in raw_beats)

    base_period = 0.46
    if onset_env is not None and len(onset_env) > 40 and frame_dt > 0.005:
        s0 = max(0, int(window_offset_sec / frame_dt))
        s1 = min(len(onset_env), int(math.ceil((window_offset_sec + dur) / frame_dt)))
        use_s0, use_s1 = (s0, s1) if (s1 - s0 >= int(round(2.5 / frame_dt))) else (0, len(onset_env))
        seg = onset_env[use_s0:use_s1]
        min_lag = max(4, int(round(60.0 / 175.0 / frame_dt)))
        max_lag = min(len(seg) - 4, int(round(60.0 / 65.0 / frame_dt)))
        best_sc = -1e9
        for lag in range(min_lag, max_lag + 1):
            base_c = float(np.mean(seg[:-lag] * seg[lag:]))
            cand_p = lag * frame_dt
            cand_bpm = 60.0 / cand_p
            prior = 0.80 + 0.20 * math.exp(-0.5 * ((cand_bpm - 128.0) / 36.0) ** 2)
            sc = base_c * prior
            if sc > best_sc:
                best_sc = sc
                base_period = cand_p
    elif len(sorted_raw) >= 2:
        ivs = [sorted_raw[i] - sorted_raw[i - 1] for i in range(1, len(sorted_raw)) if 0.22 <= sorted_raw[i] - sorted_raw[i - 1] <= 1.25]
        if ivs:
            best_p, best_v = ivs[0], -1
            for p in ivs:
                votes = sum(1 for q in ivs if abs(p - q) <= 0.04)
                if votes > best_v:
                    best_v, best_p = votes, p
            base_period = best_p

    while base_period > 0.62:
        base_period *= 0.5
    while base_period < 0.38:
        base_period *= 2.0
    base_period = max(0.38, min(0.56, base_period))
    bpm = int(round(60.0 / base_period))

    step = (
        max(0.20, base_period * 0.5)
        if beat_density == "2x"
        else (min(1.10, base_period * 2.0) if beat_density == "0.5x" else base_period)
    )
    min_gap = 0.17 if beat_density == "2x" else (0.60 if beat_density == "0.5x" else 0.30)
    max_gap = 0.34 if beat_density == "2x" else (1.15 if beat_density == "0.5x" else 0.60)
    snap_win = min(0.11, step * 0.26)

    peaks: list[tuple[float, float]] = []
    if onset_env is not None and len(onset_env) > 10 and frame_dt > 0.005:
        w0 = max(1, int(window_offset_sec / frame_dt))
        w1 = min(len(onset_env) - 2, int(math.ceil((window_offset_sec + dur) / frame_dt)))
        wh = max(6, int(round(0.38 / frame_dt)))
        cut_gi = int(round((window_offset_sec + cut_t) / frame_dt))
        p1_max = float(np.max(onset_env[w0:cut_gi])) if cut_gi > w0 else 1e-5
        p2_max = float(np.max(onset_env[cut_gi:w1 + 1])) if w1 >= cut_gi else 1e-5
        p1_max, p2_max = max(p1_max, 1e-5), max(p2_max, 1e-5)
        min_sep = 0.16 if beat_density == "2x" else 0.24
        for f in range(w0, w1 + 1):
            if onset_env[f] < onset_env[f - 1] or onset_env[f] <= onset_env[f + 1]:
                continue
            t_rel = round(f * frame_dt - window_offset_sec, 3)
            if t_rel < 0.12 or t_rel > dur - 0.10:
                continue
            l_mean = float(np.mean(onset_env[max(w0, f - wh) : min(w1, f + wh) + 1]))
            thresh = max(0.03 * p1_max, l_mean * 1.10) if t_rel < cut_t else max(0.06 * p2_max, l_mean * 1.22)
            if onset_env[f] <= thresh:
                continue
            if not peaks or t_rel - peaks[-1][0] >= min_sep:
                peaks.append((t_rel, float(onset_env[f])))
            elif onset_env[f] > peaks[-1][1]:
                peaks[-1] = (t_rel, float(onset_env[f]))

    for rb in sorted_raw:
        if 0.12 <= rb <= dur - 0.10 and not any(abs(pt[0] - rb) <= 0.065 for pt in peaks):
            peaks.append((rb, 0.5))
    peaks.sort(key=lambda x: x[0])

    def _pick_snap(target_s: float, lo_b: float, hi_b: float) -> float:
        best_t, best_sc = target_s, -1.0
        for pt, st in peaks:
            if lo_b <= pt <= hi_b:
                d = abs(pt - target_s)
                if d <= snap_win:
                    sc = st * (1.0 - 0.5 * (d / max(0.01, snap_win)))
                    if sc > best_sc:
                        best_sc, best_t = sc, pt
        return round(max(lo_b, min(hi_b, best_t)), 3)

    p2_beats = [cut_t]
    prev = cut_t
    while prev + step <= dur - 0.10:
        lo_b = prev + min_gap
        hi_b = min(dur - 0.10, prev + max_gap)
        if lo_b > hi_b:
            break
        chosen = _pick_snap(prev + step, lo_b, hi_b)
        p2_beats.append(chosen)
        prev = chosen

    p1_rev: list[float] = []
    nxt = cut_t
    while nxt - step >= max(0.18, min_gap * 0.8):
        lo_b = max(0.16, nxt - max_gap)
        hi_b = nxt - min_gap
        if hi_b < lo_b:
            break
        chosen = _pick_snap(nxt - step, lo_b, hi_b)
        p1_rev.append(chosen)
        nxt = chosen
    p1_keys = [0.0, *reversed(p1_rev), cut_t]
    motion_step = max(0.75, min(1.08, step * 2.0))
    m_rev: list[float] = []
    cur_m = cut_t - motion_step
    while cur_m >= 0.42:
        m_rev.append(round(cur_m, 3))
        cur_m -= motion_step
    motion_grid = [0.0, *reversed(m_rev), cut_t]
    beats = [*[t for t in p1_keys if 0.55 <= t < cut_t - 0.05], *p2_beats]
    return {
        "bpm": bpm,
        "beatPeriodSec": round(step, 4),
        "photo1KeyTimes": p1_keys,
        "motionGridTimes": motion_grid,
        "photo2BeatTimes": p2_beats,
        "beatTimes": beats,
    }


def build_bpm_beat_grid(
    raw_beats: list[float],
    drop_time: float,
    clip_duration_sec: float,
    bass_flux_env: np.ndarray | None = None,
    frame_dt: float = 0.02,
    window_offset_sec: float = 0.0,
    beat_density: str = "1x",
) -> dict[str, Any]:
    return pick_music_keyframes(
        raw_beats, drop_time, clip_duration_sec, bass_flux_env, frame_dt, window_offset_sec, beat_density
    )


def build_dual_photo_timeline(
    duration_sec: float,
    drop_time: float,
    beat_times: list[float],
    photo1_key_times: list[float] | None = None,
    photo2_beat_times: list[float] | None = None,
    bpm: float | None = None,
    pulse_strength: PulseStrength = "medium",
    flash_intensity: float = 1.0,
    photo2_keep_original_color: bool = True,
    photo2_smooth_tilt: bool = True,
    vignette_enabled: bool = True,
    transition_style: TransitionStyle = "double_flash",
    motion_grid_times: list[float] | None = None,
    kick_times: list[float] | None = None,
    photo1_motion_strength: Photo1MotionStrength = "medium",
    recipe: dict[str, Any] | None = None,
) -> dict[str, Any]:
    dur = max(1.0, float(duration_sec))
    cut_t = round(max(0.4, min(dur - 0.3, float(drop_time))), 3)
    eff_bpm = float(bpm) if (bpm and 65 <= bpm <= 175) else 130.0
    flash_val = max(0.0, min(2.5, float(flash_intensity)))
    p1_strength: Photo1MotionStrength = (
        photo1_motion_strength if photo1_motion_strength in ("subtle", "medium", "strong") else "medium"
    )
    p1_mult = 0.65 if p1_strength == "subtle" else (1.35 if p1_strength == "strong" else 1.0)

    eff_transition = transition_style
    eff_p2_orig = bool(photo2_keep_original_color)
    eff_vignette = bool(vignette_enabled)
    amp_x_override: float | None = None
    if isinstance(recipe, dict):
        mp = recipe.get("motionParams") or {}
        if isinstance(mp, dict) and mp.get("photo1DriftAmp") is not None:
            amp_x_override = max(0.0, min(0.016, float(mp["photo1DriftAmp"])))
        if recipe.get("transitionStyle") in ("double_flash", "soft_blur", "none"):
            eff_transition = recipe["transitionStyle"]
        if "photo2Filter" in recipe:
            eff_p2_orig = recipe["photo2Filter"] == "original"
        ov = recipe.get("overlays") or {}
        if isinstance(ov, dict) and "vignette" in ov:
            eff_vignette = bool(vignette_enabled) and bool(ov["vignette"])

    fallback = None
    motion_src = motion_grid_times if (motion_grid_times and len(motion_grid_times) >= 2) else photo1_key_times
    if not motion_src or len(motion_src) < 2 or not photo2_beat_times:
        fallback = pick_music_keyframes(beat_times, cut_t, dur)

    if motion_grid_times and len(motion_grid_times) >= 2:
        p1_raw = motion_grid_times
    elif photo1_key_times and len(photo1_key_times) >= 2:
        p1_raw = photo1_key_times
    else:
        p1_raw = fallback["motionGridTimes"]
    p2_raw = photo2_beat_times if (photo2_beat_times and len(photo2_beat_times) >= 1) else fallback["photo2BeatTimes"]

    p1_times = sorted({round(max(0.0, min(cut_t, float(t))), 3) for t in p1_raw})
    if p1_times[0] != 0.0:
        p1_times.insert(0, 0.0)
    if p1_times[-1] != cut_t:
        p1_times.append(cut_t)

    p2_times = sorted({round(max(cut_t, float(t)), 3) for t in p2_raw if cut_t - 0.005 <= float(t) <= dur - 0.08})
    if not p2_times or abs(p2_times[0] - cut_t) > 0.05:
        p2_times.insert(0, cut_t)
    else:
        p2_times[0] = cut_t

    p1_kfs = []
    for i, t in enumerate(p1_times):
        ux, uy = _PHOTO1_PLUS_PATTERN[i % len(_PHOTO1_PLUS_PATTERN)]
        if amp_x_override is not None:
            sx = (amp_x_override if ux > 0 else (-amp_x_override if ux < 0 else 0.0))
            sy = (amp_x_override * 0.85 if uy > 0 else (-amp_x_override * 0.85 if uy < 0 else 0.0))
        else:
            sx = max(-0.016, min(0.016, ux * p1_mult))
            sy = max(-0.015, min(0.015, uy * p1_mult))
        p1_kfs.append({"timeSec": t, "offsetX": sx, "offsetY": sy, "scale": 1.14})

    if kick_times is not None:
        clean_kicks = sorted({round(float(k), 3) for k in kick_times if 0.0 <= float(k) <= dur})
    else:
        clean_kicks = sorted({round(float(x), 3) for x in [*[t for t in p1_times if 0.55 <= t < cut_t - 0.04], *p2_times]})

    res = {
        "durationSec": dur,
        "dropTime": cut_t,
        "bpm": eff_bpm,
        "pulseStrength": pulse_strength,
        "flashIntensity": flash_val,
        "photo2KeepOriginalColor": eff_p2_orig,
        "photo2SmoothTilt": bool(photo2_smooth_tilt),
        "vignetteEnabled": eff_vignette,
        "transitionStyle": eff_transition if eff_transition in ("double_flash", "soft_blur", "none") else "double_flash",
        "photo1MotionStrength": p1_strength,
        "photo1Keyframes": p1_kfs,
        "photo1FlashTimes": clean_kicks,
        "photo2BeatTimes": p2_times,
        "kickTimes": clean_kicks,
    }
    if isinstance(recipe, dict):
        res["recipe"] = recipe
    return res


def evaluate_double_flash_transition(
    t_sec: float,
    drop_time: float,
    style: TransitionStyle = "double_flash",
) -> dict[str, float]:
    """Python parity of TypeScript evaluateDoubleFlashTransition."""
    dt = float(t_sec) - float(drop_time)
    if style == "none":
        return {
            "photoMix": 1.0 if dt >= 0.0 else 0.0,
            "blurAmount": 0.0,
            "bloomGain": 0.0,
            "darkDip": 0.0,
            "rgbSplit": 0.0,
            "zoomPulse": 0.0,
        }

    if style == "soft_blur":
        photo_mix = 0.0 if dt <= -0.02 else (1.0 if dt >= 0.02 else _smooth01((dt + 0.02) / 0.04))
        if dt < -0.14 or dt >= 0.36:
            return {
                "photoMix": 1.0 if dt >= 0.0 else 0.0,
                "blurAmount": 0.0,
                "bloomGain": 0.0,
                "darkDip": 0.0,
                "rgbSplit": 0.0,
                "zoomPulse": 0.0,
            }
        if dt < 0.0:
            u = _smooth01((dt + 0.14) / 0.14)
            return {
                "photoMix": photo_mix,
                "blurAmount": 0.020 * u,
                "bloomGain": 0.06 * u,
                "darkDip": 0.16 * u,
                "rgbSplit": 0.0022 * u,
                "zoomPulse": 0.03 * u,
            }
        q = 1.0 - _out_cubic(dt / 0.36)
        return {
            "photoMix": photo_mix,
            "blurAmount": 0.022 * q,
            "bloomGain": 0.08 * q,
            "darkDip": 0.0,
            "rgbSplit": 0.0022 * q,
            "zoomPulse": 0.03 * q,
        }

    if dt < -0.20 or dt >= 0.36:
        return {
            "photoMix": 1.0 if dt >= 0.0 else 0.0,
            "blurAmount": 0.0,
            "bloomGain": 0.0,
            "darkDip": 0.0,
            "rgbSplit": 0.0,
            "zoomPulse": 0.0,
        }

    photo_mix = 0.0 if dt <= -0.02 else (1.0 if dt >= 0.02 else _smooth01((dt + 0.02) / 0.04))
    if dt < -0.14:
        dark_dip = (
            0.58 * _out_cubic((dt + 0.20) / 0.02)
            if dt < -0.18
            else _lerp(0.58, 0.10, _out_cubic((dt + 0.18) / 0.04))
        )
        return {
            "photoMix": photo_mix,
            "blurAmount": _lerp(0.0, 0.008, _smooth01((dt + 0.20) / 0.06)),
            "bloomGain": 0.0,
            "darkDip": dark_dip,
            "rgbSplit": 0.0,
            "zoomPulse": 0.0,
        }

    if dt < 0.0:
        dark_dip = 0.0
        if dt < -0.07:
            dark_dip = _lerp(0.10, 0.22, _smooth01((dt + 0.14) / 0.07))
        elif dt < -0.02:
            dark_dip = _lerp(0.22, 0.0, _smooth01((dt + 0.07) / 0.05))
        if dt < -0.02:
            u = _smooth01((dt + 0.14) / 0.12)
            bloom_g = _lerp(0.0, 0.14, _smooth01((dt + 0.04) / 0.02)) if dt > -0.04 else 0.0
            return {
                "photoMix": photo_mix,
                "blurAmount": _lerp(0.008, 0.028, u),
                "bloomGain": bloom_g,
                "darkDip": dark_dip,
                "rgbSplit": _lerp(0.0, 0.0034, u),
                "zoomPulse": _lerp(0.0, 0.05, u),
            }
        u = _smooth01((dt + 0.02) / 0.02)
        return {
            "photoMix": photo_mix,
            "blurAmount": _lerp(0.028, 0.032, u),
            "bloomGain": _lerp(0.14, 0.32, u),
            "darkDip": 0.0,
            "rgbSplit": _lerp(0.0034, 0.0042, u),
            "zoomPulse": _lerp(0.05, 0.06, u),
        }

    if dt < 0.05:
        u = _smooth01(dt / 0.05)
        return {
            "photoMix": photo_mix,
            "blurAmount": _lerp(0.032, 0.029, u),
            "bloomGain": _lerp(0.32, 0.28, u),
            "darkDip": 0.0,
            "rgbSplit": _lerp(0.0042, 0.0036, u),
            "zoomPulse": _lerp(0.06, 0.052, u),
        }

    if dt < 0.13:
        u = _out_cubic((dt - 0.05) / 0.08)
        return {
            "photoMix": photo_mix,
            "blurAmount": _lerp(0.029, 0.0065, u),
            "bloomGain": _lerp(0.28, 0.035, u),
            "darkDip": 0.0,
            "rgbSplit": _lerp(0.0036, 0.0007, u),
            "zoomPulse": _lerp(0.052, 0.010, u),
        }

    if dt < 0.23:
        if dt < 0.18:
            u = _smooth01((dt - 0.13) / 0.05)
            return {
                "photoMix": photo_mix,
                "blurAmount": _lerp(0.0065, 0.019, u),
                "bloomGain": _lerp(0.035, 0.19, u),
                "darkDip": 0.0,
                "rgbSplit": _lerp(0.0007, 0.0022, u),
                "zoomPulse": _lerp(0.010, 0.026, u),
            }
        u = _smooth01((dt - 0.18) / 0.05)
        return {
            "photoMix": photo_mix,
            "blurAmount": _lerp(0.019, 0.013, u),
            "bloomGain": _lerp(0.19, 0.12, u),
            "darkDip": 0.0,
            "rgbSplit": _lerp(0.0022, 0.0014, u),
            "zoomPulse": _lerp(0.026, 0.016, u),
        }

    q = 1.0 - _out_cubic((dt - 0.23) / 0.13)
    return {
        "photoMix": photo_mix,
        "blurAmount": 0.013 * q,
        "bloomGain": 0.12 * q,
        "darkDip": 0.0,
        "rgbSplit": 0.0014 * q,
        "zoomPulse": 0.016 * q,
    }


def _estimate_kick_period(kick_times: list[float], bpm: float) -> float:
    gaps = [kick_times[i] - kick_times[i - 1] for i in range(1, len(kick_times)) if 0.24 <= kick_times[i] - kick_times[i - 1] <= 1.20]
    if gaps:
        gaps.sort()
        return max(0.32, min(0.65, gaps[len(gaps) // 2]))
    return max(0.38, min(0.56, 60.0 / max(65.0, min(175.0, float(bpm)))))


def _compute_kick_black_overlay(kick_times: list[float], t: float, bpm: float, peak_alpha: float) -> float:
    if peak_alpha <= 0.001 or not kick_times or t < kick_times[0]:
        return 0.0
    beat_period = _estimate_kick_period(kick_times, bpm)
    active_idx = -1
    for i, kt in enumerate(kick_times):
        if kt <= t:
            active_idx = i
        else:
            break
    if active_idx < 0:
        return 0.0
    k0 = kick_times[active_idx]
    if k0 < 0.55:
        return 0.0
    gap = (kick_times[active_idx + 1] - k0) if active_idx < len(kick_times) - 1 else float("inf")
    fade_dur = gap if gap <= 1.55 * beat_period else beat_period
    elapsed = t - k0
    if elapsed < 0.0 or elapsed > fade_dur:
        return 0.0
    u = max(0.0, min(1.0, elapsed / max(1e-4, fade_dur)))
    return peak_alpha * ((1.0 - u) ** _EXPOSURE_DECAY_EXP)


def evaluate_dual_photo_frame(timeline: dict[str, Any], t_sec: float) -> dict[str, Any]:
    """Exact Python match of v4 keyframeTimeline.ts evaluateDualPhotoFrame."""
    dur = max(1.0, float(timeline["durationSec"]))
    t = max(0.0, min(dur, float(t_sec)))
    cut_t = float(timeline["dropTime"])
    recipe = timeline.get("recipe")
    flash_scale = float(timeline.get("flashIntensity", 1.0))
    base_peak = float((recipe or {}).get("motionParams", {}).get("exposurePulseAmp", _BASE_EXPOSURE_PEAK)) if isinstance(recipe, dict) else _BASE_EXPOSURE_PEAK
    peak_alpha = max(0.0, min(0.40, base_peak * flash_scale))
    vignette_enabled = bool(timeline.get("vignetteEnabled", True))
    blur_angle = 0.42

    t_style: TransitionStyle = timeline.get("transitionStyle", "double_flash")
    tr = evaluate_double_flash_transition(t, cut_t, t_style)
    dt_rel = t - cut_t

    kicks = timeline.get("kickTimes", timeline.get("photo1FlashTimes", []))
    overlay_alpha = _compute_kick_black_overlay(kicks, t, float(timeline["bpm"]), peak_alpha)
    if t_style == "double_flash" and -0.02 <= dt_rel < 0.36:
        mask = 0.0 if dt_rel < 0.24 else _smooth01((dt_rel - 0.24) / 0.12)
        overlay_alpha *= mask

    photo2_filtered = not timeline.get("photo2KeepOriginalColor", True)

    bw_amount = 0.0
    light_leak = 0.0
    if isinstance(recipe, dict):
        arch = recipe.get("archetypeId", "radial_rgb_drop")
        ov = recipe.get("overlays") or {}
        if arch == "bw_drop_reveal":
            bw_amount = 1.0 if t < cut_t else (1.0 - _smooth01(dt_rel / 0.18))
            if ov.get("lightLeakIntro"):
                light_leak = 0.4 * (1.0 - abs(dt_rel) / 0.3) if abs(dt_rel) < 0.3 else 0.0
        elif arch == "stutter_bass":
            bw_amount = 1.0 if t < cut_t else (1.0 - _smooth01(dt_rel / 0.10))
        elif ov.get("bwReveal"):
            bw_amount = 1.0 if t < cut_t else (1.0 - _smooth01(dt_rel / 0.18))
        if arch == "chill_intro" or (ov.get("lightLeakIntro") and arch != "bw_drop_reveal"):
            intro_l = (0.85 * _smooth01(t / 0.12) * (1.0 - _smooth01((t - 0.25) / 0.95))) if t < 1.2 else 0.0
            drop_l = (0.35 * (1.0 - abs(dt_rel) / 0.35)) if abs(dt_rel) < 0.35 else 0.0
            light_leak = intro_l + drop_l

    if t < cut_t:
        is_chill = isinstance(recipe, dict) and recipe.get("archetypeId") == "chill_intro"
        i_dur = 0.8 if is_chill else _INTRO_FADE_SEC
        i_blur_amp = 0.022 if is_chill else _INTRO_BLUR_AMP
        intro_u = _out_cubic(t / i_dur) if t < i_dur else 1.0
        fade_alpha = intro_u
        intro_blur = i_blur_amp * (1.0 - intro_u) if t < i_dur else 0.0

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
            u = ease_out_smooth_capcut((t - a["timeSec"]) / span)
            offset_x = a["offsetX"] + (b["offsetX"] - a["offsetX"]) * u
            offset_y = a["offsetY"] + (b["offsetY"] - a["offsetY"]) * u

        return {
            "activePhoto": 1,
            "applyPhoto1Filter": True,
            "photo2Filtered": photo2_filtered,
            "photoMix": tr["photoMix"],
            "vignetteEnabled": vignette_enabled,
            "offsetX": offset_x,
            "offsetY": offset_y,
            "visualZoom": 1.0,
            "scale": 1.14 + tr["zoomPulse"],
            "rotationRad": 0.0,
            "blurAmount": max(intro_blur, tr["blurAmount"]),
            "blurAngle": blur_angle,
            "rgbSplit": tr["rgbSplit"],
            "bloomGain": tr["bloomGain"],
            "darkDip": tr["darkDip"],
            "blackFlashAlpha": overlay_alpha,
            "fadeAlpha": fade_alpha,
            "bwAmount": bw_amount,
            "lightLeak": light_leak,
            "timeSec": t,
        }

    dt_drop = t - cut_t
    safe_base_scale = 1.08
    t2 = max(0.001, dur - cut_t)
    p = max(0.0, min(1.0, dt_drop / t2))
    mp = (recipe.get("motionParams") or {}) if isinstance(recipe, dict) else {}
    z_start = float(mp.get("photo2ZoomStart", 1.10))
    z_end = float(mp.get("photo2ZoomEnd", 1.00))
    t_start = float(mp.get("photo2TiltStartDeg", 2.0))
    t_end = float(mp.get("photo2TiltEndDeg", -2.0))
    visual_zoom = z_start + (z_end - z_start) * p
    rot_deg = t_start + (t_end - t_start) * p

    scale = safe_base_scale * (visual_zoom + tr["zoomPulse"])
    rotation_rad = math.radians(rot_deg) if timeline.get("photo2SmoothTilt", True) else 0.0

    strength = timeline["pulseStrength"]
    lift_y = float(mp["midBeatLiftY"]) if "midBeatLiftY" in mp else (0.0035 if strength == "light" else (0.0078 if strength == "strong" else 0.0052))
    kick_period = _estimate_kick_period(kicks, float(timeline["bpm"]))
    p2_kicks = [k for k in kicks if k >= cut_t - 0.02]
    offset_y = 0.0
    if len(p2_kicks) >= 1:
        a, b = -1.0, -1.0
        for i in range(len(p2_kicks) - 1):
            k0, k1 = p2_kicks[i], p2_kicks[i + 1]
            if k0 <= t <= k1 and (k1 - k0) <= 1.55 * kick_period:
                a, b = k0, k1
                break
        if a < 0.0 and len(p2_kicks) >= 2:
            last = p2_kicks[-1]
            if t >= last and (dur - last) <= 1.55 * kick_period and dur > last + 0.15:
                a, b = last, min(dur, last + kick_period)
        if a >= 0.0 and b > a + 1e-4 and a <= t <= b:
            u = max(0.0, min(1.0, (t - a) / (b - a)))
            if u < 0.5:
                local = u / 0.5
                offset_y = lift_y * (0.65 * ease_out_capcut(local) + 0.35 * local)
            else:
                local = (u - 0.5) / 0.5
                offset_y = lift_y * (1.0 - ease_out_capcut(local))

    rem = dur - t
    fade_alpha = _out_cubic(rem / 0.55) if rem < 0.55 else 1.0
    outro_blur = 0.016 * (1.0 - max(0.0, min(1.0, rem / 0.55))) if rem < 0.55 else 0.0

    return {
        "activePhoto": 2,
        "applyPhoto1Filter": photo2_filtered,
        "photo2Filtered": photo2_filtered,
        "photoMix": tr["photoMix"],
        "vignetteEnabled": vignette_enabled,
        "offsetX": 0.0,
        "offsetY": offset_y,
        "visualZoom": visual_zoom,
        "scale": scale,
        "rotationRad": rotation_rad,
        "blurAmount": max(tr["blurAmount"], outro_blur),
        "blurAngle": blur_angle,
        "rgbSplit": tr["rgbSplit"],
        "bloomGain": tr["bloomGain"],
        "darkDip": tr["darkDip"],
        "blackFlashAlpha": overlay_alpha,
        "fadeAlpha": fade_alpha,
        "bwAmount": bw_amount,
        "lightLeak": light_leak,
        "timeSec": t,
    }


def _prerender_caption_cue(cue: dict[str, Any], w: int, h: int) -> tuple[float, float, np.ndarray, np.ndarray]:
    """Pre-render 2-line CapCut caption cue once to normalized RGB & Alpha arrays."""
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    font_path = None
    for cand in (r"C:\Windows\Fonts\segoeui.ttf", r"C:\Windows\Fonts\arial.ttf"):
        if os.path.isfile(cand):
            font_path = cand
            break
    f1_sz = max(18, int(round(0.036 * h)))
    f2_sz = max(15, int(round(0.88 * f1_sz)))
    try:
        font1 = ImageFont.truetype(font_path, f1_sz) if font_path else ImageFont.load_default()
        font2 = ImageFont.truetype(font_path, f2_sz) if font_path else ImageFont.load_default()
    except Exception:
        font1 = font2 = ImageFont.load_default()

    l1 = str(cue.get("line1", "")).strip()
    l2 = str(cue.get("line2", "")).strip()
    y1 = int(round(0.72 * h))
    y2 = int(round(y1 + 1.3 * f1_sz))
    if l1:
        draw.text((w * 0.5, y1), l1, font=font1, fill=(255, 255, 255, 235), anchor="ms")
    if l2:
        draw.text((w * 0.5, y2), l2, font=font2, fill=(255, 255, 255, 235), anchor="ms")
    arr = np.asarray(img, dtype=np.float32) / 255.0
    rgb = arr[..., :3]
    alpha = arr[..., 3:4]
    return float(cue.get("start", 0.0)), float(cue.get("end", 0.0)), rgb, alpha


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
    rotation_rad: float = 0.0,
) -> np.ndarray:
    """Match GLSL v2 PhotoMotionRenderer aspect-corrected rotation + cover math bit-for-bit."""
    ih, iw = graded_src.shape[:2]
    frame_aspect = w / max(1.0, float(h))
    img_aspect = iw / max(1.0, float(ih))
    cover_x = frame_aspect / img_aspect if img_aspect > frame_aspect else 1.0
    cover_y = 1.0 if img_aspect > frame_aspect else img_aspect / frame_aspect

    z = max(1.0, float(xform.get("zoom", 1.0))) * max(1.06, float(scale_total))
    max_total_x = max(0.0, 0.498 * (z / cover_x) - 0.5)
    max_total_y = max(0.0, 0.498 * (z / cover_y) - 0.5)
    max_user_x = max(0.0, max_total_x - 0.036)
    max_user_y = max(0.0, max_total_y - 0.024)

    ux = max(-max_user_x, min(max_user_x, float(xform.get("panX", 0.0))))
    uy = max(-max_user_y, min(max_user_y, float(xform.get("panY", 0.0))))
    tx = max(-max_total_x, min(max_total_x, ux + offset_x))
    ty = max(-max_total_y, min(max_total_y, uy - offset_y))

    c = math.cos(rotation_rad)
    s = math.sin(rotation_rad)
    sx = (iw - 1) * cover_x / z
    sy = (ih - 1) * cover_y / z

    a00 = sx * c / max(1.0, float(w))
    a01 = -sx * s / (frame_aspect * max(1.0, float(h)))
    a10 = sy * frame_aspect * s / max(1.0, float(w))
    a11 = sy * c / max(1.0, float(h))
    a02 = (iw - 1) * (0.5 - tx * cover_x / z) - a00 * (0.5 * w) - a01 * (0.5 * h)
    a12 = (ih - 1) * (0.5 - ty * cover_y / z) - a10 * (0.5 * w) - a11 * (0.5 * h)

    m_inv = np.array([[a00, a01, a02], [a10, a11, a12]], dtype=np.float32)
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
    elif preset == "film_cool":
        soft = np.clip(luma + (rgb - luma) * 0.88, 0.0, 1.0)
        soft = np.clip((soft - 0.5) * 1.04 + 0.49, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(soft[..., 0], 0.020, 0.462, 0.905),
                _quad_curve(soft[..., 1], 0.028, 0.496, 0.935),
                _quad_curve(soft[..., 2], 0.048, 0.534, 0.960),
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
    duration_sec: float = 20.0,
    beat_times: list[float] | None = None,
    photo1_key_times: list[float] | None = None,
    photo2_beat_times: list[float] | None = None,
    motion_grid_times: list[float] | None = None,
    kick_times: list[float] | None = None,
    bpm: float | None = None,
    drop_time: float = 6.0,
    pulse_strength: PulseStrength = "medium",
    flash_intensity: float = 1.0,
    photo2_keep_original_color: bool = True,
    photo2_smooth_tilt: bool = True,
    vignette_enabled: bool = True,
    transition_style: TransitionStyle = "double_flash",
    quality: DualQuality = "720p30",
    color_filter: ColorFilterId = "film_vintage_sharp",
    color_intensity: float = 0.85,
    music_volume: float = 1.0,
    music_start_sec: float = 0.0,
    photo1_motion_strength: Photo1MotionStrength = "medium",
    recipe: dict[str, Any] | None = None,
    captions: list[dict[str, Any]] | None = None,
    progress_cb: Callable[[float, str], None] | None = None,
    watchdog_sec: float = 15.0,
    cancel_event: threading.Event | None = None,
    job_id: str | None = None,
) -> Path:
    """Render calibrated 9:16 Dual-Photo Split Blur-Pulse MP4 via local FFmpeg pipe."""
    ffmpeg_bin = find_ffmpeg()
    out_file = Path(output_path)
    ensure_dir(out_file.parent)

    is_1080 = quality == "1080p60"
    w, h = (1080, 1920) if is_1080 else (720, 1280)
    fps = 60 if is_1080 else 30
    dur = min(60.0, max(1.0, float(duration_sec)))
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
        motion_grid_times=motion_grid_times,
        kick_times=kick_times,
        bpm=bpm,
        pulse_strength=pulse_strength,
        flash_intensity=flash_intensity,
        photo2_keep_original_color=photo2_keep_original_color,
        photo2_smooth_tilt=photo2_smooth_tilt,
        vignette_enabled=vignette_enabled,
        transition_style=transition_style,
        photo1_motion_strength=photo1_motion_strength,
        recipe=recipe,
    )
    if isinstance(recipe, dict) and "photo2Filter" in recipe:
        photo2_keep_original_color = recipe["photo2Filter"] == "original"

    if progress_cb:
        progress_cb(5.0, f"Đang chuẩn bị ảnh & bộ lọc {w}x{h} ({fps}fps)...")

    photo1_src = _prepare_graded_fullscreen_source(
        Path(top_image_path), w, h, color_filter, color_intensity
    )
    bot_eff_path = Path(bottom_image_path) if (bottom_image_path and Path(bottom_image_path).is_file()) else Path(top_image_path)
    bot_filter = "none" if photo2_keep_original_color else color_filter
    photo2_src = _prepare_graded_fullscreen_source(
        bot_eff_path, w, h, bot_filter, color_intensity
    )
    xform1 = top_transform or {}
    xform2 = bottom_transform or {}

    xs = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    ys = np.linspace(1.0, 0.0, h, dtype=np.float32)[:, None]
    aspect = w / max(1, h)
    leak_dist2 = ((xs - 0.05) * aspect) ** 2 + (ys - 0.94) ** 2
    leak_pattern = np.exp(-leak_dist2 * 4.2)[..., None] * np.array([0.98, 0.50, 0.16], dtype=np.float32)

    # Rule 5: Global Soft Dark Vignette matching GLSL smoothstep(0.45, 0.82, vigDist) across BOTH Photo 1 & 2
    vig_dist = np.sqrt(((xs - 0.5) * 1.15) ** 2 + ((ys - 0.5) * 1.05) ** 2)
    vt = np.clip((vig_dist - 0.45) / (0.82 - 0.45), 0.0, 1.0)
    vig_mask = vt * vt * (3.0 - 2.0 * vt)
    vignette = (1.0 - 0.36 * vig_mask)[..., None].astype(np.float32)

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
        "-nostdin",
        "-loglevel",
        "warning",
        "-progress",
        "pipe:1",
        "-nostats",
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
        else:
            cmd.extend(["-i", str(a_path)])
        trim_filter = f"aresample=48000,atrim=start={m_start:.6f}:duration={dur:.6f},asetpts=PTS-STARTPTS"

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

    _, enc_args = select_video_encoder("production", include_movflags=True)
    cmd.extend(
        [
            "-t",
            f"{dur:.4f}",
            *enc_args,
            str(out_file),
        ]
    )

    flags = windows_encoder_creationflags()
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=flags,
        shell=False,
    )
    ProcessRegistry.register(proc)
    if job_id:
        with ACTIVE_FFMPEG_LOCK:
            ACTIVE_FFMPEG_JOBS[job_id] = proc

    stderr_ring: collections.deque[str] = collections.deque(maxlen=30)
    stderr_lock = threading.Lock()
    prog_lock = threading.Lock()
    last_progress_mono = time.monotonic()
    last_out_time_us = -1

    def _drain_stderr() -> None:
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

    def _drain_progress() -> None:
        nonlocal last_progress_mono, last_out_time_us
        if proc.stdout is None:
            return
        try:
            for raw in iter(proc.stdout.readline, b""):
                line = raw.decode("utf-8", errors="replace").strip()
                if not line or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                if key in ("out_time_us", "out_time_ms"):
                    try:
                        us = int(val.strip())
                    except ValueError:
                        continue
                    with prog_lock:
                        if us > last_out_time_us:
                            last_out_time_us = us
                            last_progress_mono = time.monotonic()
                elif key == "progress" and val.strip() == "end":
                    with prog_lock:
                        last_progress_mono = time.monotonic()
        except Exception:
            pass

    t_err = threading.Thread(target=_drain_stderr, daemon=True)
    t_out = threading.Thread(target=_drain_progress, daemon=True)
    t_err.start()
    t_out.start()

    px_scale = max(0.5, h / 1280.0)
    grain_rng = np.random.default_rng(1337)
    yy_n, xx_n = np.mgrid[0:h, 0:w].astype(np.float32)
    px_n = xx_n / float(max(1, w))
    py_n = yy_n / float(max(1, h))
    dvx = (px_n + 0.05) * 1.0
    dvy = (py_n + 0.05) * 0.75
    leak_spatial = (np.exp(-(dvx * dvx + dvy * dvy) * 3.2) + 0.55 * np.exp(-(px_n * px_n) * 18.0))[..., None]
    leak_orange = np.array([1.0, 0.45, 0.12], dtype=np.float32)[None, None, :]
    prerendered_caps = [_prerender_caption_cue(c, w, h) for c in (captions or []) if c.get("line1")]

    try:
        assert proc.stdin is not None
        for f in range(total_frames):
            if cancel_event is not None and cancel_event.is_set():
                raise FFmpegCancelledError("Đã hủy quá trình render 2 Ảnh.")
            if watchdog_sec > 0.0:
                with prog_lock:
                    idle_sec = time.monotonic() - last_progress_mono
                if idle_sec > watchdog_sec:
                    kill_process_tree(proc)
                    t_err.join(timeout=1.5)
                    t_out.join(timeout=1.5)
                    with stderr_lock:
                        tail5 = "\n".join(list(stderr_ring)[-5:])
                    raise TimeoutError(
                        f"FFmpeg render 2 Ảnh đứng yên quá {int(watchdog_sec)} giây."
                        + (f"\n{tail5}" if tail5 else "")
                    )
            t_sec = f / fps
            st = evaluate_dual_photo_frame(timeline, t_sec)

            mix_w = float(st.get("photoMix", 0.0 if st["activePhoto"] == 1 else 1.0))
            if mix_w < 0.999:
                f1 = _sample_fullscreen_affine(
                    photo1_src, w, h, xform1, st["scale"], st["offsetX"], st["offsetY"], st["rotationRad"]
                )
            if mix_w > 0.001:
                f2 = _sample_fullscreen_affine(
                    photo2_src, w, h, xform2, st["scale"], st["offsetX"], st["offsetY"], st["rotationRad"]
                )
            if mix_w <= 0.001:
                frame = f1
            elif mix_w >= 0.999:
                frame = f2
            else:
                frame = f1 * (1.0 - mix_w) + f2 * mix_w

            # Blend subtle radial RGB split BEFORE/WITH 75% Gaussian + 25% Radial blur to avoid rainbow fringing
            rgb_sp = max(0.0, min(0.008, float(st.get("rgbSplit", 0.0))))
            if rgb_sp > 0.0002:
                m_r = cv2.getRotationMatrix2D((w * 0.5, h * 0.5), 0.0, 1.0 + rgb_sp * 0.7)
                m_b = cv2.getRotationMatrix2D((w * 0.5, h * 0.5), 0.0, max(0.90, 1.0 - rgb_sp * 0.7))
                frame = np.stack(
                    [
                        cv2.warpAffine(frame[..., 0], m_r, (w, h), borderMode=cv2.BORDER_REPLICATE),
                        frame[..., 1],
                        cv2.warpAffine(frame[..., 2], m_b, (w, h), borderMode=cv2.BORDER_REPLICATE),
                    ],
                    axis=-1,
                )

            blur_amt = float(st.get("blurAmount", 0.0))
            if blur_amt > 0.00025:
                sigma_px = max(0.6, blur_amt * w * 0.36)
                g_blur = cv2.GaussianBlur(frame, (0, 0), sigmaX=sigma_px, sigmaY=sigma_px)
                z_step = 1.0 + blur_amt * 1.1
                m_rad = cv2.getRotationMatrix2D((w * 0.5, h * 0.5), 0.0, z_step)
                r_blur = cv2.warpAffine(g_blur, m_rad, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
                frame = g_blur * 0.75 + r_blur * 0.25

            if st.get("applyPhoto1Filter", True) and mix_w < 0.5:
                for idx_d in range(n_dust):
                    cx_d = int((dust_x[idx_d] + dust_vx[idx_d] * t_sec) % w)
                    cy_d = int((dust_y[idx_d] + dust_vy[idx_d] * t_sec) % h)
                    frame[cy_d, cx_d] = frame[cy_d, cx_d] * 0.86 + 0.14

            # Smooth film B&W Reveal (before bloom)
            bw_amt = float(st.get("bwAmount", 0.0))
            if bw_amt > 0.001:
                lum_bw = (0.2126 * frame[..., 0] + 0.7152 * frame[..., 1] + 0.0722 * frame[..., 2])[..., None]
                bw_rgb = np.clip((lum_bw - 0.5) * 1.12 + 0.5, 0.0, 1.0)
                frame = frame * (1.0 - bw_amt) + bw_rgb * bw_amt

            bloom_g = float(st.get("bloomGain", 0.0))
            if bloom_g > 0.0005:
                lum_b = 0.2126 * frame[..., 0] + 0.7152 * frame[..., 1] + 0.0722 * frame[..., 2]
                bloom_tint = np.array([1.04, 0.99, 0.96], dtype=np.float32)
                frame = frame + frame * bloom_tint * min(0.55, bloom_g) * (0.45 + 0.55 * lum_b[..., None])

            # Rule 5: Global Soft Dark Vignette applied to BOTH Photo 1 & Photo 2
            if st.get("vignetteEnabled", True):
                frame = frame * vignette

            # Warm Orange Film Burn Light Leak (Screen blend)
            leak_amt = float(st.get("lightLeak", 0.0))
            if leak_amt > 0.001:
                pulse_l = 0.85 + 0.15 * math.sin(t_sec * 2.3)
                lc = np.clip(leak_orange * leak_amt * leak_spatial * pulse_l, 0.0, 1.0)
                frame = 1.0 - (1.0 - frame) * (1.0 - lc)

            # Optical Exposure Dip (highlight-preserving curve) + Double-Flash blink darkDip
            ev = max(0.0, min(0.45, float(st["blackFlashAlpha"])))
            if ev > 0.0005:
                exposed = frame * (1.0 - ev * 0.62)
                exposed = np.power(np.maximum(exposed, 1e-4), 1.0 + ev * 0.55)
                frame = frame * 0.08 + exposed * 0.92

            dip = max(0.0, min(0.85, float(st.get("darkDip", 0.0))))
            if dip > 0.0005:
                frame *= (1.0 - dip)

            # Subtle animated Micro Film Grain (0.018 midtone-weighted)
            lum_g = 0.2126 * frame[..., 0] + 0.7152 * frame[..., 1] + 0.0722 * frame[..., 2]
            grain = (grain_rng.random((h, w), dtype=np.float32) - 0.5) * 0.018 * (0.35 + 2.6 * lum_g * (1.0 - lum_g))
            frame = np.clip(frame + grain[..., None], 0.0, 1.0)

            for cs, ce, c_rgb, c_alpha in prerendered_caps:
                if cs <= t_sec <= ce:
                    c_a = _smooth01((t_sec - cs) / 0.22) * _smooth01((ce - t_sec) / 0.18)
                    if c_a > 0.005:
                        eff_a = c_alpha * c_a
                        frame = frame * (1.0 - eff_a) + c_rgb * eff_a
                    break

            frame *= max(0.0, min(1.0, st["fadeAlpha"]))

            out_u8 = np.clip(frame * 255.0, 0.0, 255.0).astype(np.uint8)
            try:
                proc.stdin.write(out_u8.tobytes())
            except (BrokenPipeError, OSError):
                break

            if progress_cb and (f % 15 == 0 or f == total_frames - 1):
                pct = 8.0 + ((f + 1) / total_frames) * 86.0
                progress_cb(min(98.0, pct), f"Đang render FFmpeg PC 2 Ảnh ({min(98.0, pct):.0f}%)...")

        try:
            proc.stdin.close()
        except Exception:
            pass

        wait_start = time.monotonic()
        while proc.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                kill_process_tree(proc)
                t_err.join(timeout=1.5)
                t_out.join(timeout=1.5)
                raise FFmpegCancelledError("Đã hủy quá trình render 2 Ảnh.")
            now = time.monotonic()
            with prog_lock:
                idle_sec = now - last_progress_mono
            if watchdog_sec > 0.0 and idle_sec > watchdog_sec:
                kill_process_tree(proc)
                t_err.join(timeout=1.5)
                t_out.join(timeout=1.5)
                with stderr_lock:
                    tail5 = "\n".join(list(stderr_ring)[-5:])
                raise TimeoutError(
                    f"FFmpeg render 2 Ảnh đứng yên quá {int(watchdog_sec)} giây khi đóng gói."
                    + (f"\n{tail5}" if tail5 else "")
                )
            if (now - wait_start) > 120.0:
                kill_process_tree(proc)
                t_err.join(timeout=1.5)
                t_out.join(timeout=1.5)
                with stderr_lock:
                    tail5 = "\n".join(list(stderr_ring)[-5:])
                raise TimeoutError(
                    "FFmpeg render 2 Ảnh vượt quá 120 giây chờ hoàn tất."
                    + (f"\n{tail5}" if tail5 else "")
                )
            time.sleep(0.15)

        rc = proc.wait(timeout=3.0)
        t_err.join(timeout=2.0)
        t_out.join(timeout=2.0)
        with stderr_lock:
            stderr_lines = list(stderr_ring)
        if cancel_event is not None and cancel_event.is_set():
            raise FFmpegCancelledError("Đã hủy quá trình render 2 Ảnh.")
        if rc != 0:
            tail = "\n".join(stderr_lines[-15:])
            raise RuntimeError(f"FFmpeg render 2 Ảnh lỗi (mã {rc}):\n{tail}" if tail else f"FFmpeg render 2 Ảnh lỗi (mã {rc}).")
        if not out_file.is_file() or out_file.stat().st_size <= 0:
            tail = "\n".join(stderr_lines[-10:])
            raise RuntimeError(f"File MP4 2 Ảnh đầu ra trống hoặc chưa được tạo.{(' ' + tail) if tail else ''}")
    finally:
        if job_id:
            with ACTIVE_FFMPEG_LOCK:
                ACTIVE_FFMPEG_JOBS.pop(job_id, None)
        if proc.stdin and not proc.stdin.closed:
            try:
                proc.stdin.close()
            except Exception:
                pass
        kill_process_tree(proc)

    if progress_cb:
        progress_cb(100.0, f"Hoàn tất xuất MP4 2 Ảnh Giật Mờ: {out_file.name}")
    return out_file
