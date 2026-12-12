"""API endpoints, HTTP Range seeking, ROI Template Grabber, and Watch Folder integration tests."""

from __future__ import annotations

import os
import shutil
import time
from pathlib import Path

from fastapi.testclient import TestClient

from bootstrap.safe_fs import safe_delete_temp
from detector.template_grabber import PRESETS_DIR
from server.app import app
from tests.conftest import make_synthetic_flash_mp4, make_synthetic_wav
from watcher.folder_watcher import DropZoneWatcher


def test_full_api_and_roi_flow(tmp_path: Path) -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    video_path = make_synthetic_flash_mp4(tmp_path / "api_game.mp4", duration_sec=6.0, flash_times=[2.0, 4.0])
    audio_path = make_synthetic_wav(tmp_path / "api_drill.wav", duration_sec=6.0, beat_times=[2.0, 4.0])

    custom_preset_json = PRESETS_DIR / "test_api_roi_temp.json"
    custom_preset_png = PRESETS_DIR / "test_api_roi_temp_template.png"

    try:
        with TestClient(app) as client:
            h = client.get("/api/health")
            assert h.status_code == 200
            assert h.json()["status"] == "ok"

            with open(video_path, "rb") as vf:
                uv = client.post("/api/upload", data={"kind": "video"}, files={"file": ("api_game.mp4", vf, "video/mp4")})
            assert uv.status_code == 200
            vid = uv.json()["media_id"]

            with open(audio_path, "rb") as af:
                ua = client.post("/api/upload", data={"kind": "audio"}, files={"file": ("api_drill.wav", af, "audio/wav")})
            assert ua.status_code == 200
            aid = ua.json()["media_id"]

            # HTTP Range 206 test
            r_seek = client.get(f"/api/media/{vid}", headers={"Range": "bytes=0-1023"})
            assert r_seek.status_code == 206
            assert len(r_seek.content) == 1024

            # ROI Frame Grabber & Save Preset
            rf = client.get(f"/api/roi/frame?video_id={vid}&t=2.0")
            assert rf.status_code == 200
            assert rf.content[:2] == b"\xff\xd8"  # valid JPEG

            rs = client.post(
                "/api/roi/save",
                json={
                    "video_id": vid,
                    "timestamp_sec": 2.0,
                    "roi_norm": {"x": 0.42, "y": 0.68, "w": 0.16, "h": 0.14},
                    "preset_name": "test_api_roi_temp",
                    "display_name": "Test ROI Temp",
                    "game": "Free Fire",
                },
            )
            assert rs.status_code == 200
            assert Path(rs.json()["preset"]["template_path"]).is_file()

            # Analyze Beats & Highlights
            ab = client.post("/api/analyze/beats", json={"audio_id": aid})
            assert ab.status_code == 200
            assert len(ab.json()["waveform_peaks"]) > 100

            ah = client.post(
                "/api/analyze/highlights",
                json={"video_id": vid, "preset_name": "test_api_roi_temp"},
            )
            assert ah.status_code == 200
            hls = ah.json()["highlights"]
            assert len(hls) >= 2

            # Build Timeline & Export Preview MP4
            tb = client.post(
                "/api/timeline/build",
                json={"style_preset": "drill_velocity_pro", "project_name": "API_Test", "highlights": hls},
            )
            assert tb.status_code == 200
            assert len(tb.json()["segments"]) >= 2

            ep = client.post("/api/export/preview", json={"resolution": "720p"})
            assert ep.status_code == 200
            out_preview = Path(ep.json()["output_path"])
            assert out_preview.is_file()
    finally:
        for p in (custom_preset_json, custom_preset_png):
            if p.exists():
                p.unlink()


def test_watch_folder_auto_pairing(tmp_path: Path) -> None:
    drop_dir = tmp_path / "drop_zone"
    capcut_root = tmp_path / "capcut_root"
    drop_dir.mkdir(parents=True, exist_ok=True)
    capcut_root.mkdir(parents=True, exist_ok=True)

    make_synthetic_flash_mp4(drop_dir / "match01.mp4", duration_sec=6.0, flash_times=[2.0, 4.0])
    make_synthetic_wav(drop_dir / "match01.wav", duration_sec=6.0, beat_times=[2.0, 4.0])

    watcher = DropZoneWatcher(drop_dir=drop_dir, capcut_root=capcut_root)
    assert watcher.scan_once() is None  # first pass records size
    time.sleep(1.6)
    result = watcher.scan_once()
    assert result is not None
    assert Path(result["draft_content_path"]).is_file()
    assert (drop_dir / "done" / "match01.mp4").is_file()
    assert (drop_dir / "done" / "match01.wav").is_file()
    shutil.rmtree(tmp_path, ignore_errors=True)


def test_upload_video_as_audio_extracts_wav_and_detects_beats(tmp_path: Path) -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    expected_beats = [2.0, 4.0]
    screen_rec_mp4 = make_synthetic_flash_mp4(
        tmp_path / "quay_man_hinh_nhac.mp4",
        duration_sec=6.0,
        flash_times=expected_beats,
        with_audio=True,
    )
    extracted_wav_path: Path | None = None
    try:
        with TestClient(app) as client:
            with open(screen_rec_mp4, "rb") as vf:
                resp = client.post(
                    "/api/upload",
                    data={"kind": "audio"},
                    files={"file": ("quay_man_hinh_nhac.mp4", vf, "video/mp4")},
                )
            assert resp.status_code == 200, resp.text
            payload = resp.json()
            assert payload["extracted_from_video"] is True
            assert payload["info"]["width"] == 0
            assert payload["info"]["has_audio"] is True

            extracted_wav_path = Path(payload["info"]["path"])
            assert extracted_wav_path.is_file()
            assert extracted_wav_path.suffix.lower() == ".wav"

            ab = client.post("/api/analyze/beats", json={"audio_id": payload["media_id"]})
            assert ab.status_code == 200, ab.text
            beats = ab.json()["beats"]
            assert len(beats) >= 2
            detected_times = [b["timestamp_sec"] for b in beats]
            for target in expected_beats:
                assert any(abs(t - target) <= 0.03 for t in detected_times), (
                    f"Expected beat near {target}s, got {detected_times}"
                )
    finally:
        if extracted_wav_path and extracted_wav_path.exists():
            safe_delete_temp(extracted_wav_path)


def test_upload_silent_video_as_audio_returns_clear_error(tmp_path: Path) -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    silent_mp4 = make_synthetic_flash_mp4(
        tmp_path / "silent_screen.mp4",
        duration_sec=4.0,
        flash_times=[1.5],
        with_audio=False,
    )
    with TestClient(app) as client:
        with open(silent_mp4, "rb") as vf:
            resp = client.post(
                "/api/upload",
                data={"kind": "audio"},
                files={"file": ("silent_screen.mp4", vf, "video/mp4")},
            )
        assert resp.status_code == 400
        detail = resp.json()["detail"].lower()
        assert "âm thanh" in detail or "silent" in detail
