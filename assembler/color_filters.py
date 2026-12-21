"""CPU-light FFmpeg Color Grading presets (3D LUT + IG Hồng Tối / Moody Rose / Dark Moody)."""

from __future__ import annotations

from pathlib import Path

from assembler.lut_generator import get_lut_cube_path
from core.models import ColorFilterId

COLOR_FILTER_PRESETS: dict[ColorFilterId, dict[str, str]] = {
    "none": {"id": "none", "label": "Gốc (Không lọc)"},
    "ig_plum_rose_matte": {"id": "ig_plum_rose_matte", "label": "IG Hồng Mận Mờ (Chuẩn mẫu)"},
    "film_vintage_sharp": {"id": "film_vintage_sharp", "label": "Vintage Ấm (Mẫu 1)"},
    "film_cool": {"id": "film_cool", "label": "Phim Lạnh (Mẫu 2)"},
    "ig_dark_pink": {"id": "ig_dark_pink", "label": "IG Hồng Tối (Hot TikTok)"},
    "ig_moody_rose": {"id": "ig_moody_rose", "label": "IG Hồng Tối Đậm (Moody Rose)"},
    "dark_moody": {"id": "dark_moody", "label": "Tối Điện Ảnh (Dark Moody)"},
}


def _escape_ffmpeg_filter_path(path: Path) -> str:
    """Escape path for FFmpeg filter option (handles Windows drive colons and backslashes)."""
    s = path.resolve().as_posix()
    s = s.replace(":", r"\:")
    s = s.replace("'", r"\'")
    return s


def build_color_filter_chain(
    preset: ColorFilterId,
    intensity: float = 0.75,
    *,
    lut_filename: str | None = None,
    fast_single_stream: bool = False,
) -> str:
    """Return single-pass CPU-light FFmpeg video filter chain scaled smoothly by `intensity` (0..1)."""
    a = max(0.0, min(1.0, float(intensity)))
    if (preset == "none" and not lut_filename) or a <= 0.01:
        return ""

    if lut_filename:
        safe_name = lut_filename.replace("\\", "/").replace("'", r"\'").replace(":", r"\:")
        return f"format=gbrp,lut3d=file='{safe_name}':interp=trilinear,vignette=PI/6,format=yuv420p"

    if preset == "ig_plum_rose_matte":
        cube_path = get_lut_cube_path("ig_plum_rose_matte", intensity=a)
        lut_esc = _escape_ffmpeg_filter_path(cube_path)
        if fast_single_stream:
            return f"format=gbrp,lut3d=file='{lut_esc}':interp=trilinear,vignette=PI/6,format=yuv420p"
        haze_opacity = max(0.01, round(0.10 * a, 3))
        return (
            f"format=gbrp,lut3d=file='{lut_esc}':interp=trilinear,"
            "split=2[ig_base][ig_tmp];"
            "[ig_tmp]scale=max(16\\,trunc(iw/4/2)*2):max(16\\,trunc(ih/4/2)*2):flags=fast_bilinear,"
            "gblur=sigma=6,format=gbrp[ig_blur];"
            "[ig_blur][ig_base]scale2ref=flags=fast_bilinear[ig_glow][ig_ref];"
            "[ig_ref]format=gbrp[ig_ref_rgb];"
            "[ig_glow]format=gbrp[ig_glow_rgb];"
            f"[ig_ref_rgb][ig_glow_rgb]blend=all_mode=screen:all_opacity={haze_opacity:.3f},"
            "vignette=PI/6,format=yuv420p"
        )

    if preset == "film_vintage_sharp":
        contrast = 1.0 + 0.03 * a
        sat = 1.0 - 0.10 * a
        r_lo = 0.018 * a
        r_mid = 0.5 + 0.008 * a
        r_hi = 1.0 - 0.075 * a
        g_lo = 0.020 * a
        g_mid = 0.5 - 0.008 * a
        g_hi = 1.0 - 0.125 * a
        b_lo = 0.036 * a
        b_mid = 0.5 - 0.022 * a
        b_hi = 1.0 - 0.195 * a
        return (
            f"eq=brightness={-0.005 * a:.3f}:contrast={contrast:.3f}:saturation={sat:.3f},"
            f"curves=r='0/{r_lo:.3f} 0.5/{r_mid:.3f} 1/{r_hi:.3f}':"
            f"g='0/{g_lo:.3f} 0.5/{g_mid:.3f} 1/{g_hi:.3f}':"
            f"b='0/{b_lo:.3f} 0.5/{b_mid:.3f} 1/{b_hi:.3f}',"
            f"vignette=angle={0.20 * a:.3f}"
        )

    if preset == "film_cool":
        contrast = 1.0 + 0.04 * a
        sat = 1.0 - 0.12 * a
        return (
            f"eq=brightness={-0.010 * a:.3f}:contrast={contrast:.3f}:saturation={sat:.3f},"
            f"curves=r='0/{0.020 * a:.3f} 0.5/{0.5 - 0.038 * a:.3f} 1/{1.0 - 0.095 * a:.3f}':"
            f"g='0/{0.028 * a:.3f} 0.5/{0.5 - 0.004 * a:.3f} 1/{1.0 - 0.065 * a:.3f}':"
            f"b='0/{0.048 * a:.3f} 0.5/{0.5 + 0.034 * a:.3f} 1/{1.0 - 0.040 * a:.3f}',"
            f"vignette=angle={0.18 * a:.3f}"
        )

    if preset == "ig_dark_pink":
        bright = -0.045 * a
        contrast = 1.0 + 0.14 * a
        sat = 1.0 - 0.10 * a
        lift = 0.035 * a
        hi = 1.0 - 0.03 * a
        vig_angle = 0.16 + 0.54 * a  # up to ~PI/4.5
        return (
            f"eq=brightness={bright:.3f}:contrast={contrast:.3f}:saturation={sat:.3f},"
            f"colorbalance=gm={-0.12 * a:.3f}:gh={-0.10 * a:.3f}:"
            f"rm={0.14 * a:.3f}:rh={0.12 * a:.3f}:bm={0.08 * a:.3f}:bh={0.14 * a:.3f},"
            f"curves=master='0/{lift:.3f} 0.45/{0.45 - 0.02 * a:.3f} 1/{hi:.3f}',"
            f"vignette=angle={vig_angle:.3f}"
        )

    if preset == "ig_moody_rose":
        bright = -0.075 * a
        contrast = 1.0 + 0.22 * a
        sat = 1.0 - 0.06 * a
        lift = 0.045 * a
        hi = 1.0 - 0.04 * a
        vig_angle = 0.20 + 0.62 * a
        return (
            f"eq=brightness={bright:.3f}:contrast={contrast:.3f}:saturation={sat:.3f},"
            f"colorbalance=gm={-0.18 * a:.3f}:gh={-0.14 * a:.3f}:"
            f"rm={0.20 * a:.3f}:rh={0.16 * a:.3f}:bm={0.13 * a:.3f}:bh={0.20 * a:.3f},"
            f"curves=master='0/{lift:.3f} 0.45/{0.45 - 0.035 * a:.3f} 1/{hi:.3f}',"
            f"vignette=angle={vig_angle:.3f}"
        )

    # dark_moody
    bright = -0.065 * a
    contrast = 1.0 + 0.18 * a
    sat = 1.0 - 0.18 * a
    lift = 0.025 * a
    hi = 1.0 - 0.03 * a
    vig_angle = 0.18 + 0.52 * a
    sharp = 0.65 * a
    return (
        f"eq=brightness={bright:.3f}:contrast={contrast:.3f}:saturation={sat:.3f},"
        f"curves=master='0/{lift:.3f} 0.45/{0.45 - 0.025 * a:.3f} 1/{hi:.3f}',"
        f"unsharp=5:5:{sharp:.3f}:5:5:0.0,"
        f"vignette=angle={vig_angle:.3f}"
    )
