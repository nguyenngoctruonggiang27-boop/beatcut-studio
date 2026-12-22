"""Tests for Mobile PWA assets, session isolation, 4-digit PIN lock, QR SVG, and iOS/Android MP4 profile."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

from fastapi.testclient import TestClient

from assembler.linear_renderer import render_instant_clean_mp4
from bootstrap.ffmpeg_utils import find_ffprobe, probe_media
from bootstrap.safe_fs import safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline
from server.app import app, state
from server.sessions import SESSIONS_ROOT
from server.tunnel import make_qr_svg
from tests.conftest import make_synthetic_flash_mp4


def test_pwa_manifest_sw_icons_and_qr() -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    with TestClient(app) as client:
        m = client.get("/manifest.json")
        assert m.status_code == 200
        assert "application/manifest+json" in m.headers.get("content-type", "")
        manifest = m.json()
        assert manifest["display"] == "standalone"
        assert manifest["theme_color"] == "#0f1115"
        for ic in manifest["icons"]:
            r_ic = client.get(ic["src"])
            assert r_ic.status_code == 200
            assert r_ic.content[:4] == b"\x89PNG"

        sw = client.get("/sw.js")
        assert sw.status_code == 200
        assert "javascript" in sw.headers.get("content-type", "")
        assert "/api/" in sw.text

    svg = make_qr_svg("https://beatcut-demo.trycloudflare.com")
    assert "<svg" in svg and "</svg>" in svg


def test_session_isolation_and_4_digit_pin_lock(tmp_path: Path) -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    vid = make_synthetic_flash_mp4(tmp_path / "sess_test.mp4", duration_sec=3.0, flash_times=[1.5], fps=60)
    orig_pin_enabled = state.pin_enabled
    orig_pin_code = state.pin_code

    try:
        with TestClient(app) as client:
            # 1. Session isolation: upload in sess_a -> sess_b must NOT see sess_a's media
            with open(vid, "rb") as vf:
                up_a = client.post(
                    "/api/upload",
                    headers={"X-Session-ID": "sess_alpha_01"},
                    data={"kind": "video"},
                    files={"file": ("sess_test.mp4", vf, "video/mp4")},
                )
            assert up_a.status_code == 200
            url_a = up_a.json()["media_url"]
            assert (SESSIONS_ROOT / "sess_alpha_01" / "uploads").is_dir()

            assert client.get(url_a, headers={"X-Session-ID": "sess_alpha_01"}).status_code == 200
            assert client.get(url_a, headers={"X-Session-ID": "sess_beta_02"}).status_code == 404

            # 2. PIN Lock for external requests (simulating Cloudflare Tunnel header)
            state.pin_enabled = True
            state.pin_code = "4829"
            state.pin_tokens.clear()

            ext_hdr = {"X-Forwarded-For": "198.51.100.7", "X-Session-ID": "sess_ext_01"}
            # Blocked without PIN
            blocked = client.get("/api/watcher/status", headers=ext_hdr)
            assert blocked.status_code == 401

            # Wrong PIN rejected
            bad_auth = client.post("/api/auth/pin", headers=ext_hdr, json={"pin": "0000"})
            assert bad_auth.status_code == 401

            # Correct PIN unlocks via cookie
            ok_auth = client.post("/api/auth/pin", headers=ext_hdr, json={"pin": "4829"})
            assert ok_auth.status_code == 200
            assert ok_auth.json()["authorized"] is True

            allowed = client.get("/api/watcher/status", headers=ext_hdr)
            assert allowed.status_code == 200
    finally:
        state.pin_enabled = orig_pin_enabled
        state.pin_code = orig_pin_code
        state.pin_tokens.clear()
        for sid in ("sess_alpha_01", "sess_beta_02", "sess_ext_01"):
            d = SESSIONS_ROOT / sid
            if d.exists():
                safe_delete_temp(d)


def test_mobile_ios_safari_mp4_profile_with_ffprobe(tmp_path: Path) -> None:
    src = make_synthetic_flash_mp4(tmp_path / "ios_src.mp4", duration_sec=3.0, flash_times=[1.5], fps=60)
    vp = probe_media(src)
    v_info = MediaInfo(
        path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
        fps=vp.fps, is_vfr=vp.is_vfr, has_audio=True, sample_rate=vp.sample_rate,
    )
    spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=None,
        keep_segments=[TimeInterval(start=0.0, end=2.5, label="clean")],
    )
    out_mp4 = render_instant_clean_mp4(spec, tmp_path / "ios_ready.mp4", resolution="720p")

    res = subprocess.run(
        [find_ffprobe(), "-v", "error", "-print_format", "json", "-show_streams", str(out_mp4)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert res.returncode == 0
    streams = json.loads(res.stdout)["streams"]
    v_stream = next(s for s in streams if s["codec_type"] == "video")
    a_stream = next(s for s in streams if s["codec_type"] == "audio")

    assert v_stream["codec_name"] == "h264"
    assert v_stream["pix_fmt"] == "yuv420p"
    assert v_stream["profile"].lower() in ("constrained baseline", "baseline", "main", "high")
    assert a_stream["codec_name"] == "aac"
    assert int(a_stream["sample_rate"]) == 48000
