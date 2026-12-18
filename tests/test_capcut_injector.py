"""Sprint 4 CapCut PC schema, Cubic-Out keyframes, UTF-16 captions, template harvest, and integrity tests."""

from __future__ import annotations

import json
import wave
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from assembler.capcut_injector import inject_dual_photo_capcut_draft
from assembler.capcut_schema import (
    build_common_keyframes,
    build_text_materials,
    inspect_local_capcut_template,
    px_to_capcut_x,
    px_to_capcut_y,
    utf16_len,
    validate_capcut_draft_integrity,
)
from server.app import app


def _make_sample_photo(path: Path, color: tuple[int, int, int]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (720, 1080), color)
    img.save(path, format="PNG")
    return path


def _make_sample_wav(path: Path, dur_sec: float = 12.0, sr: int = 44100) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    n = int(round(dur_sec * sr))
    t = np.arange(n, dtype=np.float64) / sr
    y = (0.3 * np.sin(2.0 * np.pi * 220.0 * t)).clip(-0.9, 0.9)
    pcm = (y * 32767.0).astype(np.int16)
    stereo = np.column_stack([pcm, pcm]).reshape(-1)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(stereo.tobytes())
    return path


def test_oracle_cubic_out_keyframes_and_scale_exclusivity() -> None:
    # Test 1: Y = 14px on 1080x1920 -> 14 / 960 = 0.01458, start.right_control.y == round(0.94 * 0.01458, 6)
    y_norm = px_to_capcut_y(14.0, 1920)
    assert abs(y_norm - 0.01458) < 1e-4
    assert y_norm == 0.01458
    assert abs(px_to_capcut_x(27.0, 1080) - 0.05) < 1e-5

    kfs = build_common_keyframes(
        {
            "KFTypePositionY": [
                {"time_offset_us": 0, "value": 0.0, "easing": "cubic_out"},
                {"time_offset_us": 450_000, "value": y_norm, "easing": "linear"},
            ],
        },
        seg_duration_us=1_000_000,
    )
    assert len(kfs) == 1
    pts = kfs[0]["keyframe_list"]
    assert pts[1]["values"] == [0.01458]
    assert pts[0]["curveType"] == "Bezier"
    assert pts[0]["right_control"]["y"] == round(0.94 * 0.01458, 6)
    assert pts[1]["left_control"]["y"] == 0.0

    # UNIFORM_SCALE + KFTypeScaleX on same segment is strictly forbidden
    with pytest.raises(ValueError):
        build_common_keyframes(
            {
                "UNIFORM_SCALE": [{"time_offset_us": 0, "value": 1.07}],
                "KFTypeScaleX": [{"time_offset_us": 0, "value": 1.0}],
            }
        )


def test_utf16_vietnamese_captions_and_json_in_json() -> None:
    # Test 2: Exact UTF-16 ranges & valid JSON-in-JSON without truncating diacritics
    l1 = "ĐẾN BÊN ANH EM MONG"
    l2 = "ĐƯỢC CHỞ CHE ANH À !"
    mats, segs = build_text_materials(
        [{"start": 0.4, "end": 3.2, "line1": l1, "line2": l2}],
        clip_duration_sec=10.0,
    )
    assert len(mats) == 1 and len(segs) == 1
    inner = json.loads(mats[0]["content"])
    full_text = inner["text"]
    expected_full = f"{l1}\n~ {l2} ~"
    assert full_text == expected_full
    expected_u16_len = utf16_len(expected_full)

    covered = [tuple(st["range"]) for st in inner["styles"]]
    assert covered[0][0] == 0
    assert covered[-1][1] == expected_u16_len
    assert all(r[0] < r[1] <= expected_u16_len for r in covered)
    assert segs[0]["clip"]["transform"]["y"] == -0.44


def test_zero_vip_black_overlay_fallback_and_integrity(tmp_path: Path) -> None:
    # Test 3 & Test 5: No template catalog -> PNG black overlay + KFTypeAlpha, 0 VIP items, 100% integrity
    root_dir = tmp_path / "capcut_root"
    root_dir.mkdir()
    (root_dir / "root_meta_info.json").write_text(
        json.dumps({"all_draft_store": [], "draft_ids": 0, "root_path": str(root_dir)}),
        encoding="utf-8",
    )

    p1 = _make_sample_photo(tmp_path / "p1.png", (180, 90, 80))
    p2 = _make_sample_photo(tmp_path / "p2.png", (80, 140, 220))
    wav = _make_sample_wav(tmp_path / "song.wav", dur_sec=12.0)
    kicks = [0.5, 1.0, 1.5, 2.0, 3.0, 3.5, 4.0, 4.5, 5.0]

    res = inject_dual_photo_capcut_draft(
        photo_paths=[p1, p2],
        audio_path=wav,
        music_start_offset=1.0,
        clip_duration_sec=8.0,
        drop_time=3.0,
        kick_times=kicks,
        captions=[{"start": 0.4, "end": 2.8, "line1": "NGÀY NẮNG LÊN", "line2": "chạm nhẹ tim anh"}],
        capcut_root=root_dir,
        project_name="Dual_Test_ZeroVIP",
        catalog_path=tmp_path / "nonexistent_catalog.json",
    )
    dc = json.loads(Path(res["draft_content_path"]).read_text(encoding="utf-8"))

    # Assert 0 materials are VIP
    for items in dc["materials"].values():
        if isinstance(items, list):
            for it in items:
                if isinstance(it, dict):
                    assert it.get("is_vip", False) is False

    # Verify overlay track with black_flash_overlay.png and KFTypeAlpha keyframes
    video_tracks = [t for t in dc["tracks"] if t["type"] == "video"]
    assert len(video_tracks) == 2
    overlay_segs = video_tracks[1]["segments"]
    assert len(overlay_segs) >= len(kicks) - 2
    assert any(
        any(kf["property_type"] == "KFTypeAlpha" for kf in s.get("common_keyframes", []))
        for s in overlay_segs
    )

    # Verify Photo 2 trajectory (1.10 -> 1.05 -> 1.00 * safe_base, +2 -> 0 -> -2 deg)
    p2_seg = video_tracks[0]["segments"][1]
    kf_map = {kf["property_type"]: kf["keyframe_list"] for kf in p2_seg["common_keyframes"]}
    assert "UNIFORM_SCALE" in kf_map and "KFTypeScaleX" not in kf_map
    assert kf_map["KFTypeRotation"][0]["values"] == [2.0]
    assert kf_map["KFTypeRotation"][-1]["values"] == [-2.0]
    assert kf_map["UNIFORM_SCALE"][0]["values"][0] > kf_map["UNIFORM_SCALE"][-1]["values"][0]

    # Run Integrity Validator strictly with disk existence checks
    val = validate_capcut_draft_integrity(dc, check_files_exist=True)
    assert val["valid"] is True, val["errors"]


def test_encrypted_jianying_6_guard_and_free_harvest(tmp_path: Path) -> None:
    # Test 4: Binary non-`{` draft returns status='encrypted' cleanly without crashing
    enc_dir = tmp_path / "encrypted_jy6"
    enc_dir.mkdir()
    (enc_dir / "draft_content.json").write_bytes(b"\x01\x02JY6_ENCRYPTED_BINARY_BLOB\x00\xff")
    enc_res = inspect_local_capcut_template(enc_dir, catalog_out_path=tmp_path / "cat.json")
    assert enc_res["status"] == "encrypted"
    assert enc_res["encrypted"] is True

    # Healthy draft with mixed VIP + Free effects extracts ONLY free effects
    tpl_dir = tmp_path / "free_tpl"
    tpl_dir.mkdir()
    sample_dc = {
        "materials": {
            "video_effects": [
                {"id": "v1", "effect_id": "vip_eff_1", "name": "Phơi Sáng Pro", "is_vip": True},
                {"id": "f1", "effect_id": "free_eff_1", "resource_id": "res_1", "name": "Phơi sáng nhẹ", "is_vip": False},
            ],
            "transitions": [
                {"id": "t_vip", "effect_id": "tr_vip", "name": "Glitch Pro", "is_vip": True},
                {"id": "t_free", "effect_id": "tr_free", "resource_id": "tr_res_1", "name": "Nháy Đúp Flash", "is_vip": False, "duration": 400_000},
            ],
            "texts": [],
        }
    }
    (tpl_dir / "draft_content.json").write_text(json.dumps(sample_dc), encoding="utf-8")
    cat_out = tmp_path / "free_catalog.json"
    harv = inspect_local_capcut_template(tpl_dir, catalog_out_path=cat_out)
    assert harv["status"] == "ok"
    assert harv["free_effects_count"] == 1
    assert harv["free_transitions_count"] == 1
    assert harv["catalog"]["free_effects"][0]["effect_id"] == "free_eff_1"
    assert harv["catalog"]["free_transitions"][0]["effect_id"] == "tr_free"


def test_server_export_capcut_draft_endpoint(tmp_path: Path) -> None:
    root_dir = tmp_path / "api_cc_root"
    root_dir.mkdir()
    (root_dir / "root_meta_info.json").write_text(
        json.dumps({"all_draft_store": [], "draft_ids": 0, "root_path": str(root_dir)}),
        encoding="utf-8",
    )
    p1 = _make_sample_photo(tmp_path / "up1.png", (200, 120, 100))
    p2 = _make_sample_photo(tmp_path / "up2.png", (90, 120, 210))
    wav = _make_sample_wav(tmp_path / "up_song.wav", dur_sec=10.0)

    client = TestClient(app)
    env_resp = client.get("/api/capcut/env", params={"capcut_root": str(root_dir)})
    assert env_resp.status_code == 200

    with open(p1, "rb") as f1, open(p2, "rb") as f2, open(wav, "rb") as fa:
        exp = client.post(
            "/api/export-capcut-draft",
            files={
                "top_image": ("up1.png", f1, "image/png"),
                "bottom_image": ("up2.png", f2, "image/png"),
                "audio_file": ("up_song.wav", fa, "audio/wav"),
            },
            data={
                "mode": "dual",
                "capcut_root": str(root_dir),
                "clip_duration": "8.0",
                "drop_time": "3.0",
                "kick_times_json": "[0.5, 1.0, 3.0, 3.5, 4.0]",
                "captions_json": json.dumps([{"start": 0.4, "end": 2.4, "line1": "HÔM NAY", "line2": "trời nắng đẹp"}]),
            },
            headers={"X-Session-ID": "bc_sprint4_test"},
        )
    assert exp.status_code == 200, exp.text
    d = exp.json()
    assert d["stats"]["free_only"] is True
    assert d["stats"]["caption_count"] == 1
    assert d["validation"]["valid"] is True
    assert Path(d["draft_content_path"]).is_file()
