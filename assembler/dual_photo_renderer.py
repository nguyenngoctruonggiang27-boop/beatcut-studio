"""CPU-only, low-RAM FFmpeg renderer for '2 Ảnh Giật Mờ' (5-layer Split-Screen Blur-Pulse)."""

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


def _out_cubic(x: float) -> float:
    t = max(0.0, min(1.0, float(x)))
    return 1.0 - (1.0 - t) ** 3


def compute_blur_pulse_state(
    t_sec: float,
    duration_sec: float,
    beat_times: list[float],
    drop_time: float,
) -> dict[str, float]:
    """Deterministic Python match of beatChoreographer.ts computeBlurPulseState."""
    dur = max(1.0, float(duration_sec))
    t = max(0.0, min(dur, float(t_sec)))

    fade_in = 1.0 - _out_cubic(t / 1.0) if t < 1.0 else 0.0
    rem = dur - t
    fade_out = 1.0 - _out_cubic(rem / 1.0) if rem < 1.0 else 0.0
    fade_blur = max(fade_in, fade_out)
    fade_dark = max(0.0, min(1.0, max(fade_in * 0.85, fade_out * 0.90)))

    pulse_amount = 0.0
    pulse_win = 0.15
    for b in reversed(beat_times):
        dt = t - float(b)
        if 0.0 <= dt <= pulse_win:
            p = dt / pulse_win
            pulse_amount = p / 0.2 if p < 0.2 else 1.0 - _out_cubic((p - 0.2) / 0.8)
            break

    pre_drop_dip = 0.0
    dt_to_drop = float(drop_time) - t
    if 0.0 < dt_to_drop <= 0.12:
        pre_drop_dip = 1.0 - dt_to_drop / 0.12

    drop_amount = 0.0
    dt_after = t - float(drop_time)
    if 0.0 <= dt_after <= 0.22:
        p = dt_after / 0.22
        drop_amount = p / 0.12 if p < 0.12 else 1.0 - _out_cubic((p - 0.12) / 0.88)

    intro_leak = math.sin(max(0.0, min(1.0, t / 1.4)) * math.pi) * 0.55 if t < 1.4 else 0.0
    drop_leak = (
        math.sin(max(0.0, min(1.0, dt_after / 0.65)) * math.pi) * 0.85
        if 0.0 <= dt_after <= 0.65
        else 0.0
    )
    breath_leak = 0.18 + 0.1 * math.sin(t * 1.4)
    light_leak_boost = max(0.0, min(1.0, breath_leak + intro_leak + drop_leak))

    return {
        "fadeDark": fade_dark,
        "fadeBlur": fade_blur,
        "pulseAmount": pulse_amount,
        "preDropDip": pre_drop_dip,
        "dropAmount": drop_amount,
        "lightLeakBoost": light_leak_boost,
        "timeSec": t,
    }


def _load_slot_image(
    path: Path,
    slot_w: int,
    slot_h: int,
    pan_x: float,
    pan_y: float,
    zoom: float,
) -> np.ndarray:
    """Load RGB image with EXIF orientation, cover-fit + 1.06x overscan + pan/zoom."""
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        iw, ih = im.size
        src = np.asarray(im, dtype=np.uint8)

    slot_aspect = slot_w / max(1, slot_h)
    img_aspect = iw / max(1, ih)
    cover_x = slot_aspect / img_aspect if img_aspect > slot_aspect else 1.0
    cover_y = 1.0 if img_aspect > slot_aspect else img_aspect / slot_aspect

    z = max(1.0, float(zoom)) * 1.06
    px = max(-0.45, min(0.45, float(pan_x)))
    py = max(-0.45, min(0.45, float(pan_y)))

    # Map normalized slot coordinates (0..1) -> source pixel coordinates
    gx = np.linspace(0.0, 1.0, slot_w, dtype=np.float32)
    gy = np.linspace(0.0, 1.0, slot_h, dtype=np.float32)
    u = 0.5 + (gx - 0.5) * (cover_x / z) - px
    v = 0.5 + (gy - 0.5) * (cover_y / z) - py
    u = np.clip(u, 0.002, 0.998) * (iw - 1)
    v = np.clip(v, 0.002, 0.998) * (ih - 1)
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
        # Apply exact generated 33x33x33 LUT using fast trilinear sampling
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
            # .cube R fastest, G mid, B slowest -> (B, G, R, 3)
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
            c000 = lut[b0, g0, r0]
            c100 = lut[b0, g0, r1]
            c010 = lut[b0, g1, r0]
            c110 = lut[b0, g1, r1]
            c001 = lut[b1, g0, r0]
            c101 = lut[b1, g0, r1]
            c011 = lut[b1, g1, r0]
            c111 = lut[b1, g1, r1]
            c00 = c000 * (1 - fr) + c100 * fr
            c10 = c010 * (1 - fr) + c110 * fr
            c01 = c001 * (1 - fr) + c101 * fr
            c11 = c011 * (1 - fr) + c111 * fr
            c0 = c00 * (1 - fg) + c10 * fg
            c1 = c01 * (1 - fg) + c11 * fg
            return np.clip(c0 * (1 - fb) + c1 * fb, 0.0, 1.0)

    luma = (0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2])[..., None]
    if preset == "film_vintage_sharp":
        crisp = np.clip(luma + (rgb - luma) * 1.06, 0.0, 1.0)
        crisp = np.clip((crisp - 0.5) * 1.18 + 0.505, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(crisp[..., 0], 0.030, 0.525, 0.985),
                _quad_curve(crisp[..., 1], 0.022, 0.502, 0.962),
                _quad_curve(crisp[..., 2], 0.028, 0.468, 0.915),
            ],
            axis=-1,
        )
    elif preset == "ig_dark_pink":
        c = np.clip((luma + (rgb - luma) * 0.90 - 0.5) * 1.12 + 0.47, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(c[..., 0], 0.04, 0.52, 0.97),
                _quad_curve(c[..., 1], 0.025, 0.48, 0.945),
                _quad_curve(c[..., 2], 0.045, 0.515, 0.975),
            ],
            axis=-1,
        )
    elif preset == "ig_moody_rose":
        c = np.clip((luma + (rgb - luma) * 0.94 - 0.5) * 1.22 + 0.44, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(c[..., 0], 0.055, 0.49, 0.96),
                _quad_curve(c[..., 1], 0.02, 0.42, 0.90),
                _quad_curve(c[..., 2], 0.05, 0.475, 0.95),
            ],
            axis=-1,
        )
    else:  # dark_moody
        c = np.clip(luma + (rgb - luma) * 0.80, 0.0, 1.0)
        graded = np.stack(
            [
                _quad_curve(c[..., 0], 0.06, 0.47, 0.94),
                _quad_curve(c[..., 1], 0.05, 0.46, 0.92),
                _quad_curve(c[..., 2], 0.05, 0.45, 0.90),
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
    top_img = _load_slot_image(
        top_path, w, half_h,
        top_xform.get("panX", 0.0), top_xform.get("panY", 0.0), top_xform.get("zoom", 1.0)
    )
    bot_img = _load_slot_image(
        bot_path, w, h - half_h,
        bot_xform.get("panX", 0.0), bot_xform.get("panY", 0.0), bot_xform.get("zoom", 1.0)
    )
    canvas = np.empty((h, w, 3), dtype=np.float32)
    canvas[:half_h] = top_img
    canvas[half_h:] = bot_img

    # Soft ~6px feathered horizontal seam around half_h
    seam_r = 4
    y0 = max(0, half_h - seam_r)
    y1 = min(h, half_h + seam_r)
    if y1 > y0:
        t_vals = np.linspace(0.0, 1.0, y1 - y0, dtype=np.float32)[:, None, None]
        w_bot = 3 * t_vals * t_vals - 2 * t_vals * t_vals * t_vals
        top_edge = top_img[-1:]
        bot_edge = bot_img[:1]
        canvas[y0:y1] = top_edge * (1.0 - w_bot) + bot_edge * w_bot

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
    quality: DualQuality = "720p30",
    color_filter: ColorFilterId = "film_vintage_sharp",
    color_intensity: float = 0.85,
    music_volume: float = 1.0,
    progress_cb: Callable[[float, str], None] | None = None,
) -> Path:
    """Render 9:16 Dual-Photo Split Blur-Pulse MP4 using local FFmpeg pipe (H.264 yuv420p + AAC stereo)."""
    ffmpeg_bin = find_ffmpeg()
    out_file = Path(output_path)
    ensure_dir(out_file.parent)

    is_1080 = quality == "1080p60"
    w, h = (1080, 1920) if is_1080 else (720, 1280)
    fps = 60 if is_1080 else 30
    dur = min(30.0, max(1.0, float(duration_sec)))
    total_frames = max(fps, int(round(dur * fps)))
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

    # Precompute static Warm Light Leak spatial gradient (top-left) & 4-corner Vignette
    xs = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    ys = np.linspace(1.0, 0.0, h, dtype=np.float32)[:, None]  # top=1.0 matching GL screen space
    aspect = w / max(1, h)
    leak_dist2 = ((xs - 0.06) * aspect) ** 2 + (ys - 0.94) ** 2
    leak_trail2 = ((xs - 0.24) * aspect) ** 2 + (ys - 0.80) ** 2
    leak_core = np.exp(-leak_dist2 * 4.8)
    leak_halo = np.exp(-leak_trail2 * 2.6)
    leak_pattern = (
        leak_core[..., None] * np.array([1.0, 0.54, 0.16], dtype=np.float32)
        + leak_halo[..., None] * np.array([0.95, 0.34, 0.12], dtype=np.float32) * 0.55
    )

    vig_d = np.sqrt(((xs - 0.5) * aspect) ** 2 + (ys - 0.5) ** 2) / math.hypot(0.5 * aspect, 0.5)
    vignette = (1.0 - 0.26 * (np.clip(vig_d, 0.0, 1.0) ** 1.9))[..., None].astype(np.float32)

    # Fixed drifting film dust seeds
    rng = np.random.default_rng(42)
    dust_x = rng.uniform(0.0, w, size=24)
    dust_y = rng.uniform(0.0, h, size=24)
    dust_vx = rng.uniform(-14.0, 18.0, size=24)
    dust_vy = rng.uniform(20.0, 55.0, size=24)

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
    shift_px_max = max(2, int(round(12 * px_scale)))

    try:
        assert proc.stdin is not None
        for f in range(total_frames):
            t_sec = f / fps
            st = compute_blur_pulse_state(t_sec, dur, beats, drop_time)

            elastic_zoom = 1.0 + 0.045 * st["pulseAmount"] + 0.025 * st["dropAmount"]
            if elastic_zoom > 1.001:
                cw = max(2, int(round(w / elastic_zoom)))
                ch = max(2, int(round(h / elastic_zoom)))
                x0 = (w - cw) // 2
                y0 = (h - ch) // 2
                frame = cv2.resize(base[y0 : y0 + ch, x0 : x0 + cw], (w, h), interpolation=cv2.INTER_LINEAR)
            else:
                frame = base.copy()

            iso_sigma = (st["fadeBlur"] * 9.5 + st["pulseAmount"] * 3.8) * px_scale
            if iso_sigma > 0.4:
                k = int(max(3, (round(iso_sigma * 2) // 2) * 2 + 1))
                frame = cv2.GaussianBlur(frame, (k, k), sigmaX=iso_sigma, borderType=cv2.BORDER_REPLICATE)

            drop_amt = st["dropAmount"]
            if drop_amt > 0.01:
                # Diagonal directional smear + RGB chromatic aberration split
                dx = max(1, int(round(shift_px_max * drop_amt * 0.75)))
                dy = max(1, int(round(shift_px_max * drop_amt * 0.65)))
                shifted_p = np.roll(frame, shift=(dy, dx), axis=(0, 1))
                shifted_m = np.roll(frame, shift=(-dy, -dx), axis=(0, 1))
                frame = 0.45 * frame + 0.275 * shifted_p + 0.275 * shifted_m
                ca = max(1, int(round(dx * 0.65)))
                frame[..., 0] = np.roll(frame[..., 0], shift=(ca, ca), axis=(0, 1))
                frame[..., 2] = np.roll(frame[..., 2], shift=(-ca, -ca), axis=(0, 1))

            leak_gain = 0.14 + 0.24 * st["lightLeakBoost"]
            leak_rgb = np.clip(leak_pattern * leak_gain, 0.0, 0.65)
            frame = 1.0 - (1.0 - frame) * (1.0 - leak_rgb)

            # Subtle drifting film dust
            for idx_d in range(len(dust_x)):
                cx_d = int((dust_x[idx_d] + dust_vx[idx_d] * t_sec) % w)
                cy_d = int((dust_y[idx_d] + dust_vy[idx_d] * t_sec) % h)
                if 1 <= cx_d < w - 1 and 1 <= cy_d < h - 1:
                    frame[cy_d - 1 : cy_d + 2, cx_d - 1 : cx_d + 2] = (
                        frame[cy_d - 1 : cy_d + 2, cx_d - 1 : cx_d + 2] * 0.65 + 0.35
                    )

            if st["preDropDip"] > 0.001:
                frame *= 1.0 - 0.62 * st["preDropDip"]
            if drop_amt > 0.001:
                flash = 0.22 * drop_amt
                frame = frame * (1.0 - flash) + np.array([1.0, 0.95, 0.92], dtype=np.float32) * flash
            if st["fadeDark"] > 0.001:
                frame *= 1.0 - 0.92 * st["fadeDark"]

            frame *= vignette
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
