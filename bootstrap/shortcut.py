"""Generate custom BeatCut Studio icon and Desktop shortcut on Windows."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw

from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir


def ensure_app_icon(icon_path: Path | None = None) -> Path:
    """Create sleek dark-studio waveform icons (.ico + 192x192 & 512x512 PNG for PWA)."""
    target = icon_path or (PROJECT_ROOT / "webui" / "static" / "icon.ico")
    icon_192 = target.parent / "icon-192.png"
    icon_512 = target.parent / "icon-512.png"
    ensure_dir(target.parent)
    if target.is_file() and icon_192.is_file() and icon_512.is_file():
        return target

    size = 512
    img = Image.new("RGBA", (size, size), (15, 17, 21, 255))
    draw = ImageDraw.Draw(img)

    # Rounded background badge
    draw.rounded_rectangle(
        [24, 24, size - 24, size - 24],
        radius=96,
        fill=(22, 26, 35, 255),
        outline=(255, 59, 92, 255),
        width=12,
    )

    # Studio neon waveform bars (scaled for 512x512 crispness)
    bars = [
        (104, 184, 140, 328, (245, 197, 66, 255)),
        (164, 128, 200, 384, (255, 59, 92, 255)),
        (224, 76, 268, 436, (255, 59, 92, 255)),
        (292, 112, 328, 400, (0, 229, 160, 255)),
        (352, 168, 388, 344, (0, 229, 160, 255)),
    ]
    for x0, y0, x1, y1, color in bars:
        draw.rounded_rectangle([x0, y0, x1, y1], radius=16, fill=color)

    # Save PWA PNGs + preview PNG + Windows ICO
    img.save(icon_512, format="PNG")
    img.resize((192, 192), Image.Resampling.LANCZOS).save(icon_192, format="PNG")
    png_path = target.with_suffix(".png")
    img.resize((256, 256), Image.Resampling.LANCZOS).save(png_path, format="PNG")
    img.resize((256, 256), Image.Resampling.LANCZOS).save(
        target,
        format="ICO",
        sizes=[(256, 256), (128, 128), (64, 64), (32, 32), (16, 16)],
    )
    return target


def create_desktop_shortcut(shortcut_name: str = "BeatCut Studio") -> Path:
    """Create a Desktop .lnk shortcut pointing to Chay_BeatCut.bat."""
    if os.name != "nt":
        raise RuntimeError("Shortcut Desktop chỉ hỗ trợ trên Windows.")

    icon_path = ensure_app_icon()
    bat_path = PROJECT_ROOT / "Chay_BeatCut.bat"
    desktop = Path(os.environ.get("USERPROFILE", str(Path.home()))) / "Desktop"
    if not desktop.exists():
        onedrive_desktop = Path(os.environ.get("USERPROFILE", str(Path.home()))) / "OneDrive" / "Desktop"
        if onedrive_desktop.exists():
            desktop = onedrive_desktop
        else:
            ensure_dir(desktop)

    lnk_path = desktop / f"{shortcut_name}.lnk"

    def _ps_escape(val: str) -> str:
        return val.replace("'", "''")

    ps_script = (
        "$WshShell = New-Object -ComObject WScript.Shell; "
        f"$Shortcut = $WshShell.CreateShortcut('{_ps_escape(str(lnk_path))}'); "
        f"$Shortcut.TargetPath = '{_ps_escape(str(bat_path))}'; "
        f"$Shortcut.WorkingDirectory = '{_ps_escape(str(PROJECT_ROOT))}'; "
        f"$Shortcut.IconLocation = '{_ps_escape(str(icon_path))},0'; "
        "$Shortcut.Description = 'BeatCut Studio - AI Auto-Clipper & CapCut PC Injector'; "
        "$Shortcut.Save()"
    )
    res = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        shell=False,
        timeout=15,
    )
    if res.returncode != 0:
        raise RuntimeError(f"Không tạo được shortcut Desktop: {res.stderr.strip()}")
    return lnk_path
