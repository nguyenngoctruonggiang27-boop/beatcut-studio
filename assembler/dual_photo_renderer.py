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


def compute_blur_pulse_state(
    t_sec: float,
    duration_sec: float,
    beat_times: list[float],
    drop_time: float,
    pulse_strength: PulseStrength = "medium",
) -> dict[str, float]:
    """Calibrated Python match of beatChoreographer.ts computeBlurPulseState."""
    dur = max(1.0, float(duration_sec))
    t = max(0.0, min(dur, float(t_sec)))
    mult = 0.62 if pulse_strength == "light" else (1.38 if pulse_strength == "strong" else 1.0)

    fade_in = 1.0 - _out_cubic(t / 1.1) if t < 1.1 else 0.0
    rem = dur - t
    fade_out = 1.0 - _out_cubic(rem / 1.0) if rem < 1.0 else 0.0
    fade_blur = max(0.0, min(1.0, max(fade_in, fade_out)))
    fade_dark = max(0.0, min(1.0, max(fade_in * 0.88, fade_out * 0.92)))

    last_beat_idx = -1
    for i in range(len(beat_times) - 1, -1, -1):
        if float(beat_times[i]) <= t:
            last_beat_idx = i
            break
    dt_beat = t - float(beat_times[last_beat_idx]) if last_beat_idx >= 0 else 99.0

    pulse_amount = 0.0
    if 0.0 <= dt_beat <= 0.165:
        p = dt_beat / 0.165
        raw = p / 0.16 if p < 0.16 else 1.0 - _out_cubic((p - 0.16) / 0.84)
        pulse_amount = min(1.45, raw * mult)

    beat_glow = 0.0
    if 0.0 <= dt_beat <= 0.38:
        p = dt_beat / 0.38
        env = p / 0.10 if p < 0.10 else max(0.0, 1.0 - (p - 0.10) / 0.90) ** 1.65
        beat_glow = max(0.0, min(1.0, env * 0.16 * mult))

    breath_zoom = 1.015 + 0.014 * math.sin(t * 0.95) + 0.028 * min(1.3, pulse_amount)
    sway_x = 0.0028 * math.sin(t * 0.85)
    sway_y = 0.0022 * math.cos(t * 0.72)
    if last_beat_idx >= 0 and dt_beat < 0.34:
        sx = 1.0 if last_beat_idx % 2 == 0 else -1.0
        sy = -1.0 if last_beat_idx % 3 == 0 else 1.0
        env = math.exp(-dt_beat * 11.0) * min(1.3, mult)
        sway_x += sx * 0.0045 * env
        sway_y += sy * 0.0032 * env

    pre_drop_dip = 0.0
    dt_to_drop = float(drop_time) - t
    if 0.0 < dt_to_drop <= 0.14:
        pre_drop_dip = 1.0 - dt_to_drop / 0.14

    drop_amount = 0.0
    drop_flash = 0.0
    dt_after = t - float(drop_time)
    if 0.0 <= dt_after <= 0.42:
        p = dt_after / 0.42
        drop_amount = p / 0.12 if p < 0.12 else 1.0 - _out_cubic((p - 0.12) / 0.88)
        pf = dt_after / 0.36
        if pf <= 1.0:
            drop_flash = pf / 0.12 if pf < 0.12 else max(0.0, 1.0 - (pf - 0.12) / 0.88) ** 1.8

    intro_leak = (1.0 - _out_cubic(t / 1.6)) * 0.65 + 0.25 * math.sin((t / 1.6) * math.pi) if t < 1.6 else 0.0
    drop_leak = math.sin(max(0.0, min(1.0, dt_after / 0.75)) * math.pi) * 0.75 if 0.0 <= dt_after <= 0.75 else 0.0
    ambient_leak = 0.14 + 0.08 * math.sin(t * 1.15)
    light_leak_boost = max(0.0, min(1.0, ambient_leak + intro_leak + drop_leak))

    return {
        "fadeDark": fade_dark,
        "fadeBlur": fade_blur,
        "pulseAmount": pulse_amount,
        "beatGlow": beat_glow,
        "breathZoom": breath_zoom,
        "swayX": sway_x,
        "swayY": sway_y,
        "preDropDip": pre_drop_dip,
        "dropAmount": drop_amount,
        "dropFlash": drop_flash,
        "lightLeakBoost": light_leak_boost,
        "timeSec": t,
    }


def _load_slot_overscan_source(
    path: Path,
    slot_w: int,
    slot_h: int,
    pan_x: float,
    pan_y: float,
    zoom: float,
) -> np.ndarray:
    """Load slot image with cover-fit + pan/zoom at base scale (overscan applied smoothly per frame)."""
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        iw, ih = im.size
        src = np.asarray(im, dtype=np.uint8)

    slot_aspect = slot_w / max(1, slot_h)
    img_aspect = iw / max(1, ih)
    cover_x = slot_aspect / img_aspect if img_aspect > slot_aspect else 1.0
    cover_y = 1.0 if img_aspect > slot_aspect else img_aspect / slot_aspect

    z = max(1.0, float(zoom)) * 1.04
    px = max(-0.45, min(0.45, float(pan_x)))
    py = max(-0.45, min(0.45, float(pan_y)))

    gx = np.linspace(0.0, 1.0, slot_w, dtype=np.float32)
    gy = np.linspace(0.0, 1.0, slot_h, dtype=np.float32)
    u = np.clip(0.5 + (gx - 0.5) * (cover_x / z) - px, 0.002, 0.998) * (iw - 1)
    v = np.clip(0.5 + (gy - 0.5) * (cover_y / z) - py, 0.002, 0.998) * (ih - 1)
    map_x, map_y = np.meshgrid(u, v)
    sampled = cv2.remap(src, map_x, map_y, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return sampled.astype(np.float32) / 255.0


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
    drop_time: float = 6.0,
    pulse_strength: PulseStrength = "medium",
    quality: DualQuality = "720p30",
    color_filter: ColorFilterId = "film_vintage_sharp",
    color_intensity: float = 0.85,
    music_volume: float = 1.0,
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

    if progress_cb:
        progress_cb(5.0, f"Đang chuẩn bị ảnh & bộ lọc {w}x{h} ({fps}fps)...")

    base = _compose_split_base(
        Path(top_image_path),
        Path(bottom_image_path),
        w,
        h,
        top_transform or {},
        bottom_transform or {},
        color_filter,
        color_intensity,
    )

    xs = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    ys = np.linspace(1.0, 0.0, h, dtype=np.float32)[:, None]
    aspect = w / max(1, h)
    leak_dist2 = ((xs - 0.05) * aspect) ** 2 + (ys - 0.94) ** 2
    leak_trail2 = ((xs - 0.26) * aspect) ** 2 + (ys - 0.80) ** 2
    leak_pattern = (
        np.exp(-leak_dist2 * 3.8)[..., None] * np.array([0.98, 0.48, 0.14], dtype=np.float32)
        + np.exp(-leak_trail2 * 2.1)[..., None] * np.array([0.88, 0.30, 0.10], dtype=np.float32) * 0.5
    )

    vig_d = np.sqrt(((xs - 0.5) * aspect) ** 2 + (ys - 0.5) ** 2) / math.hypot(0.5 * aspect, 0.5)
    vignette = (1.0 - 0.24 * (np.clip(vig_d, 0.0, 1.0) ** 1.9))[..., None].astype(np.float32)

    # Fine pin-point 1-2px analog dust specks
    rng = np.random.default_rng(42)
    n_dust = 22
    dust_x = rng.uniform(0.0, w, size=n_dust)
    dust_y = rng.uniform(0.0, h, size=n_dust)
    dust_vx = rng.uniform(-16.0, 20.0, size=n_dust)
    dust_vy = rng.uniform(22.0, 48.0, size=n_dust)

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
        if ap.duration_sec > 0.2 and ap.duration_sec < dur - 0.05:
            cmd.extend(["-stream_loop", "-1"])
        cmd.extend(["-i", str(a_path)])
        fade_d = min(0.8, dur * 0.2)
        fade_st = max(0.0, dur - fade_d)
        cmd.extend(
            [
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-af",
                f"atrim=0:{dur:.4f},asetpts=PTS-STARTPTS,afade=t=out:st={fade_st:.3f}:d={fade_d:.3f},volume={max(0.0, min(2.0, music_volume)):.3f}",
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
    ca_max = max(2, int(round(5.0 * px_scale)))

    try:
        assert proc.stdin is not None
        for f in range(total_frames):
            t_sec = f / fps
            st = compute_blur_pulse_state(t_sec, dur, beats, drop_time, pulse_strength)

            # Continuous breathing zoom + beat micro-sway
            zoom = max(1.005, st["breathZoom"])
            cw = max(2, int(round(w / zoom)))
            ch = max(2, int(round(h / zoom)))
            cx = int(round((w - cw) * 0.5 - st["swayX"] * w))
            cy = int(round((h - ch) * 0.5 - st["swayY"] * h))
            cx = max(0, min(w - cw, cx))
            cy = max(0, min(h - ch, cy))
            frame = cv2.resize(base[cy : cy + ch, cx : cx + cw], (w, h), interpolation=cv2.INTER_LINEAR)

            iso_sigma = (st["fadeBlur"] * 10.5 + st["pulseAmount"] * 5.2) * px_scale
            if iso_sigma > 0.35:
                k = int(max(3, (round(iso_sigma * 2.2) // 2) * 2 + 1))
                frame = cv2.GaussianBlur(frame, (k, k), sigmaX=iso_sigma, borderType=cv2.BORDER_REPLICATE)

            drop_amt = st["dropAmount"]
            if drop_amt > 0.01:
                # Radial zoom blur blend (center anchored, outer rays streak) + refined diagonal RGB split
                r_scales = [1.0 + drop_amt * s for s in (-0.035, -0.018, 0.018, 0.035)]
                acc = frame * 0.28
                for sc in r_scales:
                    if sc >= 1.0:
                        rw, rh = max(2, int(w / sc)), max(2, int(h / sc))
                        rx, ry = (w - rw) // 2, (h - rh) // 2
                        layer = cv2.resize(frame[ry : ry + rh, rx : rx + rw], (w, h), interpolation=cv2.INTER_LINEAR)
                    else:
                        pw, ph = max(2, int(w * sc)), max(2, int(h * sc))
                        pad_x, pad_y = (w - pw) // 2, (h - ph) // 2
                        layer = cv2.resize(frame, (pw, ph), interpolation=cv2.INTER_LINEAR)
                        layer = cv2.copyMakeBorder(layer, pad_y, h - ph - pad_y, pad_x, w - pw - pad_x, cv2.BORDER_REPLICATE)
                    acc += layer * 0.18
                frame = acc
                ca = max(1, int(round(ca_max * drop_amt)))
                frame[..., 0] = np.roll(frame[..., 0], shift=(ca, ca), axis=(0, 1))
                frame[..., 2] = np.roll(frame[..., 2], shift=(-ca, -ca), axis=(0, 1))

            if st["beatGlow"] > 0.001:
                frame = np.clip(frame * (1.0 + st["beatGlow"]), 0.0, 1.0)
            if st["preDropDip"] > 0.001:
                frame *= 1.0 - 0.68 * st["preDropDip"]
            if st["dropFlash"] > 0.001:
                fl = 0.24 * st["dropFlash"]
                frame = frame * (1.0 - fl) + np.array([1.0, 0.93, 0.85], dtype=np.float32) * fl
            if st["fadeDark"] > 0.001:
                frame *= 1.0 - 0.92 * st["fadeDark"]

            leak_gain = 0.05 + 0.24 * st["lightLeakBoost"]
            leak_rgb = np.clip(leak_pattern * leak_gain, 0.0, 0.35)
            frame = 1.0 - (1.0 - frame) * (1.0 - leak_rgb)
            frame *= vignette

            # Crisp 1px pin-point floating dust AFTER blur
            for idx_d in range(n_dust):
                cx_d = int((dust_x[idx_d] + dust_vx[idx_d] * t_sec) % w)
                cy_d = int((dust_y[idx_d] + dust_vy[idx_d] * t_sec) % h)
                frame[cy_d, cx_d] = frame[cy_d, cx_d] * 0.72 + 0.28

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
