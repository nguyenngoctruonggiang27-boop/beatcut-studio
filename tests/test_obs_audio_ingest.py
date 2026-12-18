from __future__ import annotations

import re
import subprocess
from pathlib import Path

from fastapi.testclient import TestClient

from assembler import encoder as enc_mod
from bootstrap.ffmpeg_utils import find_ffmpeg, probe_media
from detector.obs_audio_ingest import extract_clean_wav, probe_audio_tracks
from server.app import app

_MEAN_VOL_RE = re.compile(r"mean_volume:\s*([-+]?\d+(?:\.\d+)?|-inf)\s*dB", re.IGNORECASE)


def _measure_mean_db(path: Path) -> float:
    cmd = [find_ffmpeg(), "-hide_banner", "-nostdin", "-nostats", "-i", str(path), "-af", "volumedetect", "-f", "null", "-"]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    m = _MEAN_VOL_RE.search(res.stderr)
    if not m or m.group(1).lower() == "-inf":
        return -91.0
    return float(m.group(1))


def _make_obs_mkv(out_path: Path) -> Path:
    cmd = [
        find_ffmpeg(),
        "-y",
        "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30:d=3",
        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=3",
        "-f", "lavfi", "-i", "aevalsrc=0.7*exp(-mod(t\\,0.48)*12)*sin(2*PI*70*t)+0.15*sin(2*PI*220*t)|0.7*exp(-mod(t\\,0.48)*12)*sin(2*PI*70*t)+0.15*sin(2*PI*220*t):s=48000:d=3",
        "-map", "0:v", "-map", "1:a", "-map", "2:a",
        "-c:v", "libx264", "-preset", "ultrafast",
        "-c:a:0", "aac", "-b:a:0", "64k",
        "-c:a:1", "libopus", "-b:a:1", "96k",
        "-metadata:s:a:0", "title=Mic Silent",
        "-metadata:s:a:1", "title=Game+Music",
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
    assert res.returncode == 0, res.stderr
    return out_path


def _make_obs_hybrid_mp4(out_path: Path) -> Path:
    cmd = [
        find_ffmpeg(),
        "-y",
        "-f", "lavfi", "-i", "testsrc2=s=320x240:r=30:d=3",
        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=3",
        "-f", "lavfi", "-i", "sine=f=180:r=48000:d=3",
        "-map", "0:v", "-map", "1:a", "-map", "2:a",
        "-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "30",
        "-c:a:0", "aac", "-b:a:0", "64k",
        "-c:a:1", "libopus", "-b:a:1", "96k",
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
    assert res.returncode == 0, res.stderr
    return out_path


def _make_two_audible_mkv(out_path: Path) -> Path:
    cmd = [
        find_ffmpeg(),
        "-y",
        "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30:d=2.5",
        "-f", "lavfi", "-i", "sine=f=220:r=48000:d=2.5",
        "-f", "lavfi", "-i", "sine=f=440:r=48000:d=2.5",
        "-map", "0:v", "-map", "1:a", "-map", "2:a",
        "-c:v", "libx264", "-preset", "ultrafast",
        "-c:a:0", "libopus",
        "-c:a:1", "libopus",
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
    assert res.returncode == 0, res.stderr
    return out_path


def test_obs_mkv_and_hybrid_mp4_skip_silent_track_1(tmp_path: Path) -> None:
    mkv = _make_obs_mkv(tmp_path / "obs_mkv_multitrack_opus.mkv")
    rep_mkv = probe_audio_tracks(mkv)
    assert len(rep_mkv.tracks) == 2
    assert rep_mkv.tracks[0].is_silent is True
    assert rep_mkv.tracks[1].is_silent is False
    assert rep_mkv.selected_track_index == 1
    assert rep_mkv.audible_track_indices == [1]

    wav_mkv, _, sel_mkv = extract_clean_wav(mkv, tmp_path / "mkv_clean.wav")
    assert sel_mkv == 1
    assert wav_mkv.is_file()
    p_mkv = probe_media(wav_mkv)
    assert p_mkv.sample_rate == 48000
    assert _measure_mean_db(wav_mkv) > -40.0

    mp4 = _make_obs_hybrid_mp4(tmp_path / "obs_hybrid_mp4_pcm_negcts.mp4")
    rep_mp4 = probe_audio_tracks(mp4)
    assert len(rep_mp4.tracks) == 2
    assert rep_mp4.tracks[0].is_silent is True
    assert rep_mp4.tracks[1].is_silent is False
    assert rep_mp4.selected_track_index == 1

    wav_mp4, _, sel_mp4 = extract_clean_wav(mp4, tmp_path / "mp4_clean.wav")
    assert sel_mp4 == 1
    assert probe_media(wav_mp4).sample_rate == 48000
    assert _measure_mean_db(wav_mp4) > -40.0


def test_obs_api_extract_audio_and_mix_switch(tmp_path: Path) -> None:
    two_mkv = _make_two_audible_mkv(tmp_path / "obs_two_audible.mkv")
    client = TestClient(app)

    with open(two_mkv, "rb") as fh:
        res1 = client.post(
            "/api/extract-audio",
            files={"file": ("obs_two_audible.mkv", fh, "video/x-matroska")},
            data={"track_index": "auto"},
            headers={"X-Session-ID": "bc_obs_test_sess"},
        )
    assert res1.status_code == 200, res1.text
    d1 = res1.json()
    assert len(d1["audio_tracks"]) == 2
    assert d1["audible_track_indices"] == [0, 1]
    assert d1["source_media_id"]
    assert d1["media_url"].startswith("/api/media/")

    res2 = client.post(
        "/api/extract-audio",
        data={"source_media_id": d1["source_media_id"], "track_index": "mix"},
        headers={"X-Session-ID": "bc_obs_test_sess"},
    )
    assert res2.status_code == 200, res2.text
    d2 = res2.json()
    assert d2["selected_track_index"] == "mix"
    assert d2["info"]["sample_rate"] == 48000


def test_haswell_qsv_mfx_session_9_fallback(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.delenv("BEATCUT_MODE", raising=False)
    monkeypatch.delenv("BEATCUT_DISABLE_HWENC", raising=False)
    monkeypatch.setattr(enc_mod.os, "name", "nt")
    monkeypatch.setattr(enc_mod, "find_ffmpeg", lambda: "ffmpeg")

    def fake_run(cmd, **_kwargs):
        cmd_str = " ".join(cmd)
        if "h264_qsv" in cmd_str:
            return subprocess.CompletedProcess(
                cmd,
                returncode=1,
                stdout=b"",
                stderr=b"[h264_qsv] Error creating a MFX session: -9.",
            )
        out_path = Path(cmd[-1])
        out_path.write_bytes(b"fake_mp4")
        return subprocess.CompletedProcess(cmd, returncode=0, stdout=b"", stderr=b"")

    monkeypatch.setattr(enc_mod.subprocess, "run", fake_run)
    enc_mod.reset_encoder_cache()
    avail = enc_mod.probe_available_encoders()
    assert avail["h264_qsv"] is False
    assert avail["h264_mf"] is True

    draft_name, draft_args = enc_mod.select_video_encoder("draft")
    assert draft_name == "h264_mf"
    assert "-hw_encoding" in draft_args

    prod_name, prod_args = enc_mod.select_video_encoder("production", include_movflags=True)
    assert prod_name == "libx264"
    assert "-crf" in prod_args and "21" in prod_args
    assert "-threads" in prod_args and "6" in prod_args
    assert "-movflags" in prod_args and "+faststart" in prod_args
    enc_mod.reset_encoder_cache()
