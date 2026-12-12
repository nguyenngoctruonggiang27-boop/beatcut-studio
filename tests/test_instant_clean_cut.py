"""Tests for linear 1.0x 'Ăn Ngay' banner cutter: zero loop, zero slow-mo, zero overlap."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from assembler.capcut_injector import inject_capcut_draft
from assembler.linear_renderer import build_instant_ffmpeg_command, render_instant_clean_mp4
from bootstrap.ffmpeg_utils import probe_media, run_ffmpeg
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import (
    build_instant_clean_timeline,
    detect_bad_segments,
    invert_bad_to_keep_segments,
    validate_keep_segments,
)
from tests.conftest import make_synthetic_wav


def _make_gameplay_with_banners(out_path: Path) -> Path:
    """Create a 9.0s 60fps MP4 with yellow DIET LIEN HOAN banner (2.5-3.5s) and purple HIGHLIGHT (6.0-7.0s)."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    wav_tmp = out_path.with_suffix(".tmp_game.wav")
    make_synthetic_wav(wav_tmp, duration_sec=9.0, beat_times=[1.0, 4.5, 8.0])
    vf = (
        "drawbox=x=0:y=0:w=iw:h=ih:color=#ffcc00@1.0:t=fill:enable='between(t,2.5,3.5)',"
        "drawbox=x=0:y=0:w=iw:h=ih:color=#7a1fa2@1.0:t=fill:enable='between(t,6.0,7.0)'"
    )
    try:
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", "color=c=#1e3a5f:s=640x360:r=60:d=9.0",
                "-i", str(wav_tmp),
                "-vf", vf,
                "-r", "60", "-fps_mode", "cfr",
                "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k", "-shortest",
                str(out_path),
            ],
            timeout=90,
        )
    finally:
        if wav_tmp.exists():
            wav_tmp.unlink()
    return out_path


def test_validate_keep_segments_rejects_overlap_or_loop() -> None:
    with pytest.raises(ValueError):
        validate_keep_segments(
            [TimeInterval(start=0.0, end=2.0), TimeInterval(start=0.0, end=2.0)],
            video_duration_sec=5.0,
        )
    with pytest.raises(ValueError):
        validate_keep_segments(
            [TimeInterval(start=0.0, end=3.0), TimeInterval(start=2.5, end=4.5)],
            video_duration_sec=5.0,
        )
    with pytest.raises(ValueError):
        validate_keep_segments(
            [TimeInterval(start=0.0, end=6.0)],
            video_duration_sec=5.0,
        )


def test_instant_clean_cut_linear_1x_no_loop_no_slowmo(tmp_path: Path) -> None:
    video_path = _make_gameplay_with_banners(tmp_path / "ff_replay_banner.mp4")
    # Music is intentionally LONGER (15s) than source video (9s): output MUST NOT loop video!
    music_path = make_synthetic_wav(tmp_path / "long_music_15s.wav", duration_sec=15.0, beat_times=[1.0, 3.0, 7.0, 12.0])

    v_info, bad_segs = detect_bad_segments(video_path)
    assert len(bad_segs) == 2, f"Expected 2 bad banner segments, got {bad_segs}"

    keep_segs = invert_bad_to_keep_segments(bad_segs, v_info.duration_sec)
    assert len(keep_segs) == 3, f"Expected 3 clean gameplay segments, got {keep_segs}"

    # Verify strict monotonic chronological order & zero overlap / zero repeated first clip
    for i in range(1, len(keep_segs)):
        assert keep_segs[i].start >= keep_segs[i - 1].end

    expected_keep_sum = sum(s.end - s.start for s in keep_segs)
    assert expected_keep_sum <= v_info.duration_sec
    assert 6.5 <= expected_keep_sum <= 7.5  # ~9s - 2s banners = ~7.0s

    a_probe = probe_media(music_path)
    a_info = MediaInfo(
        path=a_probe.path,
        duration_sec=a_probe.duration_sec,
        width=0,
        height=0,
        fps=0.0,
        is_vfr=False,
        has_audio=True,
        sample_rate=a_probe.sample_rate or 44100,
    )

    spec = build_instant_clean_timeline(
        video_info=v_info,
        audio_info=a_info,
        keep_segments=keep_segs,
        project_name="Test_AnNgay_1x",
        game_volume=0.4,
        music_volume=0.9,
    )
    assert spec.total_duration_sec <= v_info.duration_sec + 0.02
    assert abs(spec.total_duration_sec - expected_keep_sum) < 0.1

    out_mp4 = tmp_path / "an_ngay_out.mp4"
    cmd = build_instant_ffmpeg_command(spec, out_mp4, resolution="720p")
    fc_idx = cmd.index("-filter_complex")
    fc = cmd[fc_idx + 1]

    # Hard verification on FFmpeg filtergraph: NO speed multiplier, NO atempo, NO flash/zoom/shake
    for m in re.findall(r"setpts=([^,;\[]+)", fc):
        assert m == "PTS-STARTPTS", f"Forbidden setpts expression found: {m}"
    for m in re.findall(r"asetpts=([^,;\[]+)", fc):
        assert m == "PTS-STARTPTS", f"Forbidden asetpts expression found: {m}"
    assert "atempo" not in fc
    assert "eq=brightness" not in fc
    assert "eval=frame" not in fc
    assert "sin(" not in fc

    render_instant_clean_mp4(spec, out_mp4, resolution="720p")
    out_probe = probe_media(out_mp4)
    assert abs(out_probe.fps - 60.0) < 0.2
    assert out_probe.duration_sec <= v_info.duration_sec + 0.05
    assert abs(out_probe.duration_sec - expected_keep_sum) < 0.1

    # Also verify CapCut Draft injection stays strictly 1.0x without curves/keyframes/beats
    cc_root = tmp_path / "capcut_instant"
    cc_res = inject_capcut_draft(spec, capcut_root=cc_root, project_name="AnNgay_CapCut")
    dc = json.loads(Path(cc_res["draft_content_path"]).read_text(encoding="utf-8"))
    for sp in dc["materials"]["speeds"]:
        assert sp["mode"] == 0
        assert sp["speed"] == 1.0
        assert sp["curve_speed"] is None
    v_segs = [t for t in dc["tracks"] if t["type"] == "video"][0]["segments"]
    assert len(v_segs) == len(spec.segments)
    for i, s in enumerate(v_segs):
        assert s["common_keyframes"] == []
        assert s["source_timerange"]["duration"] == s["target_timerange"]["duration"]
        if i > 0:
            prev = v_segs[i - 1]
            assert s["source_timerange"]["start"] >= (
                prev["source_timerange"]["start"] + prev["source_timerange"]["duration"] - 20_000
            )
