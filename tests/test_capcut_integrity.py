"""CapCut PC JSON Integrity, Auto-Backup (.bak), Microsecond & UUID Cross-Ref Audit."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

from assembler.aligner import build_timeline
from assembler.capcut_injector import inject_capcut_draft
from beat_engine.analyzer import analyze_beats
from bootstrap.ffmpeg_utils import probe_media
from core.models import HighlightEvent, MediaInfo, sec_to_us
from tests.conftest import make_synthetic_flash_mp4, make_synthetic_wav


def test_capcut_json_integrity_and_backup(tmp_path: Path) -> None:
    # Copy real CapCut root_meta_info.json if installed, else seed a synthetic one
    fake_capcut_root = tmp_path / "CapCut Drafts Có Dấu"
    fake_capcut_root.mkdir(parents=True, exist_ok=True)
    real_root_meta = (
        Path(os.environ.get("LOCALAPPDATA", ""))
        / "CapCut"
        / "User Data"
        / "Projects"
        / "com.lveditor.draft"
        / "root_meta_info.json"
    )
    root_meta_copy = fake_capcut_root / "root_meta_info.json"
    if real_root_meta.is_file():
        shutil.copy2(real_root_meta, root_meta_copy)
    else:
        root_meta_copy.write_text(
            json.dumps({"all_draft_store": [], "draft_ids": 0, "root_path": str(fake_capcut_root)}),
            encoding="utf-8",
        )
    orig_bytes = root_meta_copy.read_bytes()

    # Media inside folder with Vietnamese characters & spaces
    media_dir = tmp_path / "Video Chơi Game"
    video_path = make_synthetic_flash_mp4(media_dir / "highlight bắn tỉa.mp4", duration_sec=8.0, flash_times=[2.0, 5.0])
    audio_path = make_synthetic_wav(media_dir / "nhạc drill cực căng.wav", duration_sec=8.0, beat_times=[2.0, 5.0])

    beat_res = analyze_beats(audio_path)
    vp = probe_media(video_path)
    ap = probe_media(audio_path)
    v_info = MediaInfo(
        path=vp.path, duration_sec=vp.duration_sec, width=vp.width, height=vp.height,
        fps=vp.fps, is_vfr=vp.is_vfr, has_audio=vp.has_audio, sample_rate=vp.sample_rate,
    )
    a_info = MediaInfo(
        path=ap.path, duration_sec=beat_res.duration_sec, width=0, height=0,
        fps=0.0, is_vfr=False, has_audio=True, sample_rate=ap.sample_rate or 44100,
    )
    hls = [
        HighlightEvent(id="h1", t_impact_sec=2.0, t_impact_us=sec_to_us(2.0), score=0.95, source_kind="fusion"),
        HighlightEvent(id="h2", t_impact_sec=5.0, t_impact_us=sec_to_us(5.0), score=0.92, source_kind="fusion"),
    ]
    spec = build_timeline(
        video_info=v_info,
        audio_info=a_info,
        beat_analysis=beat_res,
        highlights=hls,
        style_preset="hard_bass_shake",
        project_name="Highlight Bắn Tỉa Test",
    )

    res = inject_capcut_draft(spec, capcut_root=fake_capcut_root, project_name="Highlight Bắn Tỉa Test")
    backup_path = Path(res["backup_path"])
    assert backup_path.is_file() and backup_path.name.endswith(".bak")
    assert backup_path.read_bytes() == orig_bytes

    root_meta_after = json.loads(root_meta_copy.read_text(encoding="utf-8"))
    assert root_meta_after["all_draft_store"][0]["draft_id"] == res["draft_id"]
    assert root_meta_after["all_draft_store"][0]["tm_duration"] == spec.total_duration_us

    dc = json.loads(Path(res["draft_content_path"]).read_text(encoding="utf-8"))
    assert dc["fps"] == 60.0
    assert isinstance(dc["duration"], int) and dc["duration"] == spec.total_duration_us

    # Verify 100% UUID cross-reference integrity
    mat_ids: set[str] = set()
    for items in dc["materials"].values():
        if isinstance(items, list):
            for it in items:
                if isinstance(it, dict) and "id" in it:
                    mat_ids.add(it["id"])

    video_tracks = [t for t in dc["tracks"] if t["type"] == "video"]
    audio_tracks = [t for t in dc["tracks"] if t["type"] == "audio"]
    assert len(video_tracks) == 1 and len(audio_tracks) == 1
    assert len(video_tracks[0]["segments"]) == len(spec.segments)

    has_scale_kf = False
    has_pos_kf = False
    for seg in video_tracks[0]["segments"] + audio_tracks[0]["segments"]:
        assert seg["material_id"] in mat_ids
        assert isinstance(seg["source_timerange"]["start"], int)
        assert isinstance(seg["source_timerange"]["duration"], int) and seg["source_timerange"]["duration"] > 0
        assert isinstance(seg["target_timerange"]["start"], int)
        assert isinstance(seg["target_timerange"]["duration"], int) and seg["target_timerange"]["duration"] > 0
        for ref_id in seg["extra_material_refs"]:
            assert ref_id in mat_ids, f"Orphan extra_material_ref UUID: {ref_id}"
        for kf in seg.get("common_keyframes", []):
            if kf["property_type"] == "KFTypeScaleX":
                has_scale_kf = True
            if kf["property_type"] == "KFTypePositionX":
                has_pos_kf = True

    assert has_scale_kf and has_pos_kf
    assert any(sp.get("curve_speed") for sp in dc["materials"]["speeds"])
    assert len(dc["materials"]["time_marks"][0]["mark_items"]) >= 2
    assert (Path(res["draft_dir"]) / "draft_cover.jpg").is_file()
    assert (Path(res["draft_dir"]) / "draft_meta_info.json").is_file()
