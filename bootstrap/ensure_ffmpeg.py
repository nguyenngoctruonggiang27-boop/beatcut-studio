"""Auto-download Windows FFmpeg static essentials into ./bin/ if missing."""

from __future__ import annotations

import os
import shutil
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from bootstrap.ffmpeg_utils import LOCAL_BIN_DIR, find_ffmpeg, find_ffprobe
from bootstrap.safe_fs import ensure_dir, safe_delete_temp

FFMPEG_URLS = [
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
]


def ensure_ffmpeg(progress_cb=None) -> tuple[str, str]:
    """Ensure ffmpeg.exe and ffprobe.exe exist in ./bin/ (or system PATH)."""
    local_ffmpeg = LOCAL_BIN_DIR / "ffmpeg.exe"
    local_ffprobe = LOCAL_BIN_DIR / "ffprobe.exe"
    if local_ffmpeg.is_file() and local_ffprobe.is_file():
        return str(local_ffmpeg), str(local_ffprobe)

    try:
        return find_ffmpeg(), find_ffprobe()
    except FileNotFoundError:
        pass

    ensure_dir(LOCAL_BIN_DIR)
    last_err: Exception | None = None
    with tempfile.TemporaryDirectory(prefix="beatcut_ffmpeg_") as tmp_dir:
        zip_path = Path(tmp_dir) / "ffmpeg.zip"
        for url in FFMPEG_URLS:
            try:
                if progress_cb:
                    progress_cb(f"Đang tải FFmpeg từ {url} ...")
                req = urllib.request.Request(url, headers={"User-Agent": "BeatCutStudio/1.0"})
                with urllib.request.urlopen(req, timeout=180) as resp, open(zip_path, "wb") as out:
                    total = int(resp.headers.get("Content-Length") or 0)
                    downloaded = 0
                    while True:
                        chunk = resp.read(1024 * 256)
                        if not chunk:
                            break
                        out.write(chunk)
                        downloaded += len(chunk)
                        if progress_cb and total > 0 and downloaded % (1024 * 1024 * 10) < len(chunk):
                            pct = downloaded / total * 100.0
                            progress_cb(f"Đang tải FFmpeg: {pct:.0f}%")
                if progress_cb:
                    progress_cb("Đang giải nén ffmpeg.exe & ffprobe.exe vào ./bin/ ...")
                with zipfile.ZipFile(zip_path, "r") as zf:
                    extracted = 0
                    for member in zf.namelist():
                        base = os.path.basename(member).lower()
                        if base in ("ffmpeg.exe", "ffprobe.exe"):
                            target = LOCAL_BIN_DIR / base
                            with zf.open(member) as src, open(target, "wb") as dst:
                                shutil.copyfileobj(src, dst)
                            extracted += 1
                    if extracted < 2:
                        raise RuntimeError("Gói zip FFmpeg không đủ ffmpeg.exe và ffprobe.exe")
                return str(local_ffmpeg), str(local_ffprobe)
            except Exception as exc:
                last_err = exc
                if zip_path.exists():
                    safe_delete_temp(zip_path)
    raise RuntimeError(f"Không thể tự động tải FFmpeg: {last_err}")


if __name__ == "__main__":
    ff, fp = ensure_ffmpeg(progress_cb=print)
    print(f"READY: ffmpeg={ff} ffprobe={fp}")
