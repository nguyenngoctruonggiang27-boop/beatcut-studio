"""BeatCut Studio FastAPI backend, HTTP Range media streaming, and WebSocket Heartbeat."""

from __future__ import annotations

import asyncio
import gc
import importlib.util
import json
import math
import mimetypes
import os
import re
import secrets
import signal
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

import psutil
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from assembler.aligner import build_timeline
from assembler.capcut_injector import (
    detect_capcut_draft_root,
    detect_capcut_exe,
    inject_capcut_draft,
    inject_dual_photo_capcut_draft,
    open_capcut_pc,
)
from assembler.capcut_schema import (
    detect_capcut_environment,
    inspect_local_capcut_template,
    load_capcut_free_catalog,
)
from assembler.color_filters import build_color_filter_chain
from assembler.dual_photo_renderer import (
    DualQuality,
    PulseStrength,
    TransitionStyle,
    render_dual_photo_mp4,
)
from assembler.lut_generator import ensure_builtin_luts
from assembler.preview_renderer import render_preview_mp4
from assembler.styles import STYLE_PRESETS
from bootstrap.ffmpeg_utils import (
    FFmpegCancelledError,
    ProcessRegistry,
    ProbeResult,
    cancel_ffmpeg_job,
    find_ffmpeg,
    probe_media,
    run_ffmpeg,
)
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir, safe_delete_temp
from bootstrap.shortcut import create_desktop_shortcut
from beat_engine.analyzer import analyze_beats
from beat_engine.music_scanner import scan_music_smart
from core.models import (
    AspectMode,
    BeatAnalysisResult,
    ColorFilterId,
    FusionWeights,
    HighlightEvent,
    ImpactMode,
    MediaInfo,
    MusicScanResult,
    MusicStartMode,
    NormalizedROI,
    StylePresetId,
    TimeInterval,
    TimelineSpec,
)
from detector.av_sync import auto_estimate_av_offset
from detector.banner_cutter import (
    build_instant_clean_timeline,
    detect_bad_segments,
    invert_bad_to_keep_segments,
)
from detector.fusion import detect_highlights
from detector.lyrics_pc import transcribe_clip_subprocess
from detector.neural_music import analyze_audio_neural_pipeline
from detector.obs_audio_ingest import ObsAudioProbeReport, extract_clean_wav, probe_audio_tracks
from detector.proxy_stream import classify_browser_ingest, remux_h264_to_mp4
from detector.template_grabber import grab_frame_jpeg, list_presets, load_preset, save_roi_preset
from server.sessions import JobQueue, SessionData, SessionManager
from server.tunnel import TunnelManager, get_lan_ip, make_qr_svg
from watcher.folder_watcher import DEFAULT_DROP_ZONE, DropZoneWatcher

WEBUI_DIR = PROJECT_ROOT / "webui"
UPLOADS_DIR = PROJECT_ROOT / "temp_work" / "uploads"
WEB_PROXY_DIR = PROJECT_ROOT / "temp_work" / "web_proxies"
EXPORTS_DIR = PROJECT_ROOT / "exports"
EXTRACTED_AUDIO_DIR = EXPORTS_DIR / "extracted_audio"
VIDEO_CONTAINER_EXTS = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".flv", ".ts", ".m4v"}
RAW_VIDEO_EXTS = VIDEO_CONTAINER_EXTS | {".m2ts"}
LOCAL_AUDIO_EXTS = {".wav", ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".wma"} | RAW_VIDEO_EXTS
RAW_UPLOAD_FLUSH_BYTES = 4 * 1024 * 1024
BROWSER_SAFE_VCODECS = {"h264", "avc1", "vp8", "vp9"}
BROWSER_SAFE_ACODECS = {"aac", "mp3", "opus", "vorbis", "pcm_s16le"}
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_MB", "250")) * 1024 * 1024
NEURAL_SEMAPHORE = asyncio.Semaphore(1)


def _safe_filename(name: str) -> str:
    stem = re.sub(r"[^\w\-. ]+", "_", Path(name).name, flags=re.UNICODE).strip()
    return stem or f"media_{uuid.uuid4().hex[:6]}.bin"


class AppState:
    def __init__(self) -> None:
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
        self.ws_clients: dict[WebSocket, str] = {}
        self.ever_connected: bool = False
        self.last_disconnect_time: float | None = None
        self.autoshutdown_grace_sec: float = float(os.environ.get("BEATCUT_HEARTBEAT_SEC", "4.0"))
        self.session_manager = SessionManager()
        self.job_queue = JobQueue()
        self.tunnel = TunnelManager()
        self.mobile_share_enabled: bool = False
        self.pin_enabled: bool = False
        self.pin_code: str = f"{secrets.randbelow(10000):04d}"
        self.pin_tokens: set[str] = set()
        self.watcher = DropZoneWatcher(
            drop_dir=DEFAULT_DROP_ZONE,
            on_log=lambda msg: self.add_log(msg),
            on_draft_created=lambda res: self.add_log(f"Watch Folder đã tạo CapCut Draft: {res['draft_name']}"),
        )

    def add_log(self, message: str, sid: str = "default") -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        self.logs.append({"time": ts, "message": message})
        sess = self.session_manager.get_or_create(sid)
        sess.logs.append({"time": ts, "message": message})

    def set_progress(self, stage: str, pct: float, message: str, sid: str = "default") -> None:
        self.progress = {"stage": stage, "pct": round(float(pct), 1), "message": message}
        sess = self.session_manager.get_or_create(sid)
        sess.set_progress(stage, pct, message)

    def register_media(self, path: Path, sid: str = "default") -> str:
        media_id = uuid.uuid4().hex[:12]
        self.media_registry[media_id] = path
        sess = self.session_manager.get_or_create(sid)
        sess.media_registry[media_id] = path
        return media_id

    def telemetry_payload(self, sid: str = "default") -> dict[str, Any]:
        rss_mb = psutil.Process(os.getpid()).memory_info().rss / (1024.0 * 1024.0)
        sess = self.session_manager.get_or_create(sid)
        return {
            "type": "telemetry",
            "ram_mb": round(rss_mb, 1),
            "active_ffmpeg": ProcessRegistry.active_count(),
            "watch_folder_enabled": self.watcher.enabled,
            "mobile_share": self.mobile_share_enabled or self.tunnel.running,
            "progress": sess.progress,
            "logs": list(sess.logs)[-30:],
        }


state = AppState()


def _is_cloud_mode() -> bool:
    return os.environ.get("BEATCUT_MODE", "").strip().lower() == "cloud"


def _is_external_request(request: Request) -> bool:
    if request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for"):
        return True
    host = request.client.host if request.client else "127.0.0.1"
    return host not in ("127.0.0.1", "::1", "localhost", "testclient")


def _is_pin_authorized(request: Request) -> bool:
    if not state.pin_enabled or not _is_external_request(request):
        return True
    tok = request.cookies.get("beatcut_pin_token")
    if tok and tok in state.pin_tokens:
        return True
    hdr_pin = request.headers.get("x-beatcut-pin", "").strip()
    return bool(hdr_pin and secrets.compare_digest(hdr_pin, state.pin_code))


def _require_local_request(request: Request) -> None:
    if _is_cloud_mode() or _is_external_request(request):
        raise HTTPException(status_code=403, detail="Tính năng này chỉ hỗ trợ khi chạy cục bộ trên PC.")


_ENV_LOCAL_CACHE: dict[str, str] | None = None


def _load_env_local() -> dict[str, str]:
    global _ENV_LOCAL_CACHE
    if _ENV_LOCAL_CACHE is None:
        parsed: dict[str, str] = {}
        env_path = PROJECT_ROOT / ".env.local"
        try:
            if env_path.is_file():
                for raw_line in env_path.read_text(encoding="utf-8").splitlines():
                    line = raw_line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    parsed[k.strip()] = v.strip().strip('"').strip("'")
        except Exception:
            parsed = {}
        _ENV_LOCAL_CACHE = parsed
    return _ENV_LOCAL_CACHE


def _get_env_val(key: str, default: str = "") -> str:
    env_v = os.environ.get(key)
    if env_v is not None and env_v.strip():
        return env_v.strip()
    local_v = _load_env_local().get(key)
    if local_v is not None and local_v.strip():
        return local_v.strip()
    return default


def _capcut_lut_roots() -> list[Path]:
    roots: list[Path] = []
    local_app = os.environ.get("LOCALAPPDATA") or ""
    if local_app:
        for rel in (Path(local_app) / "CapCut" / "User Data", Path(local_app) / "CapCut"):
            try:
                if rel.is_dir():
                    res = rel.resolve()
                    if res not in roots:
                        roots.append(res)
            except Exception:
                pass
    return roots


def _get_session(request: Request) -> SessionData:
    sid = state.session_manager.resolve_session_id(request)
    return state.session_manager.get_or_create(sid)


def _trigger_shutdown() -> None:
    state.tunnel.stop()
    ProcessRegistry.terminate_all()
    state.watcher.stop()
    try:
        os.kill(os.getpid(), signal.SIGINT)
    except Exception:
        os._exit(0)


async def _heartbeat_watchdog() -> None:
    while True:
        await asyncio.sleep(0.5)
        if (
            os.environ.get("BEATCUT_NO_AUTOSHUTDOWN") == "1"
            or _is_cloud_mode()
            or state.mobile_share_enabled
            or state.tunnel.running
        ):
            continue
        if (
            state.ever_connected
            and len(state.ws_clients) == 0
            and not state.watcher.enabled
            and state.last_disconnect_time is not None
        ):
            elapsed = time.monotonic() - state.last_disconnect_time
            if elapsed >= state.autoshutdown_grace_sec:
                state.add_log("Không còn kết nối trình duyệt > 4s. Tự động tắt backend để giải phóng RAM...")
                _trigger_shutdown()
                return


async def _session_gc_loop() -> None:
    while True:
        await asyncio.sleep(120)
        try:
            state.session_manager.cleanup_expired(max_age_sec=1800.0)
        except Exception:
            pass


async def _telemetry_broadcaster() -> None:
    while True:
        await asyncio.sleep(0.8)
        if not state.ws_clients:
            continue
        dead: list[WebSocket] = []
        for ws, sid in list(state.ws_clients.items()):
            try:
                await ws.send_json(state.telemetry_payload(sid))
            except Exception:
                dead.append(ws)
        for ws in dead:
            state.ws_clients.pop(ws, None)
            if len(state.ws_clients) == 0:
                state.last_disconnect_time = time.monotonic()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ensure_dir(UPLOADS_DIR)
    ensure_dir(EXPORTS_DIR)
    ensure_dir(DEFAULT_DROP_ZONE)
    ensure_builtin_luts()
    state.add_log("BeatCut Studio Backend đã khởi động sẵn sàng.")
    hb_task = asyncio.create_task(_heartbeat_watchdog())
    tel_task = asyncio.create_task(_telemetry_broadcaster())
    gc_task = asyncio.create_task(_session_gc_loop())
    try:
        yield
    finally:
        hb_task.cancel()
        tel_task.cancel()
        gc_task.cancel()
        state.tunnel.stop()
        state.watcher.stop()
        ProcessRegistry.terminate_all()


app = FastAPI(title="BeatCut Studio", version="1.0.0", lifespan=lifespan)


@app.middleware("http")
async def pin_and_session_guard(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and path not in ("/api/health", "/api/auth/pin"):
        if not _is_pin_authorized(request):
            return JSONResponse(
                status_code=401,
                content={"detail": "Yêu cầu nhập mã PIN 4 số để truy cập từ xa."},
            )
    return await call_next(request)

static_dir = WEBUI_DIR / "static"
ensure_dir(static_dir)
app.mount("/static", StaticFiles(directory=str(WEBUI_DIR)), name="webui")


class LocalLoadReq(BaseModel):
    path: str
    kind: str = Field(pattern="^(video|audio)$")


class LocalPathUploadReq(BaseModel):
    path: str
    kind: Literal["video", "audio"] = "video"


class AnalyzeBeatsReq(BaseModel):
    audio_id: str


class AnalyzeHighlightsReq(BaseModel):
    video_id: str
    preset_name: str = "zero_setup_auto"
    weights: FusionWeights = Field(default_factory=FusionWeights)
    cooldown_sec: float = Field(default=1.5, ge=0.3, le=10.0)


class TimelineBuildReq(BaseModel):
    style_preset: StylePresetId = "instant_clean_cut"
    project_name: str = "BeatCut_Highlight"
    include_sub_beats: bool = False
    highlights: list[HighlightEvent] | None = None
    game_volume: float = Field(default=0.35, ge=0.0, le=2.0)
    music_volume: float = Field(default=1.0, ge=0.0, le=2.0)


class InstantAnalyzeReq(BaseModel):
    video_id: str
    audio_id: str | None = None
    project_name: str = "BeatCut_AnNgay"
    game_volume: float = Field(default=0.35, ge=0.0, le=2.0)
    music_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    aspect_mode: AspectMode = "original"
    impact_mode: ImpactMode = "none"
    pan_x: float = Field(default=0.0, ge=-1.0, le=1.0)
    color_filter: ColorFilterId = "none"
    color_intensity: float = Field(default=0.75, ge=0.0, le=1.0)
    game_audio_offset_ms: int = Field(default=0, ge=-600, le=600)
    music_start_mode: MusicStartMode = "hype_drop"
    music_start_sec: float | None = Field(default=None, ge=0.0)


class SyncTestReq(BaseModel):
    game_audio_offset_ms: int = Field(default=0, ge=-600, le=600)
    game_volume: float = Field(default=0.35, ge=0.0, le=2.0)
    music_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    aspect_mode: AspectMode = "original"
    impact_mode: ImpactMode = "none"
    pan_x: float = Field(default=0.0, ge=-1.0, le=1.0)
    color_filter: ColorFilterId = "none"
    color_intensity: float = Field(default=0.75, ge=0.0, le=1.0)


class AutoSyncReq(BaseModel):
    video_id: str
    start_sec: float = Field(default=0.0, ge=0.0)


class MusicScanReq(BaseModel):
    audio_id: str


class SaveROIReq(BaseModel):
    video_id: str
    timestamp_sec: float = Field(ge=0.0)
    roi_norm: NormalizedROI
    preset_name: str = Field(min_length=1)
    display_name: str | None = None
    game: str = "Custom"


class ExportPreviewReq(BaseModel):
    resolution: str = Field(default="720p_fast", pattern="^(preview_480p|preview|480p|720p_fast|original|720p|1080p)$")
    mode: str = Field(default="hd", pattern="^(preview|hd)$")
    audio_id: str | None = None
    game_audio_offset_ms: int | None = Field(default=None, ge=-600, le=600)
    game_volume: float | None = Field(default=None, ge=0.0, le=2.0)
    music_volume: float | None = Field(default=None, ge=0.0, le=2.0)
    music_start_mode: str | None = Field(default=None)
    music_start_sec: float | None = Field(default=None, ge=0.0)
    aspect_mode: AspectMode | None = None
    impact_mode: ImpactMode | None = None
    pan_x: float | None = Field(default=None, ge=-1.0, le=1.0)
    color_filter: ColorFilterId | None = None
    color_intensity: float | None = Field(default=None, ge=0.0, le=1.0)
    custom_lut_path: str | None = None


class UpdateSegmentsReq(BaseModel):
    keep_segments: list[TimeInterval] = Field(min_length=1)
    audio_id: str | None = None
    project_name: str = "BeatCut_AnNgay"
    game_volume: float = Field(default=0.35, ge=0.0, le=2.0)
    music_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    aspect_mode: AspectMode = "original"
    impact_mode: ImpactMode = "none"
    pan_x: float = Field(default=0.0, ge=-1.0, le=1.0)
    color_filter: ColorFilterId = "none"
    color_intensity: float = Field(default=0.75, ge=0.0, le=1.0)
    game_audio_offset_ms: int = Field(default=0, ge=-600, le=600)
    music_start_mode: MusicStartMode = "hype_drop"
    music_start_sec: float | None = Field(default=None, ge=0.0)


class PreviewFrameReq(BaseModel):
    video_id: str
    timestamp_sec: float = Field(default=0.0, ge=0.0)
    color_filter: ColorFilterId = "ig_plum_rose_matte"
    color_intensity: float = Field(default=0.85, ge=0.0, le=1.0)


class ExportCapCutReq(BaseModel):
    project_name: str | None = None


class WatcherToggleReq(BaseModel):
    enabled: bool
    style_preset: StylePresetId = "drill_velocity_pro"
    game_preset: str = "zero_setup_auto"


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(str(WEBUI_DIR / "index.html"))


@app.get("/favicon.ico")
async def favicon() -> Response:
    ico = WEBUI_DIR / "static" / "icon.ico"
    if ico.is_file():
        return FileResponse(str(ico))
    return Response(status_code=204)


@app.get("/manifest.json")
async def pwa_manifest() -> FileResponse:
    return FileResponse(str(WEBUI_DIR / "manifest.json"), media_type="application/manifest+json")


@app.get("/sw.js")
async def pwa_service_worker() -> FileResponse:
    return FileResponse(
        str(WEBUI_DIR / "sw.js"),
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/", "Cache-Control": "no-cache"},
    )


class PinAuthReq(BaseModel):
    pin: str


class TunnelToggleReq(BaseModel):
    enabled: bool


class TunnelPinReq(BaseModel):
    enabled: bool
    pin: str | None = None


@app.get("/api/health")
async def health(request: Request) -> dict[str, Any]:
    capcut_root = detect_capcut_draft_root()
    capcut_exe = detect_capcut_exe()
    rss_mb = psutil.Process(os.getpid()).memory_info().rss / (1024.0 * 1024.0)
    is_ext = _is_external_request(request)
    return {
        "status": "ok",
        "mode": "cloud" if _is_cloud_mode() else "local",
        "is_external": is_ext,
        "pin_required": bool(state.pin_enabled and is_ext and not _is_pin_authorized(request)),
        "pin_authorized": _is_pin_authorized(request),
        "session_id": state.session_manager.resolve_session_id(request),
        "max_upload_mb": MAX_UPLOAD_BYTES // (1024 * 1024),
        "ram_mb": round(rss_mb, 1),
        "active_ffmpeg": ProcessRegistry.active_count(),
        "capcut_root": str(capcut_root),
        "capcut_installed": (not _is_cloud_mode()) and (capcut_root.is_dir() or capcut_exe is not None),
        "styles": [
            {"id": cfg.id, "label": cfg.label_vi, "description": cfg.description_vi}
            for cfg in STYLE_PRESETS.values()
        ],
    }


@app.post("/api/auth/pin")
async def auth_pin(req: PinAuthReq, response: Response) -> dict[str, Any]:
    if not state.pin_enabled:
        return {"authorized": True}
    if not secrets.compare_digest(req.pin.strip(), state.pin_code):
        raise HTTPException(status_code=401, detail="Mã PIN không chính xác.")
    token = secrets.token_urlsafe(24)
    state.pin_tokens.add(token)
    response.set_cookie("beatcut_pin_token", token, httponly=True, samesite="lax", max_age=86400)
    return {"authorized": True}


def _build_tunnel_status_payload() -> dict[str, Any]:
    port = int(os.environ.get("PORT") or os.environ.get("BEATCUT_PORT", "7860"))
    lan_ip = get_lan_ip()
    lan_url = f"http://{lan_ip}:{port}"
    active_url = state.tunnel.public_url or lan_url
    return {
        "running": state.tunnel.running,
        "public_url": state.tunnel.public_url,
        "lan_url": lan_url,
        "qr_svg": make_qr_svg(active_url),
        "pin_enabled": state.pin_enabled,
        "pin_code": state.pin_code,
        "mobile_share": state.mobile_share_enabled or state.tunnel.running,
    }


@app.get("/api/tunnel/status")
async def api_tunnel_status(request: Request) -> dict[str, Any]:
    if _is_external_request(request) or _is_cloud_mode():
        raise HTTPException(status_code=403, detail="Chỉ khả dụng trên PC localhost.")
    return _build_tunnel_status_payload()


@app.post("/api/tunnel/toggle")
async def api_tunnel_toggle(req: TunnelToggleReq, request: Request) -> dict[str, Any]:
    if _is_external_request(request) or _is_cloud_mode():
        raise HTTPException(status_code=403, detail="Chỉ khả dụng trên PC localhost.")
    port = int(os.environ.get("PORT") or os.environ.get("BEATCUT_PORT", "7860"))
    if req.enabled:
        state.mobile_share_enabled = True
        try:
            url = await asyncio.to_thread(state.tunnel.start, port)
            state.add_log(f"Đã mở Cloudflare Tunnel cho điện thoại: {url}")
        except Exception as exc:
            state.mobile_share_enabled = False
            raise HTTPException(status_code=500, detail=str(exc)) from exc
    else:
        state.tunnel.stop()
        state.mobile_share_enabled = False
        state.add_log("Đã tắt Cloudflare Tunnel.")
    return _build_tunnel_status_payload()


@app.post("/api/tunnel/pin")
async def api_tunnel_pin(req: TunnelPinReq, request: Request) -> dict[str, Any]:
    if _is_external_request(request) or _is_cloud_mode():
        raise HTTPException(status_code=403, detail="Chỉ khả dụng trên PC localhost.")
    state.pin_enabled = bool(req.enabled)
    if req.pin is not None:
        cleaned = re.sub(r"\D", "", req.pin.strip())
        if len(cleaned) != 4:
            raise HTTPException(status_code=400, detail="Mã PIN phải gồm đúng 4 chữ số.")
        state.pin_code = cleaned
        state.pin_tokens.clear()
    elif req.enabled and len(state.pin_code) != 4:
        state.pin_code = f"{secrets.randbelow(10000):04d}"
    state.add_log(f"Khóa PIN truy cập từ xa: {'BẬT (' + state.pin_code + ')' if state.pin_enabled else 'TẮT'}.")
    return _build_tunnel_status_payload()


@app.websocket("/ws/status")
async def ws_status(websocket: WebSocket) -> None:
    sid = websocket.query_params.get("sid") or websocket.cookies.get("beatcut_sid") or "default"
    await websocket.accept()
    state.ws_clients[websocket] = sid
    state.ever_connected = True
    state.last_disconnect_time = None
    try:
        await websocket.send_json(state.telemetry_payload(sid))
        while True:
            msg = await websocket.receive_json()
            if isinstance(msg, dict) and msg.get("type") == "ping":
                await websocket.send_json({"type": "pong"})
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        state.ws_clients.pop(websocket, None)
        if len(state.ws_clients) == 0:
            state.last_disconnect_time = time.monotonic()


BROWSER_SAFE_CONTAINERS = {".mp4", ".m4v", ".mov", ".webm"}
VIDEO_MIME_OVERRIDES = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".ts": "video/mp2t",
}


def needs_browser_proxy(probe: ProbeResult) -> bool:
    """Return True if the file cannot be played directly by the browser at 0s (remux or transcode needed)."""
    return classify_browser_ingest(probe) != "direct"


def normalize_video_with_local_ffmpeg(src_path: Path, out_path: Path, has_audio: bool) -> Path:
    """Transcode emulator / incompatible MP4 into clean H.264 60fps yuv420p + AAC + faststart."""
    ensure_dir(out_path.parent)
    base_args = [
        "-y",
        "-threads",
        "2",
        "-i",
        str(src_path),
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1",
        "-r",
        "60",
        "-fps_mode",
        "cfr",
        "-c:v",
        "libx264",
        "-profile:v",
        "main",
        "-level",
        "4.1",
        "-preset",
        "ultrafast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
    ]
    if has_audio:
        audio_args = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]
        try:
            run_ffmpeg([*base_args, *audio_args, "-movflags", "+faststart", str(out_path)], timeout=240)
            return out_path
        except Exception:
            # Retry without audio if the emulator MP4 audio track is corrupted or silent
            pass
    run_ffmpeg([*base_args, "-an", "-movflags", "+faststart", str(out_path)], timeout=240)
    return out_path


def create_browser_preview_proxy(src_path: Path, out_path: Path, has_audio: bool) -> Path:
    return normalize_video_with_local_ffmpeg(src_path, out_path, has_audio)


def _prepare_video_response_media(src_path: Path, probe: ProbeResult, sid: str = "default") -> tuple[str, bool]:
    """Return `(playback_media_id, proxy_generated)`: 0s direct for MP4/MOV H.264, <1s remux for MKV H.264, else transcode."""
    strategy = classify_browser_ingest(probe)
    if strategy == "direct":
        return "", False

    ensure_dir(WEB_PROXY_DIR)
    if strategy in ("remux_copy", "remux_audio_aac"):
        remux_path = WEB_PROXY_DIR / f"{uuid.uuid4().hex[:8]}_{src_path.stem}_remux.mp4"
        try:
            remux_h264_to_mp4(
                src_path,
                remux_path,
                has_audio=probe.has_audio,
                transcode_audio_aac=(strategy == "remux_audio_aac"),
            )
            remux_mid = state.register_media(remux_path, sid=sid)
            return remux_mid, False
        except Exception:
            safe_delete_temp(remux_path)
            # Fall back to full proxy transcode only if container remux fails

    proxy_path = WEB_PROXY_DIR / f"{uuid.uuid4().hex[:8]}_{src_path.stem}_web.mp4"
    create_browser_preview_proxy(src_path, proxy_path, probe.has_audio)
    proxy_mid = state.register_media(proxy_path, sid=sid)
    return proxy_mid, True


def _spawn_background_proxy_transcode(src_path: Path, safe_name: str, has_audio: bool, sid: str) -> None:
    """Spawn a daemon thread to transcode an unsupported codec without blocking the upload response."""
    def _worker() -> None:
        proxy_path = WEB_PROXY_DIR / f"{uuid.uuid4().hex[:8]}_{src_path.stem}_web.mp4"
        try:
            ensure_dir(WEB_PROXY_DIR)
            create_browser_preview_proxy(src_path, proxy_path, has_audio)
            proxy_mid = state.register_media(proxy_path, sid=sid)
            state.add_log(
                f"Đã tạo xong proxy H.264 nền cho '{safe_name}' (id={proxy_mid}).",
                sid=sid,
            )
        except Exception as exc:
            safe_delete_temp(proxy_path)
            state.add_log(f"Lỗi tạo proxy H.264 nền cho '{safe_name}': {exc}", sid=sid)

    threading.Thread(
        target=_worker,
        name=f"beatcut-proxy-{uuid.uuid4().hex[:6]}",
        daemon=True,
    ).start()


async def _ingest_video_path(
    sess: SessionData,
    sid: str,
    dest: Path,
    safe_name: str,
    *,
    delete_on_probe_error: bool = False,
) -> dict[str, Any]:
    """Probe, register, and classify a video file with zero blocking proxy transcode."""
    try:
        probe = await asyncio.to_thread(probe_media, dest)
    except Exception as exc:
        if delete_on_probe_error:
            safe_delete_temp(dest)
        raise HTTPException(status_code=400, detail=f"File media không hợp lệ: {exc}") from exc

    info = MediaInfo(
        path=str(dest),
        duration_sec=probe.duration_sec,
        width=probe.width,
        height=probe.height,
        fps=probe.fps,
        is_vfr=probe.is_vfr,
        has_audio=probe.has_audio,
        sample_rate=probe.sample_rate,
    )
    mid = state.register_media(dest, sid=sid)
    sess.video_id = mid
    sess.video_info = info
    sess.timeline_spec = None
    sess.highlights = []
    sess.preview_id = None
    if sid == "default":
        state.video_id = mid
        state.video_info = info
        state.timeline_spec = None
        state.highlights = []
        state.preview_id = None

    ingest_mode = classify_browser_ingest(probe)
    playback_mid = mid
    proxy_pending = False

    if ingest_mode == "direct":
        state.add_log(
            f"Đã nạp video: {safe_name} ({info.width}x{info.height} @ {info.fps:.1f}fps, {info.duration_sec:.1f}s)",
            sid=sid,
        )
    elif ingest_mode in ("remux_copy", "remux_audio_aac"):
        ensure_dir(WEB_PROXY_DIR)
        remux_path = WEB_PROXY_DIR / f"{uuid.uuid4().hex[:8]}_{dest.stem}_remux.mp4"
        try:
            await asyncio.to_thread(
                remux_h264_to_mp4,
                dest,
                remux_path,
                has_audio=probe.has_audio,
                transcode_audio_aac=(ingest_mode == "remux_audio_aac"),
            )
            playback_mid = state.register_media(remux_path, sid=sid)
            state.add_log(
                f"Đã nạp video (remux MP4 nhanh): {safe_name} ({info.width}x{info.height} @ {info.fps:.1f}fps, {info.duration_sec:.1f}s)",
                sid=sid,
            )
        except Exception as exc:
            safe_delete_temp(remux_path)
            proxy_pending = True
            _spawn_background_proxy_transcode(dest, safe_name, probe.has_audio, sid)
            state.add_log(
                f"Remux thất bại cho '{safe_name}' ({exc}), đang tạo proxy H.264 ở tiến trình nền.",
                sid=sid,
            )
    else:
        proxy_pending = True
        _spawn_background_proxy_transcode(dest, safe_name, probe.has_audio, sid)
        state.add_log(
            f"Đã nạp video: {safe_name} ({info.width}x{info.height} @ {info.fps:.1f}fps) — đang tạo proxy H.264 nền.",
            sid=sid,
        )

    return {
        "media_id": mid,
        "kind": "video",
        "filename": safe_name,
        "media_url": f"/api/media/{playback_mid}",
        "extracted_from_video": False,
        "proxy_generated": False,
        "proxy_pending": proxy_pending,
        "session_id": sid,
        "info": info.model_dump(),
    }


def _prepare_audio_source(
    src_path: Path,
    display_name: str,
    *,
    cleanup_src_on_extract: bool,
    track_index: int | str = "auto",
) -> tuple[Path, MediaInfo, bool, ObsAudioProbeReport, int | str]:
    """Probe all audio tracks and extract clean 48kHz stereo WAV for video/multi-track sources."""
    probe = probe_media(src_path)
    try:
        report = probe_audio_tracks(src_path)
    except ValueError:
        if cleanup_src_on_extract:
            safe_delete_temp(src_path)
        raise

    is_video_source = src_path.suffix.lower() in VIDEO_CONTAINER_EXTS or probe.has_video
    is_multi_track = len(report.tracks) >= 2
    explicit_track = str(track_index).strip().lower() not in ("", "auto")
    if is_video_source or is_multi_track or explicit_track:
        ensure_dir(EXTRACTED_AUDIO_DIR)
        wav_name = f"{uuid.uuid4().hex[:8]}_{Path(display_name).stem}_extracted.wav"
        wav_path = EXTRACTED_AUDIO_DIR / wav_name
        out_wav, report, selected_track = extract_clean_wav(
            src_path,
            wav_path,
            track_index=track_index,
            probe_report=report,
        )
        # Keep source container alive when >=2 audible tracks (or >=2 tracks) so /api/extract-audio can switch tracks
        if cleanup_src_on_extract and len(report.audible_track_indices) < 2 and len(report.tracks) < 2:
            safe_delete_temp(src_path)
        wprobe = probe_media(out_wav)
        info = MediaInfo(
            path=str(out_wav),
            duration_sec=wprobe.duration_sec or probe.duration_sec,
            width=0,
            height=0,
            fps=0.0,
            is_vfr=False,
            has_audio=True,
            sample_rate=wprobe.sample_rate or 48000,
        )
        return out_wav, info, True, report, selected_track

    info = MediaInfo(
        path=str(src_path),
        duration_sec=probe.duration_sec,
        width=0,
        height=0,
        fps=0.0,
        is_vfr=False,
        has_audio=True,
        sample_rate=probe.sample_rate or 44100,
    )
    return src_path, info, False, report, report.selected_track_index


async def _save_upload_file_to_dest(file: UploadFile, dest: Path) -> None:
    """Stream an UploadFile to disk while enforcing MAX_UPLOAD_BYTES."""
    written = 0
    try:
        with open(dest, "wb") as out:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                written += len(chunk)
                if written > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"File vượt quá giới hạn {MAX_UPLOAD_BYTES // (1024 * 1024)}MB.",
                    )
                out.write(chunk)
    except HTTPException:
        safe_delete_temp(dest)
        await file.close()
        raise
    await file.close()


async def _finalize_audio_ingest(
    sess: SessionData,
    *,
    audio_path: Path,
    info: MediaInfo,
    extracted: bool,
    report: ObsAudioProbeReport,
    selected_track: int | str,
    display_name: str,
    source_path: Path | None,
    source_media_id: str | None = None,
) -> dict[str, Any]:
    """Register ingested/extracted audio, run smart music scan, and build unified API response."""
    sid = sess.session_id
    mid = state.register_media(audio_path, sid=sid)
    src_mid = source_media_id
    if src_mid is None:
        if extracted:
            if source_path is not None and source_path.is_file():
                src_mid = state.register_media(source_path, sid=sid)
        else:
            src_mid = mid

    sess.audio_id = mid
    sess.audio_info = info
    scan = await asyncio.to_thread(scan_music_smart, audio_path)
    sess.music_scan = scan
    if sess.timeline_spec is not None:
        sess.timeline_spec.audio = info.model_copy(deep=True)
        if sess.timeline_spec.music_start_mode != "manual":
            sess.timeline_spec.audio_offset_sec = float(scan.hype_drop_start_sec)
    if sid == "default":
        state.audio_id = mid
        state.audio_info = info
        state.music_scan = scan
        if state.timeline_spec is not None and state.timeline_spec is not sess.timeline_spec:
            state.timeline_spec.audio = info.model_copy(deep=True)
            if state.timeline_spec.music_start_mode != "manual":
                state.timeline_spec.audio_offset_sec = float(scan.hype_drop_start_sec)

    track_label = "gộp (mix)" if selected_track == "mix" else f"Track {int(selected_track) + 1}"
    if extracted:
        state.add_log(
            f"Đã tách nhạc WAV 48kHz ({track_label}) từ '{display_name}' -> hết im lặng {scan.silence_end_sec:.1f}s, đoạn sung {scan.hype_drop_start_sec:.1f}s.",
            sid=sid,
        )
    else:
        state.add_log(
            f"Đã nạp nhạc: {display_name} -> hết im lặng {scan.silence_end_sec:.1f}s, đoạn sung {scan.hype_drop_start_sec:.1f}s.",
            sid=sid,
        )

    return {
        "media_id": mid,
        "source_media_id": src_mid,
        "filename": audio_path.name if extracted else display_name,
        "media_url": f"/api/media/{mid}",
        "extracted_from_video": extracted,
        "audio_tracks": [t.to_dict() for t in report.tracks],
        "audible_track_indices": list(report.audible_track_indices),
        "selected_track_index": selected_track,
        "all_silent": report.all_silent,
        "session_id": sid,
        "music_scan": scan.model_dump(),
        "info": info.model_dump(),
    }


@app.post("/api/upload")
async def upload_media(
    request: Request,
    kind: str = Form(...),
    file: UploadFile = File(...),
) -> dict[str, Any]:
    if kind not in ("video", "audio"):
        raise HTTPException(status_code=400, detail="kind phải là 'video' hoặc 'audio'")
    sess = _get_session(request)
    sid = sess.session_id
    ensure_dir(sess.uploads_dir)
    safe_name = _safe_filename(file.filename or "upload.bin")
    dest = sess.uploads_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"

    await _save_upload_file_to_dest(file, dest)

    if kind == "video":
        try:
            probe = await asyncio.to_thread(probe_media, dest)
        except Exception as exc:
            safe_delete_temp(dest)
            raise HTTPException(status_code=400, detail=f"File media không hợp lệ: {exc}") from exc

        info = MediaInfo(
            path=str(dest),
            duration_sec=probe.duration_sec,
            width=probe.width,
            height=probe.height,
            fps=probe.fps,
            is_vfr=probe.is_vfr,
            has_audio=probe.has_audio,
            sample_rate=probe.sample_rate,
        )
        mid = state.register_media(dest, sid=sid)
        sess.video_id = mid
        sess.video_info = info
        sess.timeline_spec = None
        sess.highlights = []
        sess.preview_id = None
        if sid == "default":
            state.video_id = mid
            state.video_info = info
            state.timeline_spec = None
            state.highlights = []
            state.preview_id = None
        proxy_mid, proxy_generated = await asyncio.to_thread(_prepare_video_response_media, dest, probe, sid)
        playback_mid = proxy_mid or mid
        if proxy_generated:
            state.add_log(
                f"Đã nạp video: {safe_name} ({info.width}x{info.height} @ {info.fps:.1f}fps) + tạo proxy H.264 xem trước.",
                sid=sid,
            )
        else:
            state.add_log(
                f"Đã nạp video: {safe_name} ({info.width}x{info.height} @ {info.fps:.1f}fps, {info.duration_sec:.1f}s)",
                sid=sid,
            )
        return {
            "media_id": mid,
            "kind": kind,
            "filename": safe_name,
            "media_url": f"/api/media/{playback_mid}",
            "extracted_from_video": False,
            "proxy_generated": proxy_generated,
            "session_id": sid,
            "info": info.model_dump(),
        }

    try:
        audio_path, info, extracted, report, selected_track = await asyncio.to_thread(
            _prepare_audio_source,
            dest,
            safe_name,
            cleanup_src_on_extract=True,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        safe_delete_temp(dest)
        raise HTTPException(status_code=400, detail=f"Không thể nạp/tách âm thanh từ file: {exc}") from exc

    payload = await _finalize_audio_ingest(
        sess,
        audio_path=audio_path,
        info=info,
        extracted=extracted,
        report=report,
        selected_track=selected_track,
        display_name=safe_name,
        source_path=dest,
    )
    payload["kind"] = kind
    return payload


@app.post("/api/upload/raw")
async def upload_media_raw(
    request: Request,
    kind: str = "video",
    filename: str | None = None,
) -> dict[str, Any]:
    """Stream raw request body in 4MB chunks directly to disk without SpooledTemporaryFile or blocking proxy transcode."""
    if kind not in ("video", "audio"):
        raise HTTPException(status_code=400, detail="kind phải là 'video' hoặc 'audio'")

    raw_hdr_name = request.headers.get("x-filename", "").strip()
    if raw_hdr_name:
        chosen_name = urllib.parse.unquote(raw_hdr_name).strip()
    elif filename and filename.strip():
        chosen_name = filename.strip()
    else:
        chosen_name = "upload.mp4" if kind == "video" else "upload.wav"
    safe_name = _safe_filename(chosen_name)

    sess = _get_session(request)
    sid = sess.session_id
    ensure_dir(sess.uploads_dir)
    dest = sess.uploads_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"

    written = 0
    buf = bytearray()
    try:
        with open(dest, "wb") as out:
            async for chunk in request.stream():
                if not chunk:
                    continue
                written += len(chunk)
                if written > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail=f"File vượt quá giới hạn {MAX_UPLOAD_BYTES // (1024 * 1024)}MB.",
                    )
                buf.extend(chunk)
                if len(buf) >= RAW_UPLOAD_FLUSH_BYTES:
                    out.write(buf)
                    buf.clear()
            if buf:
                out.write(buf)
                buf.clear()
        if written == 0:
            raise HTTPException(status_code=400, detail="File rỗng (không có dữ liệu).")
    except BaseException:
        safe_delete_temp(dest)
        raise

    if kind == "video":
        return await _ingest_video_path(sess, sid, dest, safe_name, delete_on_probe_error=True)

    try:
        audio_path, info, extracted, report, selected_track = await asyncio.to_thread(
            _prepare_audio_source,
            dest,
            safe_name,
            cleanup_src_on_extract=True,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        safe_delete_temp(dest)
        raise HTTPException(status_code=400, detail=f"Không thể nạp/tách âm thanh từ file: {exc}") from exc

    payload = await _finalize_audio_ingest(
        sess,
        audio_path=audio_path,
        info=info,
        extracted=extracted,
        report=report,
        selected_track=selected_track,
        display_name=safe_name,
        source_path=dest,
    )
    payload["kind"] = kind
    return payload


@app.post("/api/upload/local-path")
async def upload_media_local_path(req: LocalPathUploadReq, request: Request) -> dict[str, Any]:
    """Zero-copy local file ingest for App PC (strictly restricted to localhost requests)."""
    _require_local_request(request)
    raw_path = req.path.strip()
    if not raw_path:
        raise HTTPException(status_code=400, detail="Đường dẫn file không được để trống.")
    p = Path(raw_path)
    if not p.is_file():
        raise HTTPException(status_code=404, detail=f"Không tìm thấy file: {raw_path}")

    ext = p.suffix.lower()
    if req.kind == "video":
        if ext not in RAW_VIDEO_EXTS:
            raise HTTPException(status_code=400, detail=f"Định dạng video không được hỗ trợ: {ext or '(trống)'}")
    else:
        if ext not in LOCAL_AUDIO_EXTS:
            raise HTTPException(status_code=400, detail=f"Định dạng âm thanh không được hỗ trợ: {ext or '(trống)'}")

    sess = _get_session(request)
    sid = sess.session_id
    safe_name = _safe_filename(p.name)

    if req.kind == "video":
        return await _ingest_video_path(sess, sid, p, safe_name, delete_on_probe_error=False)

    try:
        audio_path, info, extracted, report, selected_track = await asyncio.to_thread(
            _prepare_audio_source,
            p,
            p.name,
            cleanup_src_on_extract=False,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Không thể nạp/tách âm thanh từ file: {exc}") from exc

    payload = await _finalize_audio_ingest(
        sess,
        audio_path=audio_path,
        info=info,
        extracted=extracted,
        report=report,
        selected_track=selected_track,
        display_name=p.name,
        source_path=p,
    )
    payload["kind"] = req.kind
    return payload


@app.post("/api/extract-audio")
async def extract_audio_endpoint(request: Request) -> dict[str, Any]:
    """Extract clean 48kHz stereo WAV from uploaded file or existing source_media_id, with track selection."""
    sess = _get_session(request)
    content_type = (request.headers.get("content-type") or "").lower()
    upload_file: UploadFile | None = None
    source_media_id: str | None = request.query_params.get("source_media_id")
    track_index: int | str = request.query_params.get("track_index") or "auto"

    if "application/json" in content_type:
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"JSON không hợp lệ: {exc}") from exc
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="Payload JSON phải là object.")
        if body.get("source_media_id"):
            source_media_id = str(body["source_media_id"])
        if body.get("track_index") is not None:
            track_index = body["track_index"]
    else:
        form = await request.form()
        raw_file = form.get("file")
        if raw_file is not None and hasattr(raw_file, "read") and getattr(raw_file, "filename", ""):
            upload_file = raw_file  # type: ignore[assignment]
        if form.get("source_media_id"):
            source_media_id = str(form.get("source_media_id"))
        if form.get("track_index") is not None and str(form.get("track_index")).strip() != "":
            track_index = str(form.get("track_index"))

    if upload_file is not None:
        ensure_dir(sess.uploads_dir)
        safe_name = _safe_filename(upload_file.filename or "upload.bin")
        dest = sess.uploads_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"
        await _save_upload_file_to_dest(upload_file, dest)
        try:
            audio_path, info, extracted, report, selected_track = await asyncio.to_thread(
                _prepare_audio_source,
                dest,
                safe_name,
                cleanup_src_on_extract=False,
                track_index=track_index,
            )
        except ValueError as exc:
            safe_delete_temp(dest)
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            safe_delete_temp(dest)
            raise HTTPException(status_code=400, detail=f"Không thể tách âm thanh từ file: {exc}") from exc

        return await _finalize_audio_ingest(
            sess,
            audio_path=audio_path,
            info=info,
            extracted=extracted,
            report=report,
            selected_track=selected_track,
            display_name=safe_name,
            source_path=dest,
        )

    if source_media_id:
        src_path = _resolve_media_path(sess, source_media_id)
        if src_path is None or not src_path.is_file():
            raise HTTPException(status_code=404, detail="Không tìm thấy file nguồn để tách/đổi track âm thanh.")
        safe_name = src_path.name
        try:
            audio_path, info, extracted, report, selected_track = await asyncio.to_thread(
                _prepare_audio_source,
                src_path,
                safe_name,
                cleanup_src_on_extract=False,
                track_index=track_index,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Không thể tách track âm thanh: {exc}") from exc

        return await _finalize_audio_ingest(
            sess,
            audio_path=audio_path,
            info=info,
            extracted=extracted,
            report=report,
            selected_track=selected_track,
            display_name=safe_name,
            source_path=src_path,
            source_media_id=source_media_id,
        )

    raise HTTPException(status_code=400, detail="Cần gửi file upload hoặc source_media_id.")


@app.post("/api/load-local")
async def load_local(req: LocalLoadReq) -> dict[str, Any]:
    p = Path(req.path)
    if not p.is_file():
        raise HTTPException(status_code=404, detail=f"Không tìm thấy file: {req.path}")
    if req.kind == "video":
        probe = await asyncio.to_thread(probe_media, p)
        info = MediaInfo(
            path=str(p),
            duration_sec=probe.duration_sec,
            width=probe.width,
            height=probe.height,
            fps=probe.fps,
            is_vfr=probe.is_vfr,
            has_audio=probe.has_audio,
            sample_rate=probe.sample_rate,
        )
        mid = state.register_media(p)
        state.video_id = mid
        state.video_info = info
        state.timeline_spec = None
        state.highlights = []
        state.preview_id = None
        proxy_mid, proxy_generated = await asyncio.to_thread(_prepare_video_response_media, p, probe)
        playback_mid = proxy_mid or mid
        return {
            "media_id": mid,
            "kind": req.kind,
            "filename": p.name,
            "media_url": f"/api/media/{playback_mid}",
            "extracted_from_video": False,
            "proxy_generated": proxy_generated,
            "info": info.model_dump(),
        }

    try:
        audio_path, info, extracted, report, selected_track = await asyncio.to_thread(
            _prepare_audio_source,
            p,
            p.name,
            cleanup_src_on_extract=False,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Không thể nạp/tách âm thanh từ file: {exc}") from exc

    mid = state.register_media(audio_path)
    src_mid = state.register_media(p) if extracted else mid
    state.audio_id = mid
    state.audio_info = info
    scan = await asyncio.to_thread(scan_music_smart, audio_path)
    state.music_scan = scan
    return {
        "media_id": mid,
        "source_media_id": src_mid,
        "kind": req.kind,
        "filename": audio_path.name if extracted else p.name,
        "media_url": f"/api/media/{mid}",
        "extracted_from_video": extracted,
        "audio_tracks": [t.to_dict() for t in report.tracks],
        "audible_track_indices": list(report.audible_track_indices),
        "selected_track_index": selected_track,
        "all_silent": report.all_silent,
        "music_scan": scan.model_dump(),
        "info": info.model_dump(),
    }


@app.get("/api/media/{media_id}")
async def stream_media(media_id: str, request: Request, download: int = 0) -> Response:
    sess = _get_session(request)
    path = sess.media_registry.get(media_id)
    if path is None and sess.session_id == "default":
        path = state.media_registry.get(media_id)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy media.")
    file_size = path.stat().st_size
    ext = path.suffix.lower()
    mime = VIDEO_MIME_OVERRIDES.get(ext) or mimetypes.guess_type(str(path))[0]
    media_type = mime or "application/octet-stream"

    base_headers = {"Accept-Ranges": "bytes", "Cache-Control": "no-cache"}
    if download:
        base_headers["Content-Disposition"] = f'attachment; filename="{path.name}"'

    range_header = request.headers.get("range")
    if not range_header:
        return FileResponse(str(path), media_type=media_type, headers=base_headers)

    match = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
    if not match or (not match.group(1) and not match.group(2)):
        return FileResponse(str(path), media_type=media_type, headers=base_headers)
    if not match.group(1):
        suffix_len = int(match.group(2))
        if suffix_len <= 0 or file_size <= 0:
            return Response(status_code=416, headers={"Content-Range": f"bytes */{file_size}"})
        start = max(0, file_size - suffix_len)
        end = file_size - 1
    else:
        start = int(match.group(1))
        end = int(match.group(2)) if match.group(2) else file_size - 1
        end = min(end, file_size - 1)
    if start > end or start >= file_size:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{file_size}"})
    length = end - start + 1

    def _iter_file():
        with open(path, "rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(256 * 1024, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk

    headers = {
        "Content-Range": f"bytes {start}-{end}/{file_size}",
        "Accept-Ranges": "bytes",
        "Content-Length": str(length),
        "Cache-Control": "no-cache",
    }
    return StreamingResponse(_iter_file(), status_code=206, media_type=media_type, headers=headers)


class VideoNormalizeReq(BaseModel):
    video_id: str


@app.post("/api/video/normalize")
async def api_normalize_video(request: Request, req: VideoNormalizeReq) -> dict[str, Any]:
    sess = _get_session(request)
    sid = sess.session_id
    src_path = sess.media_registry.get(req.video_id)
    if src_path is None and sid == "default":
        src_path = state.media_registry.get(req.video_id)
    if src_path is None or not src_path.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy file video cần chuẩn hóa.")

    orig_probe = await asyncio.to_thread(probe_media, src_path)
    ensure_dir(WEB_PROXY_DIR)
    norm_path = WEB_PROXY_DIR / f"norm_{uuid.uuid4().hex[:10]}.mp4"
    try:
        await asyncio.to_thread(normalize_video_with_local_ffmpeg, src_path, norm_path, orig_probe.has_audio)
        norm_probe = await asyncio.to_thread(probe_media, norm_path)
    except Exception as exc:
        safe_delete_temp(norm_path)
        raise HTTPException(status_code=500, detail=f"Lỗi FFmpeg chuẩn hóa video: {exc}") from exc

    norm_info = MediaInfo(
        path=str(norm_path),
        duration_sec=norm_probe.duration_sec,
        width=norm_probe.width,
        height=norm_probe.height,
        fps=norm_probe.fps,
        is_vfr=norm_probe.is_vfr,
        has_audio=norm_probe.has_audio,
        sample_rate=norm_probe.sample_rate,
    )
    new_id = state.register_media(norm_path, sid=sid)
    sess.video_id = new_id
    sess.video_info = norm_info
    if sid == "default":
        state.video_id = new_id
        state.video_info = norm_info
    state.add_log(
        f"Đã chuẩn hóa video ({orig_probe.codec_video or 'unknown'} -> H.264 CFR 60fps).",
        sid=sid,
    )
    return {
        "media_id": new_id,
        "media_url": f"/api/media/{new_id}",
        "normalized": True,
        "original_codec": orig_probe.codec_video,
        "info": norm_info.model_dump(),
    }


@app.get("/api/presets/games")
async def get_game_presets() -> dict[str, Any]:
    presets = list_presets()
    return {"presets": [p.model_dump() for p in presets]}


@app.post("/api/analyze/beats")
async def api_analyze_beats(req: AnalyzeBeatsReq) -> dict[str, Any]:
    path = state.media_registry.get(req.audio_id)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Chưa nạp file nhạc.")
    state.set_progress("beats", 2.0, "Bắt đầu tách nhịp HPSS + Sub-Bass...")
    state.add_log("Đang phân tích nhịp nhạc Drill / Remix...")
    try:
        res = await asyncio.to_thread(
            analyze_beats,
            path,
            progress_cb=lambda pct, msg: state.set_progress("beats", pct, msg),
        )
    except Exception as exc:
        state.set_progress("error", 0.0, f"Lỗi phân tích nhạc: {exc}")
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    state.beat_analysis = res
    if state.audio_info is None:
        probe = await asyncio.to_thread(probe_media, path)
        state.audio_info = MediaInfo(
            path=str(path), duration_sec=res.duration_sec, width=0, height=0,
            fps=0.0, is_vfr=False, has_audio=True, sample_rate=probe.sample_rate or 44100,
        )
    state.add_log(f"Nhạc: {res.bpm:.1f} BPM, {len(res.beats)} nhịp ({sum(1 for b in res.beats if b.kind == 'MEGA_DROP')} MEGA_DROP).")
    return res.model_dump()


@app.post("/api/analyze/highlights")
async def api_analyze_highlights(req: AnalyzeHighlightsReq) -> dict[str, Any]:
    path = state.media_registry.get(req.video_id)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Chưa nạp file video game.")
    preset = load_preset(req.preset_name)
    state.set_progress("highlights", 2.0, "Đang quét highlight đa tín hiệu...")
    state.add_log(f"Bắt đầu quét highlight (Preset: {req.preset_name})...")
    try:
        v_info, highlights = await asyncio.to_thread(
            detect_highlights,
            path,
            preset=preset,
            weights=req.weights,
            cooldown_sec=req.cooldown_sec,
            progress_cb=lambda pct, msg: state.set_progress("highlights", pct, msg),
        )
    except Exception as exc:
        state.set_progress("error", 0.0, f"Lỗi quét highlight: {exc}")
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    state.video_info = v_info
    state.highlights = highlights
    state.add_log(f"Phát hiện {len(highlights)} pha highlight (đã khóa frame 60fps).")
    return {"video_info": v_info.model_dump(), "highlights": [h.model_dump() for h in highlights]}


@app.post("/api/music/scan")
async def api_music_scan(req: MusicScanReq) -> dict[str, Any]:
    path = state.media_registry.get(req.audio_id)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Chưa nạp file nhạc.")
    scan = await asyncio.to_thread(scan_music_smart, path)
    state.music_scan = scan
    return scan.model_dump()


def _resolve_media_path(sess: SessionData, media_id: str) -> Path | None:
    path = sess.media_registry.get(media_id)
    if path is None and sess.session_id == "default":
        path = state.media_registry.get(media_id)
    return path


def _resolve_audio_info_for_session(sess: SessionData, audio_id: str | None) -> MediaInfo | None:
    if audio_id:
        if audio_id == sess.audio_id and sess.audio_info and sess.audio_info.path and Path(sess.audio_info.path).is_file():
            return sess.audio_info
        path = _resolve_media_path(sess, audio_id)
        if path is not None and path.is_file():
            probe = probe_media(path)
            if probe.has_audio:
                return MediaInfo(
                    path=str(path),
                    duration_sec=probe.duration_sec,
                    width=0,
                    height=0,
                    fps=0.0,
                    is_vfr=False,
                    has_audio=True,
                    sample_rate=probe.sample_rate or 48000,
                )
    if sess.audio_info and sess.audio_info.path and Path(sess.audio_info.path).is_file():
        return sess.audio_info
    if sess.session_id == "default" and state.audio_info and state.audio_info.path and Path(state.audio_info.path).is_file():
        return state.audio_info
    return None


@app.post("/api/instant/analyze")
async def api_instant_analyze(req: InstantAnalyzeReq, request: Request) -> dict[str, Any]:
    """Linear 1.0x 'Ăn Ngay' pipeline: strip banners/black screens, keep chronological gameplay, zero speed-ramp."""
    sess = _get_session(request)
    sid = sess.session_id
    vpath = _resolve_media_path(sess, req.video_id)
    if vpath is None or not vpath.is_file():
        raise HTTPException(status_code=404, detail="Chưa nạp file video game.")

    audio_info = sess.audio_info if sid != "default" else (sess.audio_info or state.audio_info)
    scan = sess.music_scan if sid != "default" else (sess.music_scan or state.music_scan)
    if req.audio_id:
        apath = _resolve_media_path(sess, req.audio_id)
        if apath and apath.is_file():
            ap = await asyncio.to_thread(probe_media, apath)
            audio_info = MediaInfo(
                path=str(apath),
                duration_sec=ap.duration_sec,
                width=0,
                height=0,
                fps=0.0,
                is_vfr=False,
                has_audio=ap.has_audio,
                sample_rate=ap.sample_rate or 44100,
            )
            if scan is None or Path(scan.audio_path) != apath:
                scan = await asyncio.to_thread(scan_music_smart, apath)
                sess.music_scan = scan
                if sid == "default":
                    state.music_scan = scan

    state.set_progress("instant", 2.0, "Đang quét banner DIỆT LIÊN HOÀN / HIGHLIGHT / màn đen...", sid=sid)
    state.add_log("Bắt đầu chế độ Ăn Ngay (1.0x tuyến tính, không tua chậm, không lặp cảnh)...", sid=sid)
    try:
        async with state.job_queue.slot(
            on_wait=lambda pos: state.set_progress("queue", 1.0, f"Đang xếp hàng vị trí #{pos}...", sid=sid)
        ):
            v_info, bad_segs = await asyncio.to_thread(
                detect_bad_segments,
                vpath,
                progress_cb=lambda pct, msg: state.set_progress("instant", pct, msg, sid=sid),
            )
            keep_segs = invert_bad_to_keep_segments(bad_segs, v_info.duration_sec)
            total_keep = sum(max(0.0, k.end - k.start) for k in keep_segs)

            resolved_audio_offset = 0.0
            if audio_info and audio_info.path:
                if req.music_start_mode == "manual":
                    raw_start = max(0.0, float(req.music_start_sec or 0.0))
                    if audio_info.duration_sec and audio_info.duration_sec > 1.0:
                        raw_start = min(raw_start, max(0.0, audio_info.duration_sec - 1.0))
                    resolved_audio_offset = raw_start
                elif req.music_start_mode == "hype_drop":
                    scan = await asyncio.to_thread(
                        scan_music_smart,
                        audio_info.path,
                        target_video_duration=total_keep,
                    )
                    sess.music_scan = scan
                    if sid == "default":
                        state.music_scan = scan
                    resolved_audio_offset = scan.hype_drop_start_sec
                elif scan is not None:
                    resolved_audio_offset = scan.vocal_or_beat_in_sec or scan.silence_end_sec

            spec = build_instant_clean_timeline(
                video_info=v_info,
                audio_info=audio_info,
                keep_segments=keep_segs,
                project_name=req.project_name,
                game_volume=req.game_volume,
                music_volume=req.music_volume,
                aspect_mode=req.aspect_mode,
                impact_mode=req.impact_mode,
                pan_x=req.pan_x,
                color_filter=req.color_filter,
                color_intensity=req.color_intensity,
                game_audio_offset_ms=req.game_audio_offset_ms,
                music_start_mode=req.music_start_mode,
                audio_offset_sec=resolved_audio_offset,
            )
    except Exception as exc:
        state.set_progress("error", 0.0, f"Lỗi chế độ Ăn Ngay: {exc}", sid=sid)
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    sess.video_info = v_info
    sess.highlights = []
    sess.timeline_spec = spec
    if sid == "default":
        state.video_info = v_info
        state.highlights = []
        state.timeline_spec = spec
    state.set_progress("ready", 100.0, f"Xong Ăn Ngay 1.0x: {len(spec.segments)} đoạn sạch ({spec.total_duration_sec:.2f}s).", sid=sid)
    state.add_log(
        f"Ăn Ngay 1.0x [{req.aspect_mode}]: loại {len(bad_segs)} đoạn banner, giữ {len(spec.segments)} đoạn sạch "
        f"({spec.total_duration_sec:.2f}s), nhạc vào từ {spec.audio_offset_sec:.2f}s.",
        sid=sid,
    )
    return {
        "bad_segments": [b.model_dump() for b in bad_segs],
        "keep_segments": [k.model_dump() for k in keep_segs],
        "music_scan": scan.model_dump() if scan else None,
        "timeline": spec.model_dump(),
    }


def _build_and_store_timeline(req: TimelineBuildReq) -> TimelineSpec:
    if req.style_preset == "instant_clean_cut":
        if state.timeline_spec is not None and state.timeline_spec.style_preset == "instant_clean_cut":
            state.timeline_spec.game_volume = req.game_volume
            state.timeline_spec.music_volume = req.music_volume
            state.timeline_spec.project_name = req.project_name
            return state.timeline_spec
        raise HTTPException(status_code=400, detail="Hãy bấm Phân tích chế độ Ăn Ngay trước.")

    if state.video_info is None or state.audio_info is None or state.beat_analysis is None:
        raise HTTPException(status_code=400, detail="Cần phân tích nhạc và video trước khi ghép timeline.")
    if req.highlights is not None:
        state.highlights = req.highlights
    spec = build_timeline(
        video_info=state.video_info,
        audio_info=state.audio_info,
        beat_analysis=state.beat_analysis,
        highlights=state.highlights,
        style_preset=req.style_preset,
        project_name=req.project_name,
        include_sub_beats=req.include_sub_beats,
    )
    state.timeline_spec = spec
    state.set_progress("ready", 100.0, f"Đã ghép {len(spec.segments)} clip chuẩn nhịp.")
    state.add_log(f"Đã ghép {len(spec.segments)} clip theo style '{req.style_preset}' (tổng {spec.total_duration_sec:.2f}s).")
    return spec


@app.post("/api/timeline/build")
async def api_timeline_build(req: TimelineBuildReq) -> dict[str, Any]:
    spec = _build_and_store_timeline(req)
    return spec.model_dump()


@app.post("/api/timeline/rematch")
async def api_timeline_rematch(req: TimelineBuildReq) -> dict[str, Any]:
    spec = _build_and_store_timeline(req)
    return spec.model_dump()


@app.get("/api/roi/frame")
async def api_roi_frame(video_id: str, t: float = 0.0) -> Response:
    path = state.media_registry.get(video_id)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy video.")
    try:
        jpeg = await asyncio.to_thread(grab_frame_jpeg, path, t)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return Response(content=jpeg, media_type="image/jpeg")


@app.post("/api/roi/save")
async def api_roi_save(req: SaveROIReq) -> dict[str, Any]:
    path = state.media_registry.get(req.video_id)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy video.")
    try:
        preset = await asyncio.to_thread(
            save_roi_preset,
            path,
            req.timestamp_sec,
            req.roi_norm,
            req.preset_name,
            req.display_name,
            req.game,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    state.add_log(f"Đã lưu mẫu ROI mới: {preset.display_name} ({preset.name}.json)")
    return {"preset": preset.model_dump()}


@app.post("/api/audio/auto-sync")
async def api_audio_auto_sync(req: AutoSyncReq, request: Request) -> dict[str, Any]:
    sess = _get_session(request)
    sid = sess.session_id
    path = _resolve_media_path(sess, req.video_id)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Chưa nạp video để tự canh chỉnh tiếng súng.")
    state.set_progress("autosync", 20.0, "Đang quét tương quan tiếng súng & khung hình (100Hz)...", sid=sid)
    try:
        async with state.job_queue.slot(
            on_wait=lambda pos: state.set_progress("queue", 1.0, f"Đang xếp hàng vị trí #{pos}...", sid=sid)
        ):
            est = await asyncio.to_thread(auto_estimate_av_offset, path, start_sec=req.start_sec)
    except Exception as exc:
        state.set_progress("error", 0.0, f"Lỗi Auto-Sync: {exc}", sid=sid)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    state.set_progress("ready", 100.0, est.message, sid=sid)
    state.add_log(f"Auto-Sync: {est.message} (độ tin cậy {est.confidence * 100:.0f}%)", sid=sid)
    return est.model_dump()


HIGHLIGHT_JOBS_LOCK = threading.Lock()
HIGHLIGHT_JOBS: dict[str, dict[str, Any]] = {}
HIGHLIGHT_SESSION_ACTIVE_JOB: dict[str, str] = {}


def _apply_highlight_overrides(spec: Any, req: ExportPreviewReq, sess: SessionData | None = None) -> None:
    audio_attached_or_changed = False
    if sess is not None:
        resolved_audio = _resolve_audio_info_for_session(sess, req.audio_id)
        if resolved_audio is not None:
            cur_path_str = spec.audio.path if spec.audio else ""
            cur_valid = bool(cur_path_str and Path(cur_path_str).is_file())
            if not cur_valid or Path(cur_path_str).resolve() != Path(resolved_audio.path).resolve():
                spec.audio = resolved_audio.model_copy(deep=True)
                audio_attached_or_changed = True
    if req.game_audio_offset_ms is not None:
        spec.game_audio_offset_ms = req.game_audio_offset_ms
    if req.game_volume is not None and math.isfinite(float(req.game_volume)):
        spec.game_volume = float(req.game_volume)
    if req.music_volume is not None and math.isfinite(float(req.music_volume)):
        spec.music_volume = float(req.music_volume)
    if req.aspect_mode is not None:
        spec.aspect_mode = req.aspect_mode
    if req.impact_mode is not None:
        spec.impact_mode = req.impact_mode
    if req.pan_x is not None and math.isfinite(float(req.pan_x)):
        spec.pan_x = float(req.pan_x)
    if req.color_filter is not None:
        spec.color_filter = req.color_filter
    if req.color_intensity is not None and math.isfinite(float(req.color_intensity)):
        spec.color_intensity = float(req.color_intensity)
    # Manual Music Trim Lock: ALWAYS honor explicit music_start_sec without auto-detect overwrite
    if req.music_start_mode == "manual" or req.music_start_sec is not None:
        if req.music_start_sec is not None and math.isfinite(float(req.music_start_sec)):
            raw_start = max(0.0, float(req.music_start_sec))
            audio_dur = float(spec.audio.duration_sec) if spec.audio and spec.audio.duration_sec else 0.0
            if audio_dur > 1.0:
                raw_start = min(raw_start, max(0.0, audio_dur - 1.0))
            spec.audio_offset_sec = round(raw_start, 3)
        spec.music_start_mode = "manual"
    elif sess is not None and audio_attached_or_changed:
        scan = sess.music_scan if sess.session_id != "default" else (sess.music_scan or state.music_scan)
        if scan is not None:
            eff_mode = req.music_start_mode or spec.music_start_mode or "hype_drop"
            if eff_mode == "hype_drop":
                raw_start = float(scan.hype_drop_start_sec or 0.0)
            else:
                raw_start = float(scan.vocal_or_beat_in_sec or scan.silence_end_sec or 0.0)
            audio_dur = float(spec.audio.duration_sec) if spec.audio and spec.audio.duration_sec else 0.0
            if audio_dur > 1.0:
                raw_start = min(max(0.0, raw_start), max(0.0, audio_dur - 1.0))
            spec.audio_offset_sec = round(raw_start, 3)
            if eff_mode in ("hype_drop", "skip_silence"):
                spec.music_start_mode = eff_mode


@app.post("/api/highlight/render")
async def api_highlight_render(req: ExportPreviewReq, request: Request) -> dict[str, Any]:
    sess = _get_session(request)
    sid = sess.session_id
    base_spec = sess.timeline_spec if sid != "default" else (sess.timeline_spec or state.timeline_spec)
    if base_spec is None or not base_spec.segments:
        raise HTTPException(status_code=400, detail="Timeline trống, hãy quét cắt cảnh trước.")
    if sess.preview_path and Path(base_spec.video.path).resolve() == Path(sess.preview_path).resolve():
        raise HTTPException(
            status_code=400,
            detail="Không được dùng lại video đã lưu làm nguồn xuất mới.",
        )

    spec = base_spec.model_copy(deep=True)
    _apply_highlight_overrides(spec, req, sess=sess)

    # Cancel any prior active highlight render for this session (0 zombie ffmpeg)
    with HIGHLIGHT_JOBS_LOCK:
        prev_job_id = HIGHLIGHT_SESSION_ACTIVE_JOB.pop(sid, None)
        prev_job = HIGHLIGHT_JOBS.get(prev_job_id) if prev_job_id else None
    if prev_job_id and prev_job and prev_job.get("state") in ("queued", "running"):
        ev = prev_job.get("_cancel_event")
        if isinstance(ev, threading.Event):
            ev.set()
        cancel_ffmpeg_job(prev_job_id)
        with HIGHLIGHT_JOBS_LOCK:
            prev_job["state"] = "cancelled"
            prev_job["stage_text"] = "Đã hủy quá trình xử lý"

    resolution = "preview_480p" if req.mode == "preview" else req.resolution
    out_dir = sess.exports_dir if sid != "default" else EXPORTS_DIR
    ensure_dir(out_dir)
    prefix = "hl_preview" if req.mode == "preview" else "highlight"
    out_name = f"{prefix}_{uuid.uuid4().hex[:8]}.mp4"
    out_path = out_dir / out_name
    total_sec = float(sum(s.target_duration_sec for s in spec.segments) or spec.total_duration_sec)
    job_id = uuid.uuid4().hex[:12]
    cancel_event = threading.Event()

    job_record: dict[str, Any] = {
        "job_id": job_id,
        "state": "queued",
        "percent": 0,
        "speed": "",
        "eta_sec": None,
        "current_sec": 0.0,
        "total_sec": round(total_sec, 3),
        "stage_text": "Đang chuẩn bị video...",
        "output_url": None,
        "download_url": None,
        "preview_id": None,
        "error_message": None,
        "error_detail": None,
        "_cancel_event": cancel_event,
    }
    with HIGHLIGHT_JOBS_LOCK:
        HIGHLIGHT_JOBS[job_id] = job_record
        HIGHLIGHT_SESSION_ACTIVE_JOB[sid] = job_id

    state.set_progress("export_preview", 0.0, "Đang chuẩn bị video...", sid=sid)

    def _telemetry_update(info: dict[str, Any]) -> None:
        pct_i = int(round(float(info.get("percent", 0))))
        with HIGHLIGHT_JOBS_LOCK:
            if job_record["state"] == "cancelled":
                return
            job_record["state"] = "running"
            job_record["percent"] = max(0, min(99, pct_i)) if info.get("percent", 0) < 100 else 100
            job_record["speed"] = str(info.get("speed") or "")
            job_record["eta_sec"] = info.get("eta_sec")
            job_record["current_sec"] = float(info.get("current_sec") or 0.0)
            job_record["stage_text"] = str(info.get("stage_text") or f"Đang ghép video... {pct_i}%")
        state.set_progress("export_preview", float(job_record["percent"]), job_record["stage_text"], sid=sid)

    def _worker() -> None:
        try:
            with HIGHLIGHT_JOBS_LOCK:
                if cancel_event.is_set() or job_record["state"] == "cancelled":
                    job_record["state"] = "cancelled"
                    return
                job_record["state"] = "running"
                job_record["stage_text"] = "Đang ghép video... 0%"
            render_preview_mp4(
                spec,
                out_path,
                resolution=resolution,
                telemetry_cb=_telemetry_update,
                job_id=job_id,
                cancel_event=cancel_event,
                watchdog_sec=15.0,
                custom_lut_path=req.custom_lut_path,
            )
            if cancel_event.is_set():
                safe_delete_temp(out_path)
                with HIGHLIGHT_JOBS_LOCK:
                    job_record["state"] = "cancelled"
                    job_record["stage_text"] = "Đã hủy quá trình xử lý"
                return
            if not out_path.is_file() or out_path.stat().st_size <= 0:
                raise RuntimeError("Không tạo được file video đầu ra.")

            pid = state.register_media(out_path, sid=sid)
            sess.preview_id = pid
            sess.preview_path = out_path
            if sid == "default":
                state.preview_id = pid
                state.preview_path = out_path
            with HIGHLIGHT_JOBS_LOCK:
                job_record["state"] = "done"
                job_record["percent"] = 100
                job_record["eta_sec"] = 0
                job_record["current_sec"] = round(total_sec, 3)
                job_record["stage_text"] = "Hoàn tất xử lý video!"
                job_record["preview_id"] = pid
                job_record["output_url"] = f"/api/media/{pid}"
                job_record["download_url"] = f"/api/media/{pid}?download=1"
            state.set_progress("export_preview", 100.0, "Hoàn tất xử lý video!", sid=sid)
            state.add_log(f"Render xong Highlight ({resolution}): {out_name}", sid=sid)
        except FFmpegCancelledError:
            safe_delete_temp(out_path)
            with HIGHLIGHT_JOBS_LOCK:
                job_record["state"] = "cancelled"
                job_record["stage_text"] = "Đã hủy quá trình xử lý"
            state.set_progress("ready", 0.0, "Đã hủy quá trình xử lý", sid=sid)
        except Exception as exc:
            safe_delete_temp(out_path)
            detail = str(exc)
            first_line = detail.splitlines()[0] if detail else "Lỗi xử lý video."
            with HIGHLIGHT_JOBS_LOCK:
                if job_record["state"] != "cancelled":
                    job_record["state"] = "error"
                    job_record["error_message"] = first_line
                    job_record["error_detail"] = detail
                    job_record["stage_text"] = f"Lỗi: {first_line}"
            state.set_progress("error", 0.0, f"Lỗi: {first_line}", sid=sid)
            state.add_log(f"Lỗi render Highlight: {detail}", sid=sid)
        finally:
            with HIGHLIGHT_JOBS_LOCK:
                if HIGHLIGHT_SESSION_ACTIVE_JOB.get(sid) == job_id:
                    HIGHLIGHT_SESSION_ACTIVE_JOB.pop(sid, None)
            gc.collect()

    threading.Thread(target=_worker, name=f"hl-render-{job_id}", daemon=True).start()
    return {
        "job_id": job_id,
        "state": "queued",
        "total_sec": round(total_sec, 3),
        "mode": req.mode,
    }


@app.get("/api/highlight/status/{job_id}")
async def api_highlight_status(job_id: str) -> dict[str, Any]:
    with HIGHLIGHT_JOBS_LOCK:
        job = HIGHLIGHT_JOBS.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Không tìm thấy tiến trình render.")
        return {k: v for k, v in job.items() if not k.startswith("_")}


@app.post("/api/highlight/cancel/{job_id}")
async def api_highlight_cancel(job_id: str) -> dict[str, Any]:
    with HIGHLIGHT_JOBS_LOCK:
        job = HIGHLIGHT_JOBS.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Không tìm thấy tiến trình render.")
        ev = job.get("_cancel_event")
        if isinstance(ev, threading.Event):
            ev.set()
        job["state"] = "cancelled"
        job["stage_text"] = "Đã hủy quá trình xử lý"
    killed = cancel_ffmpeg_job(job_id)
    return {"job_id": job_id, "state": "cancelled", "killed": killed, "ok": True}


@app.post("/api/export/preview")
async def api_export_preview(req: ExportPreviewReq, request: Request) -> dict[str, Any]:
    sess = _get_session(request)
    sid = sess.session_id
    spec = sess.timeline_spec if sid != "default" else (sess.timeline_spec or state.timeline_spec)
    if spec is None or not spec.segments:
        raise HTTPException(status_code=400, detail="Timeline trống, hãy phân tích và ghép nhịp trước.")
    if sess.preview_path and Path(spec.video.path).resolve() == Path(sess.preview_path).resolve():
        raise HTTPException(
            status_code=400,
            detail="Không được dùng lại Preview MP4 đã áp bộ lọc làm nguồn xuất mới.",
        )
    _apply_highlight_overrides(spec, req, sess=sess)

    out_dir = sess.exports_dir if sid != "default" else EXPORTS_DIR
    ensure_dir(out_dir)
    out_name = f"preview_{uuid.uuid4().hex[:8]}.mp4"
    out_path = out_dir / out_name
    state.set_progress("export_preview", 0.0, "Đang chuẩn bị video...", sid=sid)
    state.add_log(f"Bắt đầu render Preview MP4 ({req.resolution})...", sid=sid)
    try:
        async with state.job_queue.slot(
            on_wait=lambda pos: state.set_progress("queue", 0.0, f"Đang xếp hàng vị trí #{pos}...", sid=sid)
        ):
            await asyncio.to_thread(
                render_preview_mp4,
                spec,
                out_path,
                resolution="preview_480p" if req.mode == "preview" else req.resolution,
                progress_cb=lambda pct, msg: state.set_progress("export_preview", pct, msg, sid=sid),
                watchdog_sec=15.0,
                custom_lut_path=req.custom_lut_path,
            )
        if not out_path.is_file() or out_path.stat().st_size <= 0:
            raise RuntimeError("Không tạo được file video đầu ra.")
    except FFmpegCancelledError as exc:
        safe_delete_temp(out_path)
        state.set_progress("ready", 0.0, "Đã hủy quá trình xử lý", sid=sid)
        raise HTTPException(status_code=499, detail=str(exc)) from exc
    except Exception as exc:
        safe_delete_temp(out_path)
        state.set_progress("error", 0.0, f"Lỗi render Preview MP4: {exc}", sid=sid)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        gc.collect()

    pid = state.register_media(out_path, sid=sid)
    sess.preview_id = pid
    sess.preview_path = out_path
    if sid == "default":
        state.preview_id = pid
        state.preview_path = out_path
    state.add_log(f"Render xong Preview MP4: {out_name}", sid=sid)
    return {
        "preview_id": pid,
        "preview_url": f"/api/media/{pid}",
        "download_url": f"/api/media/{pid}?download=1",
        "output_path": str(out_path),
    }


def _render_single_preview_frame_jpeg(
    video_path: Path,
    timestamp_sec: float,
    color_filter: ColorFilterId,
    color_intensity: float,
) -> bytes:
    """Render 1 graded JPEG frame via FFmpeg stdout pipe (low RAM, zero temp files)."""
    import subprocess

    ffmpeg_bin = find_ffmpeg()
    chain = build_color_filter_chain(color_filter, color_intensity)
    cmd = [ffmpeg_bin, "-hide_banner", "-nostdin", "-ss", f"{max(0.0, timestamp_sec):.3f}", "-i", str(video_path)]
    if chain:
        cmd.extend([
            "-filter_complex",
            f"[0:v]scale='min(960,iw)':-2:flags=fast_bilinear[v0];[v0]{chain}[vout]",
            "-map",
            "[vout]",
        ])
    else:
        cmd.extend(["-vf", "scale='min(960,iw)':-2:flags=fast_bilinear"])
    cmd.extend(["-frames:v", "1", "-q:v", "3", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"])

    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
    res = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, creationflags=flags, timeout=25)
    if res.returncode != 0 or not res.stdout:
        err = res.stderr.decode("utf-8", errors="replace").splitlines()[-5:]
        raise RuntimeError("Không trích được khung hình xem màu: " + " | ".join(err))
    return res.stdout


@app.post("/api/preview-frame")
async def api_preview_frame(req: PreviewFrameReq, request: Request) -> Response:
    sess = _get_session(request)
    path = _resolve_media_path(sess, req.video_id)
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="Không tìm thấy Video Game để xem màu thật.")
    try:
        jpeg_bytes = await asyncio.to_thread(
            _render_single_preview_frame_jpeg,
            path,
            req.timestamp_sec,
            req.color_filter,
            req.color_intensity,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return Response(content=jpeg_bytes, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.post("/api/export/sync-test")
async def api_export_sync_test(req: SyncTestReq, request: Request) -> dict[str, Any]:
    """Render first 5 seconds of first clean gameplay segment for rapid A/V offset tuning."""
    sess = _get_session(request)
    sid = sess.session_id
    v_info = sess.video_info if sid != "default" else (sess.video_info or state.video_info)
    if v_info is None:
        raise HTTPException(status_code=400, detail="Chưa nạp Video Game để thử sync 5s.")

    base_spec = sess.timeline_spec if sid != "default" else (sess.timeline_spec or state.timeline_spec)
    if base_spec is not None and base_spec.segments and base_spec.video.path == v_info.path:
        first_seg = base_spec.segments[0]
        start_s = first_seg.source_start_sec
        end_s = min(v_info.duration_sec, start_s + min(5.0, first_seg.source_duration_sec))
        audio_info = base_spec.audio
        audio_off = base_spec.audio_offset_sec
    else:
        start_s = 0.0
        end_s = min(v_info.duration_sec, 5.0)
        audio_info = sess.audio_info if sid != "default" else (sess.audio_info or state.audio_info)
        audio_off = 0.0

    if end_s - start_s < 0.25:
        raise HTTPException(status_code=400, detail="Video quá ngắn để thử sync 5s.")

    test_spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=audio_info,
        keep_segments=[TimeInterval(start=start_s, end=end_s, label="sync_test")],
        project_name="SyncTest_5s",
        game_volume=req.game_volume,
        music_volume=req.music_volume,
        aspect_mode=req.aspect_mode,
        color_filter=req.color_filter,
        color_intensity=req.color_intensity,
        game_audio_offset_ms=req.game_audio_offset_ms,
        audio_offset_sec=audio_off,
    )

    out_dir = sess.exports_dir if sid != "default" else EXPORTS_DIR
    ensure_dir(out_dir)
    out_name = f"synctest_{uuid.uuid4().hex[:8]}.mp4"
    out_path = out_dir / out_name
    state.set_progress("sync_test", 5.0, f"Đang xuất thử Sync 5s (offset {req.game_audio_offset_ms:+d}ms)...", sid=sid)
    try:
        async with state.job_queue.slot(
            on_wait=lambda pos: state.set_progress("queue", 1.0, f"Đang xếp hàng vị trí #{pos}...", sid=sid)
        ):
            await asyncio.to_thread(
                render_preview_mp4,
                test_spec,
                out_path,
                resolution="720p",
                progress_cb=lambda pct, msg: state.set_progress("sync_test", pct, msg, sid=sid),
                watchdog_sec=15.0,
            )
    except Exception as exc:
        safe_delete_temp(out_path)
        state.set_progress("error", 0.0, f"Lỗi Thử Sync 5s: {exc}", sid=sid)
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    pid = state.register_media(out_path, sid=sid)
    sess.preview_id = pid
    sess.preview_path = out_path
    if sid == "default":
        state.preview_id = pid
        state.preview_path = out_path
    state.add_log(f"Xong Thử Sync 5s (offset {req.game_audio_offset_ms:+d}ms): {out_name}", sid=sid)
    return {
        "preview_id": pid,
        "preview_url": f"/api/media/{pid}",
        "download_url": f"/api/media/{pid}?download=1",
        "output_path": str(out_path),
    }


@app.post("/api/instant/update-segments")
async def api_instant_update_segments(req: UpdateSegmentsReq, request: Request) -> dict[str, Any]:
    """Rebuild TimelineSpec cleanly from interactively toggled/nudged cut-map segments."""
    sess = _get_session(request)
    sid = sess.session_id
    v_info = sess.video_info if sid != "default" else (sess.video_info or state.video_info)
    if v_info is None:
        raise HTTPException(status_code=400, detail="Chưa nạp Video Game.")
    base_spec = sess.timeline_spec if sid != "default" else (sess.timeline_spec or state.timeline_spec)
    resolved_audio = _resolve_audio_info_for_session(sess, req.audio_id)
    audio_attached_or_changed = False
    if resolved_audio is not None:
        cur_path_str = base_spec.audio.path if (base_spec and base_spec.audio) else ""
        cur_valid = bool(cur_path_str and Path(cur_path_str).is_file())
        if not cur_valid or Path(cur_path_str).resolve() != Path(resolved_audio.path).resolve():
            audio_attached_or_changed = True
        audio_info = resolved_audio.model_copy(deep=True)
    else:
        audio_info = base_spec.audio if base_spec else (sess.audio_info if sid != "default" else state.audio_info)
    if req.music_start_sec is not None:
        audio_off = max(0.0, float(req.music_start_sec))
    elif audio_attached_or_changed and req.music_start_mode != "manual":
        scan = sess.music_scan if sid != "default" else (sess.music_scan or state.music_scan)
        if scan is not None:
            audio_off = (
                float(scan.hype_drop_start_sec or 0.0)
                if req.music_start_mode == "hype_drop"
                else float(scan.vocal_or_beat_in_sec or scan.silence_end_sec or 0.0)
            )
        else:
            audio_off = base_spec.audio_offset_sec if base_spec else 0.0
    else:
        audio_off = base_spec.audio_offset_sec if base_spec else 0.0
    if audio_info and audio_info.duration_sec and audio_info.duration_sec > 1.0:
        audio_off = min(max(0.0, audio_off), max(0.0, audio_info.duration_sec - 1.0))
    try:
        spec = build_instant_clean_timeline(
            video_info=v_info,
            audio_info=audio_info,
            keep_segments=req.keep_segments,
            project_name=req.project_name,
            game_volume=req.game_volume,
            music_volume=req.music_volume,
            aspect_mode=req.aspect_mode,
            impact_mode=req.impact_mode,
            pan_x=req.pan_x,
            color_filter=req.color_filter,
            color_intensity=req.color_intensity,
            game_audio_offset_ms=req.game_audio_offset_ms,
            music_start_mode=req.music_start_mode,
            audio_offset_sec=audio_off,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    sess.timeline_spec = spec
    if sid == "default":
        state.timeline_spec = spec
    return {"timeline": spec.model_dump()}


def _parse_bool_flag(val: Any, default: bool = False) -> bool:
    if isinstance(val, bool):
        return val
    if val is None:
        return default
    s = str(val).strip().lower()
    if s in ("1", "true", "yes", "on"):
        return True
    if s in ("0", "false", "no", "off", ""):
        return False
    return default


def _resolve_ai_env_defaults() -> tuple[str, str, str]:
    api_key = (
        _get_env_val("QWEN_API_KEY", "")
        or _get_env_val("AI_API_KEY", "")
        or _get_env_val("DEEPSEEK_API_KEY", "")
    )
    base_url = (
        _get_env_val("AI_BASE_URL", "")
        or _get_env_val("QWEN_BASE_URL", "")
        or _get_env_val("DEEPSEEK_BASE_URL", "")
        or "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
    )
    model = (
        _get_env_val("AI_MODEL", "")
        or _get_env_val("QWEN_MODEL", "")
        or _get_env_val("DEEPSEEK_MODEL", "")
        or "qwen-flash"
    )
    return api_key, base_url, model


def _is_dashscope_url(base_url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(base_url).hostname or "").lower()
        return host in ("dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com")
    except Exception:
        return False


def _is_allowed_ai_base_url(base_url: str) -> bool:
    low = base_url.strip().lower()
    if low.startswith("https://"):
        return True
    return low.startswith("http://localhost") or low.startswith("http://127.0.0.1")


@app.post("/api/analyze-neural")
async def api_analyze_neural(request: Request) -> dict[str, Any]:
    sess = _get_session(request)
    sid = sess.session_id
    content_type = (request.headers.get("content-type") or "").lower()

    audio_file: UploadFile | None = None
    audio_id: str | None = None
    clip_duration_sec = 20.0
    beat_model = "small0"
    enable_lyrics = False
    whisper_model = "base"
    force_dsp = False
    start_sec_override: float | None = None

    if "multipart/form-data" in content_type or "application/x-www-form-urlencoded" in content_type:
        form = await request.form()
        up = form.get("audio_file")
        if hasattr(up, "read") and getattr(up, "filename", None):
            audio_file = up  # type: ignore[assignment]
        audio_id = str(form.get("audio_id") or "").strip() or None
        if form.get("clip_duration_sec") is not None:
            clip_duration_sec = float(form.get("clip_duration_sec"))  # type: ignore[arg-type]
        if form.get("beat_model"):
            beat_model = str(form.get("beat_model")).strip()
        enable_lyrics = _parse_bool_flag(form.get("enable_lyrics"), False)
        if form.get("whisper_model"):
            whisper_model = str(form.get("whisper_model")).strip()
        force_dsp = _parse_bool_flag(form.get("force_dsp"), False)
        if form.get("start_sec_override") not in (None, ""):
            start_sec_override = float(form.get("start_sec_override"))  # type: ignore[arg-type]
    else:
        try:
            body = await request.json()
            if not isinstance(body, dict):
                body = {}
        except Exception:
            body = {}
        audio_id = str(body.get("audio_id") or "").strip() or None
        if body.get("clip_duration_sec") is not None:
            clip_duration_sec = float(body["clip_duration_sec"])
        if body.get("beat_model"):
            beat_model = str(body["beat_model"]).strip()
        enable_lyrics = _parse_bool_flag(body.get("enable_lyrics"), False)
        if body.get("whisper_model"):
            whisper_model = str(body["whisper_model"]).strip()
        force_dsp = _parse_bool_flag(body.get("force_dsp"), False)
        if body.get("start_sec_override") is not None:
            start_sec_override = float(body["start_sec_override"])

    clip_duration_sec = max(1.0, min(120.0, float(clip_duration_sec)))
    tmp_dir = (sess.uploads_dir if sid != "default" else UPLOADS_DIR) / f"nrl_{uuid.uuid4().hex[:8]}"
    created_tmp = False
    target_audio: Path | None = None

    try:
        if audio_file is not None:
            ensure_dir(tmp_dir)
            target_audio = tmp_dir / _safe_filename(audio_file.filename or "audio.wav")
            with open(target_audio, "wb") as f:
                f.write(await audio_file.read())
            created_tmp = True
        else:
            lookup_id = audio_id or sess.audio_id or (state.audio_id if sid == "default" else None)
            reg_path = _resolve_media_path(sess, lookup_id) if lookup_id else None
            if reg_path is None or not reg_path.is_file():
                raise HTTPException(status_code=400, detail="Chưa có file nhạc để phân tích Neural.")
            target_audio = reg_path

        state.set_progress("neural", 5.0, "Đang chạy pipeline phân tích nhịp Neural tuần tự...", sid=sid)
        async with NEURAL_SEMAPHORE:
            rss_before = psutil.Process(os.getpid()).memory_info().rss / (1024.0 * 1024.0)
            result = await asyncio.to_thread(
                analyze_audio_neural_pipeline,
                target_audio,
                clip_duration_sec=clip_duration_sec,
                beat_model=beat_model,
                enable_lyrics=enable_lyrics,
                whisper_model=whisper_model,
                force_dsp=force_dsp,
                start_sec_override=start_sec_override,
            )
            rss_after = psutil.Process(os.getpid()).memory_info().rss / (1024.0 * 1024.0)

        stage_stats = result.get("stageStats") or {}
        for st_name, st_info in stage_stats.items():
            if isinstance(st_info, dict) and "elapsed_sec" in st_info:
                state.add_log(
                    f"[Neural:{st_name}] {st_info.get('elapsed_sec', 0)}s | peak RSS {st_info.get('peak_rss_mb', 0)} MB",
                    sid=sid,
                )
        state.add_log(
            f"[Neural] Hoàn tất {result.get('bpm')} BPM, drop={result.get('dropTime')}s (parent RSS {rss_before:.1f}->{rss_after:.1f} MB).",
            sid=sid,
        )
        state.set_progress("neural", 100.0, "Phân tích nhịp Neural hoàn tất.", sid=sid)
        return result
    finally:
        if audio_file is not None:
            try:
                await audio_file.close()
            except Exception:
                pass
        if created_tmp and tmp_dir.exists():
            safe_delete_temp(tmp_dir)
        gc.collect()


async def _handle_ai_config() -> dict[str, Any]:
    key, base_url, model = _resolve_ai_env_defaults()
    return {"configured": bool(key), "baseUrl": base_url, "model": model}


async def _proxy_ai_chat(request: Request, body: dict[str, Any]) -> Any:
    _require_local_request(request)
    env_key, env_base_url, env_model = _resolve_ai_env_defaults()
    ui_key = str(body.get("apiKey") or "").strip()
    api_key = ui_key or env_key
    if not api_key:
        raise HTTPException(status_code=400, detail="Chưa có AI API Key (nhập trên giao diện hoặc .env.local).")

    base_url = str(body.get("baseUrl") or env_base_url).strip()
    if not _is_allowed_ai_base_url(base_url):
        raise HTTPException(status_code=400, detail="Base URL của AI phải bắt đầu bằng https:// (hoặc localhost).")
    model = str(body.get("model") or env_model).strip()
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        raise HTTPException(status_code=400, detail="Thiếu messages gửi AI.")

    upstream_url = f"{base_url.rstrip('/')}/chat/completions"
    payload: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": float(body.get("temperature", 0.3)),
    }
    if body.get("max_tokens") is not None:
        try:
            payload["max_tokens"] = max(64, min(16384, int(body["max_tokens"])))
        except (TypeError, ValueError):
            pass
    if body.get("response_format"):
        payload["response_format"] = body["response_format"]
    if _is_dashscope_url(base_url) and body.get("enable_thinking") is not None:
        payload["enable_thinking"] = bool(body["enable_thinking"])

    def _call_upstream() -> Any:
        req = urllib.request.Request(
            upstream_url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {api_key}",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=45) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))

    try:
        return await asyncio.to_thread(_call_upstream)
    except urllib.error.HTTPError as exc:
        err_detail = ""
        try:
            err_detail = exc.read().decode("utf-8", errors="replace")[:400]
        except Exception:
            err_detail = ""
        status_code = exc.code if exc.code in (400, 401, 403, 404, 422, 429) else 502
        msg = f"AI endpoint lỗi HTTP {exc.code}."
        if err_detail:
            msg = f"{msg} {err_detail}"
        raise HTTPException(status_code=status_code, detail=msg) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Không kết nối được AI endpoint ({type(exc).__name__}).") from exc


@app.get("/api/ai/config")
async def api_ai_config() -> dict[str, Any]:
    return await _handle_ai_config()


@app.post("/api/ai/chat")
async def api_ai_chat(request: Request, body: dict[str, Any]) -> Any:
    return await _proxy_ai_chat(request, body)


@app.get("/api/deepseek/config")
async def api_deepseek_config() -> dict[str, Any]:
    return await _handle_ai_config()


@app.post("/api/deepseek/chat")
async def api_deepseek_chat(request: Request, body: dict[str, Any]) -> Any:
    return await _proxy_ai_chat(request, body)


@app.post("/api/lyrics/whisper")
async def api_lyrics_whisper(request: Request) -> dict[str, Any]:
    _require_local_request(request)
    has_faster = importlib.util.find_spec("faster_whisper") is not None
    has_openai_whisper = importlib.util.find_spec("whisper") is not None
    if not has_faster and not has_openai_whisper:
        raise HTTPException(
            status_code=501,
            detail="Chưa cài faster-whisper. Chạy: .venv\\Scripts\\pip install faster-whisper (hoặc dán lời / .lrc trực tiếp).",
        )

    sess = _get_session(request)
    content_type = (request.headers.get("content-type") or "").lower()
    audio_file: UploadFile | None = None
    audio_id: str | None = None
    start_sec = 0.0
    duration_sec = 0.0
    model_size = "base"

    if "multipart/form-data" in content_type or "application/x-www-form-urlencoded" in content_type:
        form = await request.form()
        up = form.get("audio_file")
        if hasattr(up, "read") and getattr(up, "filename", None):
            audio_file = up  # type: ignore[assignment]
        audio_id = str(form.get("audio_id") or "").strip() or None
        if form.get("start_sec") not in (None, ""):
            start_sec = float(form.get("start_sec"))  # type: ignore[arg-type]
        if form.get("duration_sec") not in (None, ""):
            duration_sec = float(form.get("duration_sec"))  # type: ignore[arg-type]
        if form.get("model_size"):
            model_size = str(form.get("model_size")).strip()
    else:
        try:
            body = await request.json()
            if not isinstance(body, dict):
                body = {}
        except Exception:
            body = {}
        audio_id = str(body.get("audio_id") or "").strip() or None
        if body.get("start_sec") is not None:
            start_sec = float(body["start_sec"])
        if body.get("duration_sec") is not None:
            duration_sec = float(body["duration_sec"])
        if body.get("model_size"):
            model_size = str(body["model_size"]).strip()

    tmp_dir = (sess.uploads_dir if sess.session_id != "default" else UPLOADS_DIR) / f"wsp_{uuid.uuid4().hex[:8]}"
    tmp_audio: Path | None = None
    created_tmp = False
    try:
        if audio_file is not None:
            ensure_dir(tmp_dir)
            tmp_audio = tmp_dir / _safe_filename(audio_file.filename or "audio.mp3")
            with open(tmp_audio, "wb") as f:
                f.write(await audio_file.read())
            created_tmp = True
        else:
            lookup_id = audio_id or sess.audio_id or (state.audio_id if sess.session_id == "default" else None)
            reg_path = _resolve_media_path(sess, lookup_id) if lookup_id else None
            if reg_path is None or not reg_path.is_file():
                raise HTTPException(status_code=400, detail="Chưa có file nhạc để tách lời Whisper.")
            tmp_audio = reg_path

        if has_faster:
            eff_dur = float(duration_sec)
            if eff_dur <= 0.0:
                probe = await asyncio.to_thread(probe_media, tmp_audio)
                eff_dur = max(1.0, float(probe.duration_sec or 30.0) - max(0.0, start_sec))
            async with NEURAL_SEMAPHORE:
                res = await asyncio.to_thread(
                    transcribe_clip_subprocess,
                    tmp_audio,
                    start_sec=max(0.0, start_sec),
                    duration_sec=eff_dur,
                    model_size=model_size,
                )
            return res

        def _transcribe_fallback() -> list[dict[str, Any]]:
            assert tmp_audio is not None
            import whisper  # type: ignore

            model = whisper.load_model("base", device="cpu")
            res = model.transcribe(str(tmp_audio), fp16=False)
            return [
                {"start": round(float(s["start"]), 3), "end": round(float(s["end"]), 3), "text": str(s["text"]).strip()}
                for s in res.get("segments", [])
                if str(s.get("text", "")).strip()
            ]

        async with NEURAL_SEMAPHORE:
            segments = await asyncio.to_thread(_transcribe_fallback)
        return {"segments": segments}
    finally:
        if audio_file is not None:
            try:
                await audio_file.close()
            except Exception:
                pass
        if created_tmp and tmp_dir.exists():
            safe_delete_temp(tmp_dir)
        gc.collect()


@app.get("/api/capcut/luts")
async def api_capcut_luts(request: Request) -> list[dict[str, str]]:
    _require_local_request(request)
    roots = _capcut_lut_roots()
    found: list[dict[str, str]] = []
    seen: set[str] = set()
    for root in roots:
        root_depth = len(root.parts)
        for dirpath, dirnames, filenames in os.walk(root):
            cur = Path(dirpath)
            if len(cur.parts) - root_depth >= 8:
                dirnames[:] = []
            for fn in filenames:
                if fn.lower().endswith(".cube"):
                    fp = str((cur / fn).resolve())
                    if fp not in seen:
                        seen.add(fp)
                        found.append({"name": fn, "path": fp})
                        if len(found) >= 200:
                            return found
    return found


@app.get("/api/capcut/lut-file")
async def api_capcut_lut_file(request: Request, path: str) -> Response:
    _require_local_request(request)
    roots = _capcut_lut_roots()
    try:
        target = Path(path).resolve()
    except Exception as exc:
        raise HTTPException(status_code=403, detail="Đường dẫn LUT không hợp lệ.") from exc
    if target.suffix.lower() != ".cube" or not target.is_file():
        raise HTTPException(status_code=403, detail="Chỉ cho phép đọc file .cube hợp lệ.")
    if not any(target.is_relative_to(r) for r in roots):
        raise HTTPException(status_code=403, detail="Đường dẫn nằm ngoài thư mục CapCut PC cho phép.")
    if target.stat().st_size > 4 * 1024 * 1024:
        raise HTTPException(status_code=403, detail="File LUT vượt quá 4 MB.")
    return Response(content=target.read_text(encoding="utf-8", errors="replace"), media_type="text/plain; charset=utf-8")


@app.post("/api/dual-photo/save")
async def api_dual_photo_save(
    request: Request,
    file: UploadFile = File(...),
) -> dict[str, Any]:
    """Save WebCodecs-exported 2-Photo MP4 directly onto PC exports/ for instant playback & CapCut access."""
    sess = _get_session(request)
    sid = sess.session_id
    out_dir = sess.exports_dir if sid != "default" else EXPORTS_DIR
    ensure_dir(out_dir)
    out_name = f"dual_photo_{uuid.uuid4().hex[:8]}.mp4"
    out_path = out_dir / out_name

    written = 0
    try:
        with open(out_path, "wb") as f:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                written += len(chunk)
                if written > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="File xuất quá giới hạn upload.")
                f.write(chunk)
    except HTTPException:
        safe_delete_temp(out_path)
        raise
    except Exception as exc:
        safe_delete_temp(out_path)
        raise HTTPException(status_code=500, detail=f"Lỗi lưu file MP4 2 Ảnh: {exc}") from exc
    finally:
        try:
            await file.close()
        except Exception:
            pass

    pid = state.register_media(out_path, sid=sid)
    sess.preview_id = pid
    sess.preview_path = out_path
    if sid == "default":
        state.preview_id = pid
        state.preview_path = out_path
    state.add_log(f"Đã lưu MP4 2 Ảnh Giật Mờ (GPU WebCodecs): {out_name}", sid=sid)
    return {
        "preview_id": pid,
        "preview_url": f"/api/media/{pid}",
        "download_url": f"/api/media/{pid}?download=1",
        "output_path": str(out_path),
        "engine": "webcodecs_gpu",
    }


@app.post("/api/dual-photo/export")
async def api_dual_photo_export(
    request: Request,
    top_image: UploadFile = File(...),
    bottom_image: UploadFile | None = File(None),
    audio_file: UploadFile | None = File(None),
    audio_id: str | None = Form(None),
    top_transform: str = Form('{"panX":0,"panY":0,"zoom":1}'),
    bottom_transform: str = Form('{"panX":0,"panY":0,"zoom":1}'),
    duration_sec: float = Form(20.0),
    beat_times: str = Form("[]"),
    photo1_key_times: str = Form("[]"),
    photo2_beat_times: str = Form("[]"),
    kick_times: str = Form(""),
    bpm: float = Form(0.0),
    drop_time: float = Form(6.0),
    pulse_strength: PulseStrength = Form("medium"),
    flash_intensity: float = Form(1.0),
    photo2_keep_original_color: bool = Form(True),
    photo2_smooth_tilt: bool = Form(True),
    vignette_enabled: bool = Form(True),
    transition_style: TransitionStyle = Form("double_flash"),
    photo1_motion_strength: str = Form("medium"),
    quality: DualQuality = Form("720p30"),
    color_filter: ColorFilterId = Form("film_vintage_sharp"),
    color_intensity: float = Form(0.85),
    music_volume: float = Form(1.0),
    music_start_sec: float = Form(0.0),
    recipe_json: str = Form(""),
    captions_json: str = Form(""),
) -> dict[str, Any]:
    """FFmpeg PC local fallback/primary renderer for 2 Ảnh Giật Mờ (H.264 yuv420p + AAC stereo)."""
    sess = _get_session(request)
    sid = sess.session_id
    job_dir = (sess.uploads_dir if sid != "default" else UPLOADS_DIR) / f"dual_{uuid.uuid4().hex[:8]}"
    ensure_dir(job_dir)
    out_dir = sess.exports_dir if sid != "default" else EXPORTS_DIR
    ensure_dir(out_dir)
    out_name = f"dual_photo_{uuid.uuid4().hex[:8]}.mp4"
    out_path = out_dir / out_name

    try:
        top_p = job_dir / _safe_filename(top_image.filename or "top.png")
        with open(top_p, "wb") as f:
            f.write(await top_image.read())
        if bottom_image is not None and (bottom_image.filename or ""):
            bot_p = job_dir / _safe_filename(bottom_image.filename or "bottom.png")
            with open(bot_p, "wb") as f:
                f.write(await bottom_image.read())
        else:
            bot_p = top_p

        audio_p: Path | None = None
        if audio_file is not None and (audio_file.filename or ""):
            raw_aud = job_dir / _safe_filename(audio_file.filename or "music.wav")
            with open(raw_aud, "wb") as f:
                f.write(await audio_file.read())
            audio_p, _, _, _, _ = await asyncio.to_thread(
                _prepare_audio_source, raw_aud, raw_aud.name, cleanup_src_on_extract=True
            )
        elif audio_id:
            audio_p = _resolve_media_path(sess, audio_id)

        top_xf = json.loads(top_transform or "{}")
        bot_xf = json.loads(bottom_transform or "{}")
        beats = [float(x) for x in json.loads(beat_times or "[]")]
        p1_keys = [float(x) for x in json.loads(photo1_key_times or "[]")]
        p2_beats = [float(x) for x in json.loads(photo2_beat_times or "[]")]
        k_times = [float(x) for x in json.loads(kick_times)] if (kick_times or "").strip() else None
        parsed_recipe: dict[str, Any] | None = None
        if (recipe_json or "").strip():
            try:
                cand_r = json.loads(recipe_json)
                if isinstance(cand_r, dict):
                    parsed_recipe = cand_r
            except Exception:
                parsed_recipe = None
        parsed_captions: list[dict[str, Any]] | None = None
        if (captions_json or "").strip():
            try:
                cand_c = json.loads(captions_json)
                if isinstance(cand_c, list):
                    parsed_captions = [c for c in cand_c if isinstance(c, dict)]
            except Exception:
                parsed_captions = None

        state.set_progress("dual_photo", 5.0, "Đang render FFmpeg PC 2 Ảnh Theo Nhịp...", sid=sid)
        state.add_log(f"Xuất 2 Ảnh Theo Nhịp bằng FFmpeg PC ({quality}, {duration_sec:.1f}s)...", sid=sid)

        dual_job_id = f"dual_{uuid.uuid4().hex[:8]}"
        async with state.job_queue.slot(
            on_wait=lambda pos: state.set_progress("queue", 1.0, f"Đang xếp hàng vị trí #{pos}...", sid=sid)
        ):
            await asyncio.to_thread(
                render_dual_photo_mp4,
                top_image_path=top_p,
                bottom_image_path=bot_p,
                audio_path=audio_p,
                output_path=out_path,
                top_transform=top_xf,
                bottom_transform=bot_xf,
                duration_sec=float(duration_sec),
                beat_times=beats,
                photo1_key_times=p1_keys or None,
                photo2_beat_times=p2_beats or None,
                motion_grid_times=p1_keys or None,
                kick_times=k_times,
                bpm=float(bpm) if bpm > 10 else None,
                drop_time=float(drop_time),
                pulse_strength=pulse_strength,
                flash_intensity=float(flash_intensity),
                photo2_keep_original_color=bool(photo2_keep_original_color),
                photo2_smooth_tilt=bool(photo2_smooth_tilt),
                vignette_enabled=bool(vignette_enabled),
                transition_style=transition_style,
                photo1_motion_strength=photo1_motion_strength,
                quality=quality,
                color_filter=color_filter,
                color_intensity=float(color_intensity),
                music_volume=float(music_volume),
                music_start_sec=float(music_start_sec),
                recipe=parsed_recipe,
                captions=parsed_captions,
                progress_cb=lambda pct, msg: state.set_progress("dual_photo", pct, msg, sid=sid),
                watchdog_sec=15.0,
                job_id=dual_job_id,
            )
    except FFmpegCancelledError as exc:
        safe_delete_temp(out_path)
        state.set_progress("ready", 0.0, "Đã hủy quá trình render 2 Ảnh.", sid=sid)
        raise HTTPException(status_code=499, detail=str(exc)) from exc
    except Exception as exc:
        safe_delete_temp(out_path)
        state.set_progress("error", 0.0, f"Lỗi render 2 Ảnh: {exc}", sid=sid)
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        for up in (top_image, bottom_image, audio_file):
            if up is not None:
                try:
                    await up.close()
                except Exception:
                    pass
        safe_delete_temp(job_dir)
        gc.collect()

    pid = state.register_media(out_path, sid=sid)
    sess.preview_id = pid
    sess.preview_path = out_path
    if sid == "default":
        state.preview_id = pid
        state.preview_path = out_path
    state.add_log(f"Hoàn tất xuất 2 Ảnh Giật Mờ (FFmpeg PC): {out_name}", sid=sid)
    return {
        "preview_id": pid,
        "preview_url": f"/api/media/{pid}",
        "download_url": f"/api/media/{pid}?download=1",
        "output_path": str(out_path),
        "engine": "ffmpeg_pc",
    }


@app.get("/api/capcut/env")
async def api_capcut_env(request: Request, capcut_root: str | None = None) -> dict[str, Any]:
    _require_local_request(request)
    env = await asyncio.to_thread(detect_capcut_environment, capcut_root or None)
    cat = await asyncio.to_thread(load_capcut_free_catalog)
    return {
        "capcut_root": env.get("root", ""),
        "capcut_running": bool(env.get("capcut_running")),
        "warning": env.get("warning", ""),
        "exe_path": env.get("exe_path", ""),
        "uses_draft_info": bool(env.get("uses_draft_info")),
        "draft_count": len(env.get("draft_folders") or []),
        "catalog_summary": {
            "free_effects": len(cat.get("free_effects") or []),
            "free_transitions": len(cat.get("free_transitions") or []),
        },
    }


@app.post("/api/capcut/harvest-template")
async def api_capcut_harvest_template(
    request: Request,
    body: dict[str, Any] | None = None,
) -> dict[str, Any]:
    _require_local_request(request)
    payload = body or {}
    raw_tpl = str(payload.get("template_path") or "").strip()
    raw_root = str(payload.get("capcut_root") or "").strip() or None

    if raw_tpl:
        target = Path(raw_tpl)
        res = await asyncio.to_thread(inspect_local_capcut_template, target)
        res["template_name"] = target.name
        return res

    env = await asyncio.to_thread(detect_capcut_environment, raw_root)
    folders = list(env.get("draft_folders") or [])
    if not folders:
        return {
            "status": "missing",
            "encrypted": False,
            "detail": f"Chưa có dự án mẫu nào trong {env.get('root', '')}.",
        }

    # Prefer healthy templates with newest mtime
    valid_candidates = [f for f in folders if f.get("health") == "ok" and Path(f["path"]).is_dir()]
    if not valid_candidates:
        first_health = folders[0]
        res = await asyncio.to_thread(inspect_local_capcut_template, first_health["path"])
        res["template_name"] = first_health["name"]
        return res

    valid_candidates.sort(key=lambda f: Path(f["path"]).stat().st_mtime, reverse=True)
    chosen = valid_candidates[0]
    res = await asyncio.to_thread(inspect_local_capcut_template, chosen["path"])
    res["template_name"] = chosen["name"]
    return res


@app.post("/api/export-capcut-draft")
async def api_export_capcut_draft(
    request: Request,
    mode: str = Form("dual"),
    project_name: str = Form(""),
    capcut_root: str = Form(""),
    top_image: UploadFile | None = File(None),
    bottom_image: UploadFile | None = File(None),
    extra_images: list[UploadFile] | None = File(None),
    audio_file: UploadFile | None = File(None),
    audio_id: str = Form(""),
    music_start_offset: float = Form(0.0),
    clip_duration: float = Form(20.0),
    drop_time: float = Form(6.0),
    kick_times_json: str = Form("[]"),
    recipe_json: str = Form(""),
    captions_json: str = Form(""),
) -> dict[str, Any]:
    _require_local_request(request)
    root_override = capcut_root.strip() or None

    if mode.strip().lower() == "highlight":
        sess = _get_session(request)
        sid = sess.session_id
        spec = sess.timeline_spec if sid != "default" else (sess.timeline_spec or state.timeline_spec)
        if spec is None or not spec.segments:
            raise HTTPException(status_code=400, detail="Timeline Highlight trống, hãy phân tích trước khi xuất CapCut PC.")
        try:
            result = await asyncio.to_thread(
                inject_capcut_draft,
                spec,
                capcut_root=root_override,
                project_name=project_name.strip() or spec.project_name,
            )
            return result
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    sess = _get_session(request)
    sid = sess.session_id
    job_dir = (sess.uploads_dir if sid != "default" else UPLOADS_DIR) / f"ccdual_{uuid.uuid4().hex[:8]}"
    ensure_dir(job_dir)
    try:
        photo_paths: list[Path] = []
        for idx, up in enumerate([top_image, bottom_image, *(extra_images or [])[:3]]):
            if up is None:
                continue
            raw_bytes = await up.read()
            if not raw_bytes:
                continue
            ext = Path(up.filename or f"photo_{idx}.png").suffix or ".png"
            dst_img = job_dir / f"src_photo_{idx:02d}{ext}"
            dst_img.write_bytes(raw_bytes)
            photo_paths.append(dst_img)
        if not photo_paths:
            raise HTTPException(status_code=400, detail="Cần ít nhất 1 ảnh để xuất nháp CapCut PC.")

        resolved_audio: Path | None = None
        if audio_file is not None:
            raw_aud = await audio_file.read()
            if raw_aud:
                ext = Path(audio_file.filename or "music.wav").suffix or ".wav"
                dst_aud = job_dir / f"src_audio{ext}"
                dst_aud.write_bytes(raw_aud)
                resolved_audio = dst_aud
        elif audio_id.strip():
            reg = _resolve_media_path(sess, audio_id.strip())
            if reg is not None and reg.is_file():
                resolved_audio = reg

        try:
            parsed_kicks = [float(x) for x in json.loads(kick_times_json or "[]")]
        except Exception:
            parsed_kicks = []
        try:
            parsed_recipe = json.loads(recipe_json) if recipe_json.strip() else None
        except Exception:
            parsed_recipe = None
        try:
            parsed_captions = json.loads(captions_json) if captions_json.strip() else None
        except Exception:
            parsed_captions = None

        result = await asyncio.to_thread(
            inject_dual_photo_capcut_draft,
            photo_paths=photo_paths,
            audio_path=resolved_audio,
            music_start_offset=float(music_start_offset),
            clip_duration_sec=float(clip_duration),
            drop_time=float(drop_time),
            kick_times=parsed_kicks,
            recipe=parsed_recipe,
            captions=parsed_captions,
            capcut_root=root_override,
            project_name=project_name.strip() or "BeatCut_2Anh",
        )
        state.add_log(
            f"Đã bơm nháp CapCut PC '{result['draft_name']}' ({result['stats']['keyframe_count']} KF, Free only).",
            sid=sid,
        )
        return result
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Lỗi bơm nháp CapCut PC: {exc}") from exc
    finally:
        if job_dir.exists():
            safe_delete_temp(job_dir)


@app.post("/api/export/capcut")
async def api_export_capcut(req: ExportCapCutReq) -> dict[str, Any]:
    if state.timeline_spec is None or not state.timeline_spec.segments:
        raise HTTPException(status_code=400, detail="Timeline trống, hãy phân tích và ghép nhịp trước.")
    state.set_progress("export_capcut", 25.0, "Đang sao lưu root_meta_info.json và tạo Project CapCut PC...")
    try:
        result = await asyncio.to_thread(
            inject_capcut_draft,
            state.timeline_spec,
            project_name=req.project_name or state.timeline_spec.project_name,
        )
    except Exception as exc:
        state.set_progress("error", 0.0, f"Lỗi xuất CapCut PC: {exc}")
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    state.set_progress("ready", 100.0, f"Đã xuất Project CapCut: {result['draft_name']}")
    state.add_log(f"Đã bơm Project CapCut PC '{result['draft_name']}' (Backup: {Path(result['backup_path']).name if result.get('backup_path') else 'tạo mới'}).")
    return result


@app.post("/api/capcut/open")
async def api_capcut_open() -> dict[str, Any]:
    ok = await asyncio.to_thread(open_capcut_pc)
    if not ok:
        return JSONResponse(status_code=404, content={"opened": False, "detail": "Không tìm thấy CapCut.exe trên máy."})
    state.add_log("Đã mở ứng dụng CapCut PC.")
    return {"opened": True}


@app.get("/api/watcher/status")
async def api_watcher_status() -> dict[str, Any]:
    return {
        "enabled": state.watcher.enabled,
        "drop_dir": str(state.watcher.drop_dir),
        "style_preset": state.watcher.style_preset,
        "game_preset": state.watcher.game_preset,
    }


@app.post("/api/watcher/toggle")
async def api_watcher_toggle(req: WatcherToggleReq) -> dict[str, Any]:
    state.watcher.style_preset = req.style_preset
    state.watcher.game_preset = req.game_preset
    if req.enabled:
        state.watcher.start()
    else:
        state.watcher.stop()
    return {
        "enabled": state.watcher.enabled,
        "drop_dir": str(state.watcher.drop_dir),
        "style_preset": state.watcher.style_preset,
        "game_preset": state.watcher.game_preset,
    }


@app.post("/api/settings/shortcut")
async def api_create_shortcut() -> dict[str, Any]:
    try:
        lnk = await asyncio.to_thread(create_desktop_shortcut)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    state.add_log(f"Đã tạo Shortcut ngoài Desktop: {lnk}")
    return {"shortcut_path": str(lnk)}


USER_TEMPLATES_PATH = PROJECT_ROOT / "presets" / "my_templates.json"


class UserTemplatesPayload(BaseModel):
    templates: list[dict[str, Any]] = Field(default_factory=list)


@app.get("/api/user-templates")
async def api_get_user_templates() -> dict[str, Any]:
    if not USER_TEMPLATES_PATH.exists():
        return {"templates": []}
    try:
        raw = await asyncio.to_thread(USER_TEMPLATES_PATH.read_text, encoding="utf-8")
        data = json.loads(raw)
        if isinstance(data, list):
            return {"templates": data}
        if isinstance(data, dict) and isinstance(data.get("templates"), list):
            return {"templates": data["templates"]}
    except Exception:
        pass
    return {"templates": []}


@app.post("/api/user-templates")
async def api_save_user_templates(req: UserTemplatesPayload) -> dict[str, Any]:
    await asyncio.to_thread(ensure_dir, USER_TEMPLATES_PATH.parent)
    tmp_path = USER_TEMPLATES_PATH.with_suffix(".tmp")
    payload = json.dumps(req.templates[:24], ensure_ascii=False, indent=2)
    await asyncio.to_thread(tmp_path.write_text, payload, encoding="utf-8")
    await asyncio.to_thread(tmp_path.replace, USER_TEMPLATES_PATH)
    return {"ok": True, "count": len(req.templates[:24])}
