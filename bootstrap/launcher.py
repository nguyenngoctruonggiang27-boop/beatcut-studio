"""BeatCut Studio launcher: free port discovery, Uvicorn server, Edge/Chrome --app window."""

from __future__ import annotations

import argparse
import os
import socket
import subprocess
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

import uvicorn

from bootstrap.ensure_ffmpeg import ensure_ffmpeg
from bootstrap.shortcut import ensure_app_icon


def find_free_port(host: str = "127.0.0.1") -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind((host, 0))
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        return int(s.getsockname()[1])


def find_chromium_browser() -> str | None:
    candidates = [
        Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"))
        / "Microsoft"
        / "Edge"
        / "Application"
        / "msedge.exe",
        Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
        / "Microsoft"
        / "Edge"
        / "Application"
        / "msedge.exe",
        Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
        / "Google"
        / "Chrome"
        / "Application"
        / "chrome.exe",
        Path(os.environ.get("LOCALAPPDATA", ""))
        / "Google"
        / "Chrome"
        / "Application"
        / "chrome.exe",
    ]
    for path in candidates:
        if path.is_file():
            return str(path)
    return None


def launch_app_window(url: str) -> None:
    """Wait for /api/health then open Edge/Chrome in chromeless --app mode."""
    deadline = time.monotonic() + 20.0
    health_url = f"{url}/api/health"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(health_url, timeout=1.0) as resp:
                if resp.status == 200:
                    break
        except Exception:
            time.sleep(0.25)

    browser = find_chromium_browser()
    if browser:
        profile_dir = Path(__file__).resolve().parent.parent / "temp_work" / "browser_profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        cmd = [
            browser,
            f"--app={url}",
            "--window-size=1440,900",
            f"--user-data-dir={profile_dir}",
            "--no-first-run",
            "--disable-default-apps",
        ]
        subprocess.Popen(cmd, stdin=subprocess.DEVNULL, shell=False)
    else:
        webbrowser.open(url)


def main() -> None:
    parser = argparse.ArgumentParser(description="BeatCut Studio Launcher")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0, help="0 = auto-pick free port")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--no-autoshutdown", action="store_true")
    args = parser.parse_args()

    ensure_app_icon()
    ensure_ffmpeg(progress_cb=print)

    if args.no_autoshutdown:
        os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"

    port = args.port if args.port > 0 else find_free_port(args.host)
    os.environ["BEATCUT_PORT"] = str(port)
    url = f"http://{args.host}:{port}"
    print(f"[BeatCut Studio] Khởi động tại {url}")

    if not args.no_browser:
        t = threading.Thread(target=launch_app_window, args=(url,), daemon=True)
        t.start()

    uvicorn.run(
        "server.app:app",
        host=args.host,
        port=port,
        log_level="info",
        ws_ping_interval=2.0,
        ws_ping_timeout=4.0,
    )


if __name__ == "__main__":
    main()
