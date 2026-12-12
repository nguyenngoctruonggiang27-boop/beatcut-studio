"""CPU-light FFmpeg Color Grading presets ('IG Hồng Tối' / Moody Rose / Dark Moody)."""

from __future__ import annotations

from core.models import ColorFilterId

COLOR_FILTER_PRESETS: dict[ColorFilterId, dict[str, str]] = {
    "none": {"id": "none", "label": "Gốc (Không lọc)"},
    "ig_dark_pink": {"id": "ig_dark_pink", "label": "IG Hồng Tối (Hot TikTok)"},
    "ig_moody_rose": {"id": "ig_moody_rose", "label": "IG Hồng Tối Đậm (Moody Rose)"},
    "dark_moody": {"id": "dark_moody", "label": "Tối Điện Ảnh (Dark Moody)"},
}


def build_color_filter_chain(preset: ColorFilterId, intensity: float = 0.75) -> str:
    """Return single-pass CPU-light FFmpeg video filter chain scaled smoothly by `intensity` (0..1)."""
    a = max(0.0, min(1.0, float(intensity)))
    if preset == "none" or a <= 0.01:
        return ""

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
