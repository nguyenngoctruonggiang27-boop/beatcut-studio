"""Vectorized 33x33x33 3D LUT generator for BeatCut Studio IG presets."""

from __future__ import annotations

import io
from pathlib import Path

import numpy as np

from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir

LUTS_DIR = PROJECT_ROOT / "presets" / "luts"
LUT_CACHE_DIR = PROJECT_ROOT / "temp_work" / "lut_cache"
LUT_SIZE = 33
PLUM_ROSE_FILENAME = "ig_plum_rose_matte.cube"


def _rgb_to_hsl(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    r = rgb[:, 0]
    g = rgb[:, 1]
    b = rgb[:, 2]
    cmax = np.maximum(np.maximum(r, g), b)
    cmin = np.minimum(np.minimum(r, g), b)
    delta = cmax - cmin

    l_ch = 0.5 * (cmax + cmin)
    denom = np.maximum(1e-8, 1.0 - np.abs(2.0 * l_ch - 1.0))
    s_ch = np.where(delta > 1e-8, delta / denom, 0.0)
    s_ch = np.clip(s_ch, 0.0, 1.0)

    h_raw = np.zeros_like(delta)
    nz = delta > 1e-8
    mask_r = nz & (cmax == r)
    mask_g = nz & (~mask_r) & (cmax == g)
    mask_b = nz & (~mask_r) & (~mask_g)

    h_raw[mask_r] = ((g[mask_r] - b[mask_r]) / delta[mask_r]) % 6.0
    h_raw[mask_g] = (b[mask_g] - r[mask_g]) / delta[mask_g] + 2.0
    h_raw[mask_b] = (r[mask_b] - g[mask_b]) / delta[mask_b] + 4.0
    h_deg = (h_raw * 60.0) % 360.0
    return h_deg, s_ch, l_ch


def _hsl_to_rgb(h_deg: np.ndarray, s_ch: np.ndarray, l_ch: np.ndarray) -> np.ndarray:
    c = (1.0 - np.abs(2.0 * l_ch - 1.0)) * s_ch
    x = c * (1.0 - np.abs(((h_deg / 60.0) % 2.0) - 1.0))
    m = l_ch - 0.5 * c

    r1 = np.zeros_like(h_deg)
    g1 = np.zeros_like(h_deg)
    b1 = np.zeros_like(h_deg)

    s0 = (h_deg >= 0.0) & (h_deg < 60.0)
    s1 = (h_deg >= 60.0) & (h_deg < 120.0)
    s2 = (h_deg >= 120.0) & (h_deg < 180.0)
    s3 = (h_deg >= 180.0) & (h_deg < 240.0)
    s4 = (h_deg >= 240.0) & (h_deg < 300.0)
    s5 = (h_deg >= 300.0) & (h_deg < 360.0)

    r1[s0], g1[s0], b1[s0] = c[s0], x[s0], 0.0
    r1[s1], g1[s1], b1[s1] = x[s1], c[s1], 0.0
    r1[s2], g1[s2], b1[s2] = 0.0, c[s2], x[s2]
    r1[s3], g1[s3], b1[s3] = 0.0, x[s3], c[s3]
    r1[s4], g1[s4], b1[s4] = x[s4], 0.0, c[s4]
    r1[s5], g1[s5], b1[s5] = c[s5], 0.0, x[s5]

    out = np.stack([r1 + m, g1 + m, b1 + m], axis=1)
    return np.clip(out, 0.0, 1.0)


def _hue_band_weight(h_deg: np.ndarray, low: float, high: float, feather: float = 10.0) -> np.ndarray:
    """Compute smooth [0, 1] weight inside `[low, high]` degrees (supports wraparound)."""
    if low <= high:
        center = 0.5 * (low + high)
        half = 0.5 * (high - low)
    else:
        center = (0.5 * (low + high + 360.0)) % 360.0
        half = 0.5 * ((high + 360.0) - low)
    dist = np.abs(((h_deg - center + 180.0) % 360.0) - 180.0)
    return np.clip((half + feather - dist) / feather, 0.0, 1.0)


def _quad_tone_curve(x: np.ndarray, y0: float, y5: float, y1: float) -> np.ndarray:
    """Smooth quadratic Lagrange curve passing exactly through (0, y0), (0.5, y5), (1, y1)."""
    y = y0 * (1.0 - x) * (1.0 - 2.0 * x) + 4.0 * y5 * x * (1.0 - x) + y1 * x * (2.0 * x - 1.0)
    return np.clip(y, 0.0, 1.0)


def build_identity_grid(size: int = LUT_SIZE) -> np.ndarray:
    """Return `(size^3, 3)` RGB grid in Adobe `.cube` order (R fastest, G mid, B slowest)."""
    axis = np.linspace(0.0, 1.0, size, dtype=np.float64)
    bb, gg, rr = np.meshgrid(axis, axis, axis, indexing="ij")
    return np.stack([rr.ravel(), gg.ravel(), bb.ravel()], axis=1)


def compute_ig_plum_rose_matte_table(intensity: float = 1.0, size: int = LUT_SIZE) -> np.ndarray:
    """Compute `IG Hồng Mận Mờ (Chuẩn mẫu)` 3D LUT table interpolated by `intensity` (0..1)."""
    identity = build_identity_grid(size)
    a = max(0.0, min(1.0, float(intensity)))
    if a <= 0.0:
        return identity

    # Step 1: Selective HSL compression & desaturation before tone curve
    h_deg, s_ch, l_ch = _rgb_to_hsl(identity)
    w_green = _hue_band_weight(h_deg, 65.0, 165.0, feather=10.0)
    w_blue = _hue_band_weight(h_deg, 175.0, 250.0, feather=10.0)
    w_red = _hue_band_weight(h_deg, 330.0, 20.0, feather=10.0)

    w_sum = w_green + w_blue + w_red
    norm = np.where(w_sum > 1.0, 1.0 / np.maximum(1.0, w_sum), 1.0)
    w_green = w_green * norm
    w_blue = w_blue * norm
    w_red = w_red * norm

    # Base saturation 0.78; green 65-165 -> 0.50x, blue 175-250 -> 0.62x, red 330-20 -> 0.95x
    sat_mult = 0.78 + w_green * (0.50 - 0.78) + w_blue * (0.62 - 0.78) + w_red * (0.95 - 0.78)
    s_new = np.clip(s_ch * sat_mult, 0.0, 1.0)

    # Reduce green lightness by -8% only where chroma is meaningful (preserves neutrals)
    chroma_gate = np.clip(s_ch / 0.15, 0.0, 1.0)
    l_new = np.clip(l_ch * (1.0 - 0.08 * w_green * chroma_gate), 0.0, 1.0)
    rgb_hsl = _hsl_to_rgb(h_deg, s_new, l_new)

    # Step 2: 3-Zone Tone Curve + RGB Split
    # Black Lift (0 -> 0.135, 0.072, 0.122) | Midtones (+0.032, -0.022, -0.014) | Highlights (1 -> 0.96, 0.935, 0.942)
    r_out = _quad_tone_curve(rgb_hsl[:, 0], 0.135, 0.532, 0.960)
    g_out = _quad_tone_curve(rgb_hsl[:, 1], 0.072, 0.478, 0.935)
    b_out = _quad_tone_curve(rgb_hsl[:, 2], 0.122, 0.486, 0.942)
    full_lut = np.stack([r_out, g_out, b_out], axis=1)

    return np.clip(identity * (1.0 - a) + full_lut * a, 0.0, 1.0)


def write_cube_file(path: Path, title: str, rgb_table: np.ndarray, size: int = LUT_SIZE) -> Path:
    """Write `(size^3, 3)` RGB array to standard Adobe `.cube` file."""
    ensure_dir(path.parent)
    header = [
        f'TITLE "{title}"',
        f"LUT_3D_SIZE {size}",
        "DOMAIN_MIN 0.0 0.0 0.0",
        "DOMAIN_MAX 1.0 1.0 1.0",
    ]
    rows = [f"{r:.6f} {g:.6f} {b:.6f}" for r, g, b in rgb_table]
    path.write_text("\n".join(header + rows) + "\n", encoding="utf-8")
    return path


def generate_ig_plum_rose_matte_lut(output_path: Path | None = None, intensity: float = 1.0) -> Path:
    """Generate and persist the `ig_plum_rose_matte.cube` 33x33x33 LUT."""
    out = Path(output_path) if output_path is not None else (LUTS_DIR / PLUM_ROSE_FILENAME)
    table = compute_ig_plum_rose_matte_table(intensity=intensity, size=LUT_SIZE)
    return write_cube_file(out, "IG Plum Rose Matte", table, size=LUT_SIZE)


def get_lut_cube_path(preset_id: str, intensity: float = 0.85) -> Path:
    """Return a cached intensity-interpolated `.cube` file path for `preset_id`."""
    if preset_id != "ig_plum_rose_matte":
        raise ValueError(f"Chưa hỗ trợ 3D LUT cho preset: {preset_id}")

    base_path = LUTS_DIR / PLUM_ROSE_FILENAME
    if not base_path.is_file():
        generate_ig_plum_rose_matte_lut(base_path, intensity=1.0)

    a = max(0.0, min(1.0, float(intensity)))
    if a >= 0.995:
        return base_path

    ensure_dir(LUT_CACHE_DIR)
    pct = max(1, int(round(a * 100.0)))
    cached = LUT_CACHE_DIR / f"ig_plum_rose_matte_i{pct:03d}.cube"
    if not cached.is_file() or cached.stat().st_size < 10_000:
        generate_ig_plum_rose_matte_lut(cached, intensity=pct / 100.0)
    return cached


_LUT_CACHE_MEM: dict[tuple[str, int, int], tuple[int, np.ndarray, np.ndarray]] = {}


def bake_blended_lut_cube(
    src_cube_path: str | Path,
    intensity: float,
    out_cube_path: str | Path,
) -> Path:
    """Fast RAM linear blend of a `.cube` 3D LUT with identity (`< 15 ms` on CPU)."""
    src = Path(src_cube_path)
    out = Path(out_cube_path)
    ensure_dir(out.parent)

    st = src.stat()
    cache_key = (str(src.resolve()), st.st_size, st.st_mtime_ns)
    cached = _LUT_CACHE_MEM.get(cache_key)
    if cached is None:
        raw_text = src.read_text(encoding="utf-8", errors="replace")
        size = 0
        data_lines: list[str] = []
        for raw_line in raw_text.splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            upper = line.upper()
            if upper.startswith("LUT_3D_SIZE"):
                size = int(line.split()[-1])
                continue
            if upper.startswith(("TITLE", "DOMAIN_MIN", "DOMAIN_MAX", "LUT_1D_SIZE")):
                continue
            data_lines.append(line)
        if size <= 1 or len(data_lines) != size ** 3:
            raise ValueError(f"File LUT .cube không hợp lệ: size={size}, rows={len(data_lines)}")
        table = np.fromstring(" ".join(data_lines), dtype=np.float32, sep=" ").reshape(size ** 3, 3)
        identity = build_identity_grid(size).astype(np.float32)
        cached = (size, identity, table)
        if len(_LUT_CACHE_MEM) > 8:
            _LUT_CACHE_MEM.clear()
        _LUT_CACHE_MEM[cache_key] = cached

    size, identity, table = cached
    a = float(max(0.0, min(1.0, intensity)))
    blended = np.clip(identity * (1.0 - a) + table * a, 0.0, 1.0)

    buf = io.BytesIO()
    buf.write(
        (
            f'TITLE "Blended {int(round(a * 100))}%"\n'
            f"LUT_3D_SIZE {size}\n"
            "DOMAIN_MIN 0.0 0.0 0.0\n"
            "DOMAIN_MAX 1.0 1.0 1.0\n"
        ).encode("ascii")
    )
    r_col, g_col, b_col = blended.T.tolist()
    buf.write("\n".join(map("{:.5f} {:.5f} {:.5f}".format, r_col, g_col, b_col)).encode("ascii"))
    buf.write(b"\n")
    out.write_bytes(buf.getvalue())
    return out


def ensure_builtin_luts() -> None:
    """Generate built-in `.cube` presets on startup if missing."""
    base_path = LUTS_DIR / PLUM_ROSE_FILENAME
    if not base_path.is_file() or base_path.stat().st_size < 10_000:
        generate_ig_plum_rose_matte_lut(base_path, intensity=1.0)
