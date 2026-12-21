"""Per-browser session isolation, RAM-safe job queue, and 30-minute trash cleanup."""

from __future__ import annotations

import asyncio
import os
import re
import threading
import time
import uuid
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncIterator, Callable

from fastapi import Request

from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir, safe_delete_temp
from core.models import BeatAnalysisResult, HighlightEvent, MediaInfo, MusicScanResult, TimelineSpec

SESSIONS_ROOT = PROJECT_ROOT / "temp_work" / "sessions"


def sanitize_session_id(raw: str | None) -> str:
    if not raw:
        return "default"
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "", raw.strip())[:48]
    return cleaned or "default"


class SessionData:
    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.work_dir = ensure_dir(SESSIONS_ROOT / session_id)
        self.uploads_dir = ensure_dir(self.work_dir / "uploads")
        self.exports_dir = ensure_dir(self.work_dir / "exports")
        self.media_registry: dict[str, Path] = {}
        self.video_id: str | None = None
        self.audio_id: str | None = None
        self.video_info: MediaInfo | None = None
        self.audio_info: MediaInfo | None = None
        self.beat_analysis: BeatAnalysisResult | None = None
        self.music_scan: MusicScanResult | None = None
        self.highlights: list[HighlightEvent] = []
        self.timeline_spec: TimelineSpec | None = None
        self.preview_id: str | None = None
        self.preview_path: Path | None = None
        self.progress: dict[str, Any] = {"stage": "idle", "pct": 0.0, "message": "Sẵn sàng"}
        self.logs: deque[dict[str, str]] = deque(maxlen=150)
        self.last_active: float = time.time()

    def touch(self) -> None:
        self.last_active = time.time()

    def add_log(self, message: str) -> None:
        self.touch()
        ts = datetime.now().strftime("%H:%M:%S")
        self.logs.append({"time": ts, "message": message})

    def set_progress(self, stage: str, pct: float, message: str) -> None:
        self.touch()
        self.progress = {"stage": stage, "pct": round(float(pct), 1), "message": message}

    def register_media(self, path: Path) -> str:
        self.touch()
        mid = uuid.uuid4().hex[:12]
        self.media_registry[mid] = path
        return mid


class SessionManager:
    """Thread-safe isolated session registry with TTL directory cleanup."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, SessionData] = {}

    def resolve_session_id(self, request: Request) -> str:
        hdr = request.headers.get("x-session-id")
        if hdr:
            return sanitize_session_id(hdr)
        cookie = request.cookies.get("beatcut_sid")
        if cookie:
            return sanitize_session_id(cookie)
        return "default"

    def get_or_create(self, session_id: str) -> SessionData:
        sid = sanitize_session_id(session_id)
        with self._lock:
            sess = self._sessions.get(sid)
            if sess is None:
                sess = SessionData(sid)
                self._sessions[sid] = sess
            sess.touch()
            return sess

    def cleanup_expired(self, max_age_sec: float = 1800.0) -> int:
        now = time.time()
        removed = 0
        with self._lock:
            expired_ids = [
                sid
                for sid, sess in self._sessions.items()
                if sid != "default" and (now - sess.last_active) > max_age_sec
            ]
            for sid in expired_ids:
                sess = self._sessions.pop(sid)
                if sess.work_dir.exists():
                    safe_delete_temp(sess.work_dir)
                removed += 1

        # Also sweep orphaned disk dirs not tracked in memory
        if SESSIONS_ROOT.is_dir():
            for entry in SESSIONS_ROOT.iterdir():
                if not entry.is_dir() or entry.name == "default":
                    continue
                with self._lock:
                    active = entry.name in self._sessions
                if not active:
                    try:
                        age = now - entry.stat().st_mtime
                        if age > max_age_sec:
                            safe_delete_temp(entry)
                            removed += 1
                    except OSError:
                        pass
        return removed


class JobQueue:
    """Bounded concurrency semaphore for FFmpeg render/analysis jobs."""

    def __init__(self) -> None:
        max_jobs = max(1, int(os.environ.get("MAX_CONCURRENT_JOBS", "1")))
        self._sem = asyncio.Semaphore(max_jobs)
        self._waiting = 0
        self._lock = asyncio.Lock()

    @asynccontextmanager
    async def slot(self, on_wait: Callable[[int], None] | None = None) -> AsyncIterator[None]:
        async with self._lock:
            self._waiting += 1
            pos = self._waiting
        if pos > 1 and on_wait:
            on_wait(pos)
        decremented = False
        try:
            async with self._sem:
                async with self._lock:
                    self._waiting = max(0, self._waiting - 1)
                    decremented = True
                yield
        except BaseException:
            if not decremented:
                async with self._lock:
                    self._waiting = max(0, self._waiting - 1)
            raise
