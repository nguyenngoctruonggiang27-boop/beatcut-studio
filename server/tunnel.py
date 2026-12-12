"""Cloudflare Quick Tunnel, LAN IP detection, and SVG QR code generator."""

from __future__ import annotations

import io
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

import segno

from bootstrap.ffmpeg_utils import LOCAL_BIN_DIR
from bootstrap.safe_fs import ensure_dir

CLOUDFLARED_WIN_URL = (
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
)
TRYCLOUDFLARE_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")


def get_lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return str(s.getsockname()[0])
    except Exception:
        return "127.0.0.1"


def make_qr_svg(url: str) -> str:
    """Generate a compact crisp inline SVG QR code using segno."""
    qr = segno.make(url, error="M")
    buf = io.BytesIO()
    qr.save(buf, kind="svg", scale=4, border=2, dark="#0f1115", light="#ffffff", xmldecl=False)
    return buf.getvalue().decode("utf-8")


def ensure_cloudflared() -> str:
    """Ensure cloudflared binary exists in ./bin/ or PATH."""
    local_name = "cloudflared.exe" if os.name == "nt" else "cloudflared"
    local_bin = LOCAL_BIN_DIR / local_name
    if local_bin.is_file():
        return str(local_bin)

    found = shutil.which("cloudflared")
    if found:
        return found

    if os.name != "nt":
        raise RuntimeError("Không tìm thấy cloudflared trong PATH trên hệ điều hành này.")

    ensure_dir(LOCAL_BIN_DIR)
    req = urllib.request.Request(CLOUDFLARED_WIN_URL, headers={"User-Agent": "BeatCutStudio/1.0"})
    tmp = local_bin.with_suffix(".download.tmp")
    try:
        with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
            shutil.copyfileobj(resp, out)
        os.replace(tmp, local_bin)
    except Exception as exc:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        raise RuntimeError(f"Không thể tải cloudflared.exe: {exc}") from exc
    return str(local_bin)


class TunnelManager:
    """Lifecycle manager for Cloudflare Quick Tunnel (`trycloudflare.com`)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self.public_url: str | None = None
        self.error: str | None = None
        self._reader_thread: threading.Thread | None = None

    @property
    def running(self) -> bool:
        with self._lock:
            return self._proc is not None and self._proc.poll() is None

    def start(self, local_port: int, timeout_sec: float = 20.0) -> str:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None and self.public_url:
                return self.public_url

        bin_path = ensure_cloudflared()
        self.stop()

        creation = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
        proc = subprocess.Popen(
            [bin_path, "tunnel", "--url", f"http://127.0.0.1:{local_port}", "--no-autoupdate"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            shell=False,
            creationflags=creation,
        )
        with self._lock:
            self._proc = proc
            self.public_url = None
            self.error = None

        found_evt = threading.Event()

        def _read_output() -> None:
            if proc.stdout is None:
                return
            try:
                for raw in iter(proc.stdout.readline, b""):
                    line = raw.decode("utf-8", errors="replace")
                    m = TRYCLOUDFLARE_RE.search(line)
                    if m:
                        with self._lock:
                            self.public_url = m.group(0)
                        found_evt.set()
            except Exception as exc:
                with self._lock:
                    self.error = str(exc)

        t = threading.Thread(target=_read_output, daemon=True)
        t.start()
        self._reader_thread = t

        found_evt.wait(timeout=timeout_sec)
        with self._lock:
            if self.public_url:
                return self.public_url
            err_msg = self.error or "Hết thời gian chờ lấy URL Cloudflare Tunnel."
        self.stop()
        raise RuntimeError(err_msg)

    def stop(self) -> None:
        with self._lock:
            proc = self._proc
            self._proc = None
            self.public_url = None
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=2.0)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=1.0)
                except Exception:
                    pass
