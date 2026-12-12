"""Watch Folder (`./drop_zone/`) auto-pairing, pipeline runner, and Windows Toast notification."""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Callable

from assembler.aligner import build_timeline
from assembler.capcut_injector import inject_capcut_draft
from beat_engine.analyzer import analyze_beats
from bootstrap.ffmpeg_utils import probe_media
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir
from core.models import MediaInfo, StylePresetId
from detector.fusion import detect_highlights
from detector.template_grabber import load_preset

VIDEO_EXTS = {".mp4", ".mkv", ".mov", ".avi", ".webm"}
AUDIO_EXTS = {".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg"}
DEFAULT_DROP_ZONE = PROJECT_ROOT / "drop_zone"


def send_windows_toast(title: str, message: str) -> None:
    """Display a native Windows 10/11 toast notification without extra dependencies."""
    if os.name != "nt":
        return

    def _xml_esc(s: str) -> str:
        return (
            s.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace('"', "&quot;")
            .replace("'", "&apos;")
        )

    ps = (
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; "
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null; "
        "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument; "
        f"$xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>{_xml_esc(title)}</text><text>{_xml_esc(message)}</text></binding></visual></toast>'); "
        "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml); "
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('BeatCut Studio').Show($toast)"
    )
    try:
        subprocess.Popen(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            shell=False,
        )
    except Exception:
        pass


class DropZoneWatcher:
    """Thread-based stable-size Watch Folder that pairs video + audio and injects CapCut drafts."""

    def __init__(
        self,
        drop_dir: Path | None = None,
        *,
        on_log: Callable[[str], None] | None = None,
        on_draft_created: Callable[[dict], None] | None = None,
        capcut_root: Path | None = None,
    ) -> None:
        self.drop_dir = drop_dir or DEFAULT_DROP_ZONE
        self.done_dir = self.drop_dir / "done"
        self.on_log = on_log
        self.on_draft_created = on_draft_created
        self.capcut_root = capcut_root
        self.enabled = False
        self.style_preset: StylePresetId = "drill_velocity_pro"
        self.game_preset: str = "zero_setup_auto"
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._seen_sizes: dict[Path, tuple[int, float]] = {}
        self._processing_lock = threading.Lock()

    def _log(self, msg: str) -> None:
        if self.on_log:
            self.on_log(msg)

    def start(self) -> None:
        if self.enabled:
            return
        ensure_dir(self.drop_dir)
        ensure_dir(self.done_dir)
        self._stop_event.clear()
        self.enabled = True
        self._thread = threading.Thread(target=self._run_loop, name="BeatCutWatcher", daemon=True)
        self._thread.start()
        self._log(f"Watch Folder đã BẬT: {self.drop_dir}")

    def stop(self) -> None:
        self.enabled = False
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=3.0)
        self._thread = None
        self._log("Watch Folder đã TẮT.")

    def _is_stable(self, path: Path, stable_sec: float = 1.5) -> bool:
        try:
            size = path.stat().st_size
        except OSError:
            return False
        if size <= 0:
            return False
        now = time.monotonic()
        prev = self._seen_sizes.get(path)
        if prev is None or prev[0] != size:
            self._seen_sizes[path] = (size, now)
            return False
        return (now - prev[1]) >= stable_sec

    def scan_once(self) -> dict | None:
        """Scan `drop_dir` once for a stable video + audio pair and process it."""
        if not self.drop_dir.is_dir():
            return None
        videos: list[Path] = []
        audios: list[Path] = []
        for entry in sorted(self.drop_dir.iterdir()):
            if not entry.is_file():
                continue
            ext = entry.suffix.lower()
            if ext in VIDEO_EXTS and self._is_stable(entry):
                videos.append(entry)
            elif ext in AUDIO_EXTS and self._is_stable(entry):
                audios.append(entry)

        if not videos or not audios:
            return None

        # Match same stem if available, else oldest pair
        pair: tuple[Path, Path] | None = None
        audio_by_stem = {a.stem.lower(): a for a in audios}
        for v in videos:
            if v.stem.lower() in audio_by_stem:
                pair = (v, audio_by_stem[v.stem.lower()])
                break
        if pair is None:
            pair = (videos[0], audios[0])

        return self.process_pair(pair[0], pair[1])

    def process_pair(self, video_path: Path, audio_path: Path) -> dict:
        with self._processing_lock:
            self._log(f"Watch Folder phát hiện cặp mới: {video_path.name} + {audio_path.name}")
            preset = load_preset(self.game_preset)
            beat_res = analyze_beats(audio_path)
            v_info, highlights = detect_highlights(video_path, preset=preset)
            a_probe = probe_media(audio_path)
            a_info = MediaInfo(
                path=a_probe.path,
                duration_sec=beat_res.duration_sec or a_probe.duration_sec,
                width=0,
                height=0,
                fps=0.0,
                is_vfr=False,
                has_audio=True,
                sample_rate=a_probe.sample_rate or 44100,
            )
            proj_name = f"BeatCut_{video_path.stem}"
            spec = build_timeline(
                video_info=v_info,
                audio_info=a_info,
                beat_analysis=beat_res,
                highlights=highlights,
                style_preset=self.style_preset,
                project_name=proj_name,
            )
            result = inject_capcut_draft(spec, capcut_root=self.capcut_root, project_name=proj_name)

            ensure_dir(self.done_dir)
            for src in (video_path, audio_path):
                self._seen_sizes.pop(src, None)
                dst = self.done_dir / src.name
                if dst.exists():
                    dst = self.done_dir / f"{src.stem}_{int(time.time())}{src.suffix}"
                shutil.move(str(src), str(dst))

            send_windows_toast(
                "BeatCut Studio — Watch Folder",
                f"Đã xuất project CapCut '{result['draft_name']}' ({len(spec.segments)} clip).",
            )
            self._log(f"Watch Folder hoàn tất -> CapCut Draft: {result['draft_name']}")
            if self.on_draft_created:
                self.on_draft_created(result)
            return result

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.scan_once()
            except Exception as exc:
                self._log(f"Lỗi Watch Folder: {exc}")
            self._stop_event.wait(0.8)
