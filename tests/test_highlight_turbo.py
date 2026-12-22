"""Quantitative 2-minute (120s) benchmarks and regression tests for Highlight Turbo architecture:
1. Raw streaming upload (POST /api/upload/raw) of 120s 1600x720 MP4 H.264 (< 3.0s, zero proxy transcode)
2. Local-path zero-copy upload (POST /api/upload/local-path) of 120s MP4 (< 1.0s, zero proxy transcode)
3. MKV H.264 120s remux (-c:v copy, < 3.0s)
4. 2-pass ROI 3fps (-skip_frame noref, target_w=240) banner scan on 120s 1600x720 clip (< 6.0s)
5. Smart Cut (-c:v copy) export of 4 keep segments (20s total) with manual music_start_sec=20.0 (< 8.0s, FFT ~1200Hz)
6. LUT 85% single-pass export (no full-file cfr_*.mkv pre-encode, monotonic 0..99->100%, 0 zombie ffmpeg)
"""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from assembler.linear_renderer import CFR_CACHE_DIR, render_instant_clean_mp4
from bootstrap.ffmpeg_utils import ProcessRegistry, find_ffmpeg, probe_media, run_ffmpeg
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir, safe_delete_temp
from core.models import MediaInfo, TimeInterval
from detector.banner_cutter import build_instant_clean_timeline, detect_bad_segments
from server.app import _prepare_video_response_media, app


def _measure_dominant_freq_hz(media_path: Path, sample_rate: int = 48000) -> float:
    raw = subprocess.run(
        [
            find_ffmpeg(),
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(media_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(sample_rate),
            "-f",
            "f32le",
            "-",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=20,
    )
    assert raw.returncode == 0
    pcm = np.frombuffer(raw.stdout, dtype=np.float32)
    s0 = int(0.3 * sample_rate)
    s1 = max(s0 + sample_rate, pcm.size - int(0.5 * sample_rate))
    seg = pcm[s0:s1]
    spectrum = np.abs(np.fft.rfft(seg * np.hanning(seg.size)))
    freqs = np.fft.rfftfreq(seg.size, d=1.0 / sample_rate)
    return float(freqs[int(np.argmax(spectrum))])


def test_highlight_turbo_benchmarks_120s_1600x720() -> None:
    os.environ["BEATCUT_NO_AUTOSHUTDOWN"] = "1"
    work_dir = PROJECT_ROOT / "tmp_hl_turbo_test"
    ensure_dir(work_dir)
    try:
        # Build realistic 120s (2-minute) 1600x720 30fps H.264 MP4 with 3 banners
        src_mp4 = work_dir / "game_120s.mp4"
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", "color=c=#2b4238:size=1600x720:rate=30:duration=120",
                "-f", "lavfi", "-i", "sine=frequency=180:sample_rate=48000:duration=120",
                "-filter_complex",
                (
                    "[0:v]"
                    "drawbox=x=240:y=420:w=160:h=160:color=0x3a6ea5@1.0:t=fill,"
                    "drawbox=x=0:y=0:w=iw:h=ih:color=0xFFD000@1.0:t=fill:enable='between(t,20,22)',"
                    "drawbox=x=0:y=0:w=iw:h=ih:color=0x9020C0@1.0:t=fill:enable='between(t,60,62)',"
                    "drawbox=x=0:y=0:w=iw:h=ih:color=black@1.0:t=fill:enable='between(t,95,97)'"
                    "[v];[1:a]volume=0.05[a]"
                ),
                "-map", "[v]", "-map", "[a]",
                "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-crf", "28", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
                "-movflags", "+faststart",
                str(src_mp4),
            ],
            timeout=180,
        )

        # MKV copy matching OBS container
        src_mkv = work_dir / "game_120s.mkv"
        run_ffmpeg(["-y", "-i", str(src_mp4), "-c", "copy", str(src_mkv)], timeout=30)

        # 120s two-tone music WAV: 0..15s = 300Hz, 15..120s = 1200Hz
        music_wav = work_dir / "music_120s.wav"
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=48000:duration=15",
                "-f", "lavfi", "-i", "sine=frequency=1200:sample_rate=48000:duration=105",
                "-filter_complex", "[0:a]volume=0.8[a0];[1:a]volume=0.6[a1];[a0][a1]concat=n=2:v=0:a=1,aformat=channel_layouts=stereo[aout]",
                "-map", "[aout]",
                "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
                str(music_wav),
            ],
            timeout=30,
        )

        mp4_bytes = src_mp4.read_bytes()
        with TestClient(app) as client:
            # 1. Raw streaming upload (POST /api/upload/raw) of 120s MP4
            t0 = time.perf_counter()
            r_raw = client.post(
                "/api/upload/raw?kind=video&filename=game_120s.mp4",
                content=mp4_bytes,
                headers={
                    "X-Filename": "game_120s.mp4",
                    "Content-Type": "application/octet-stream",
                },
            )
            t_raw = time.perf_counter() - t0
            assert r_raw.status_code == 200, f"Raw upload failed: {r_raw.text}"
            d_raw = r_raw.json()
            print(f"[TURBO-120s] Raw stream upload MP4 ({len(mp4_bytes)/1e6:.2f}MB): {t_raw:.3f}s | proxy={d_raw['proxy_generated']} | pending={d_raw.get('proxy_pending')}")
            assert d_raw["proxy_generated"] is False
            assert d_raw.get("proxy_pending") is False
            assert t_raw < 3.0, f"Raw upload 120s too slow: {t_raw:.3f}s"

            # 2. Local-path zero-copy upload (POST /api/upload/local-path) of 120s MP4
            t0 = time.perf_counter()
            r_loc = client.post(
                "/api/upload/local-path",
                json={"path": str(src_mp4), "kind": "video"},
            )
            t_loc = time.perf_counter() - t0
            assert r_loc.status_code == 200, f"Local-path upload failed: {r_loc.text}"
            d_loc = r_loc.json()
            print(f"[TURBO-120s] Local-path zero-copy MP4: {t_loc:.3f}s | proxy={d_loc['proxy_generated']}")
            assert d_loc["proxy_generated"] is False
            assert t_loc < 1.0, f"Local-path upload too slow: {t_loc:.3f}s"

            # 3. MKV 120s remux (-c copy)
            t0 = time.perf_counter()
            p_mkv = probe_media(src_mkv)
            _mkv_id, mkv_proxy = _prepare_video_response_media(src_mkv, p_mkv, sid="turbo_120s")
            t_mkv = time.perf_counter() - t0
            print(f"[TURBO-120s] Remux MKV H.264 120s (-c copy): {t_mkv:.3f}s | proxy={mkv_proxy}")
            assert mkv_proxy is False
            assert t_mkv < 3.0, f"MKV 120s remux too slow: {t_mkv:.3f}s"

        # 4. 2-pass ROI 3fps (-skip_frame noref, target_w=240) banner scan on 120s clip
        t0 = time.perf_counter()
        v_info, bad_segs = detect_bad_segments(src_mp4)
        t_scan = time.perf_counter() - t0
        print(f"[TURBO-120s] Banner scan 120s (3fps noref ROI + 15fps fine): {t_scan:.3f}s | bad={[(b.start, b.end, b.label) for b in bad_segs]}")
        assert t_scan < 6.0, f"Banner scan 120s too slow: {t_scan:.3f}s"
        assert len(bad_segs) >= 3, f"Expected >=3 banners, got {bad_segs}"

        # 5. Smart Cut (-c:v copy): 4 non-aligned keep segments = 20s, manual music_start_sec=20.0 (1200Hz)
        ap = probe_media(music_wav)
        audio_info = MediaInfo(
            path=ap.path, duration_sec=ap.duration_sec, width=0, height=0,
            fps=0.0, is_vfr=False, has_audio=True, sample_rate=ap.sample_rate,
        )
        keeps = [
            TimeInterval(start=1.5, end=6.5, label="clean"),
            TimeInterval(start=25.3, end=30.3, label="clean"),
            TimeInterval(start=65.1, end=70.1, label="clean"),
            TimeInterval(start=100.7, end=105.7, label="clean"),
        ]
        spec_smart = build_instant_clean_timeline(
            video_info=v_info,
            audio_info=audio_info,
            keep_segments=keeps,
            aspect_mode="original",
            impact_mode="none",
            color_filter="none",
            color_intensity=0.0,
            game_volume=0.0,
            music_volume=1.0,
            music_start_mode="manual",
            audio_offset_sec=20.0,
        )
        smart_out = work_dir / "smart_cut_20s.mp4"
        t0 = time.perf_counter()
        render_instant_clean_mp4(spec_smart, smart_out, resolution="720p_fast")
        t_smart = time.perf_counter() - t0
        p_smart = probe_media(smart_out)
        freq_smart = _measure_dominant_freq_hz(smart_out)
        print(
            f"[TURBO-120s] Smart Cut 4x5s (20s): {t_smart:.3f}s | dur={p_smart.duration_sec:.2f}s | "
            f"v={p_smart.codec_video} | a={p_smart.codec_audio} | FFT={freq_smart:.1f}Hz"
        )
        assert t_smart < 8.0, f"Smart Cut too slow: {t_smart:.3f}s"
        assert 19.0 <= p_smart.duration_sec <= 21.0, f"Bad Smart Cut dur: {p_smart.duration_sec:.2f}s"
        assert p_smart.codec_video == "h264"
        assert p_smart.codec_audio == "aac"
        assert abs(freq_smart - 1200.0) < 35.0, f"Expected ~1200Hz from 20.0s, got {freq_smart:.1f}Hz"
        assert ProcessRegistry.active_count() == 0

        # 6. LUT 85% single-pass export (must NOT create full-file cfr_*.mkv intermediate)
        cfr_before = set(CFR_CACHE_DIR.glob("cfr_*.mkv")) if CFR_CACHE_DIR.is_dir() else set()
        spec_lut = build_instant_clean_timeline(
            video_info=v_info,
            audio_info=audio_info,
            keep_segments=keeps[:2],  # 10s
            aspect_mode="original",
            impact_mode="none",
            color_filter="ig_plum_rose_matte",
            color_intensity=0.85,
            game_volume=0.0,
            music_volume=1.0,
            music_start_mode="manual",
            audio_offset_sec=20.0,
        )
        lut_out = work_dir / "lut_10s.mp4"
        pcts: list[float] = []
        t0 = time.perf_counter()
        render_instant_clean_mp4(
            spec_lut,
            lut_out,
            resolution="720p_fast",
            progress_cb=lambda pct, _msg: pcts.append(float(pct)),
        )
        t_lut = time.perf_counter() - t0
        cfr_after = set(CFR_CACHE_DIR.glob("cfr_*.mkv")) if CFR_CACHE_DIR.is_dir() else set()
        p_lut = probe_media(lut_out)
        print(f"[TURBO-120s] LUT 85% export (10s): {t_lut:.3f}s | dur={p_lut.duration_sec:.2f}s | pct_end={pcts[-1] if pcts else None}")
        assert not (cfr_after - cfr_before), f"Unexpected full-file CFR cache created: {cfr_after - cfr_before}"
        assert lut_out.is_file() and lut_out.stat().st_size > 10_000
        assert pcts and pcts[-1] == 100.0
        assert any(0.0 < p < 100.0 for p in pcts)
        assert ProcessRegistry.active_count() == 0
    finally:
        safe_delete_temp(work_dir)
