"""Comprehensive regression tests for the full system audit:
- Split Customize vs Settings modal structure on both App PC (webui/) and Web-HW (web-hw/)
- Zero orphan DOM ID references across webui/app.js and web-hw/src/main.ts
- Manual music trim lock guards across PC/Web auto & AI paths
- Dual-photo FFmpeg fallback exact music_start_sec (18.0s -> 1200Hz FFT), -t duration clamp, and 0 zombie ffmpeg
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image

from assembler.dual_photo_renderer import render_dual_photo_mp4
from bootstrap.ffmpeg_utils import ProcessRegistry, find_ffmpeg, probe_media, run_ffmpeg
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir, safe_delete_temp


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


def test_split_customize_vs_settings_modal_pc_and_web() -> None:
    pc_html = (PROJECT_ROOT / "webui" / "index.html").read_text(encoding="utf-8")
    assert 'id="btn-open-customize-dual"' in pc_html
    assert 'id="settings-modal-title"' in pc_html
    assert 'id="settings-customize-group"' in pc_html
    assert 'id="settings-system-group"' in pc_html
    assert 'data-modal-mode="settings"' in pc_html
    # Trợ Lý AI section must NOT carry mobile-hide-secondary anymore
    assert 'class="adv-section mobile-hide-secondary" data-settings-scope="photo"' not in pc_html

    cust_start = pc_html.index('id="settings-customize-group"')
    sys_start = pc_html.index('id="settings-system-group"')
    assert cust_start < sys_start
    cust_block = pc_html[cust_start:sys_start]
    sys_block = pc_html[sys_start : pc_html.index('id="pin-modal"')]
    assert "Tự động theo dõi thư mục" not in cust_block
    assert "Điều khiển qua QR" not in cust_block
    assert "Lối tắt ngoài màn hình" not in cust_block
    assert "Trạng thái &amp; Nhật ký" not in cust_block
    assert "Tự động theo dõi thư mục" in sys_block
    assert "Điều khiển qua QR" in sys_block
    assert "Lối tắt ngoài màn hình" in sys_block
    assert "Trạng thái &amp; Nhật ký" in sys_block
    assert "Chất Lượng &amp; Nhạc" in cust_block
    assert "Tùy Chọn Màu &amp; Ảnh" in cust_block
    assert "Cắt Highlight Nâng Cao" in cust_block
    assert "Trợ Lý AI &amp; Tự Nghe Nhạc Viết Chữ" in cust_block
    assert "Âm lượng Game" not in sys_block

    web_html = (PROJECT_ROOT / "web-hw" / "index.html").read_text(encoding="utf-8")
    assert 'id="btn-open-customize-dual"' in web_html
    assert 'id="advanced-drawer-title"' in web_html
    assert 'id="web-settings-customize-group"' in web_html
    assert 'id="web-settings-system-group"' in web_html
    assert 'data-modal-mode="settings"' in web_html
    assert 'class="adv-section mobile-hide-secondary" data-settings-scope="photo"' not in web_html

    wc_start = web_html.index('id="web-settings-customize-group"')
    ws_start = web_html.index('id="web-settings-system-group"')
    assert wc_start < ws_start
    wc_block = web_html[wc_start:ws_start]
    ws_block = web_html[ws_start : web_html.index('id="toast-box"')]
    assert "Cài ứng dụng ra màn hình" not in wc_block
    assert "Khôi phục cài đặt gốc" not in wc_block
    assert "Trạng thái thiết bị &amp; Nhật ký" not in wc_block
    assert "Cài ứng dụng ra màn hình" in ws_block
    assert "Khôi phục cài đặt gốc" in ws_block
    assert "Trạng thái thiết bị &amp; Nhật ký" in ws_block
    assert "Âm lượng Game" not in ws_block
    assert "Tùy Chọn Màu &amp; Ảnh" not in ws_block


def test_zero_orphan_dom_ids_pc_and_web() -> None:
    pc_html = (PROJECT_ROOT / "webui" / "index.html").read_text(encoding="utf-8")
    pc_ids = set(re.findall(r'id="([^"]+)"', pc_html))
    pc_js = (PROJECT_ROOT / "webui" / "app.js").read_text(encoding="utf-8")
    pc_refs = set(re.findall(r'\$\("([^"]+)"\)', pc_js))
    assert not (pc_refs - pc_ids), f"Orphan DOM IDs in webui/app.js: {sorted(pc_refs - pc_ids)}"

    web_html = (PROJECT_ROOT / "web-hw" / "index.html").read_text(encoding="utf-8")
    web_ids = set(re.findall(r'id="([^"]+)"', web_html))
    web_ts = (PROJECT_ROOT / "web-hw" / "src" / "main.ts").read_text(encoding="utf-8")
    web_refs = set(re.findall(r'\$(?:<[^>]+>)?\("([^"]+)"\)', web_ts)) | set(
        re.findall(r'getElementById\("([^"]+)"\)', web_ts)
    )
    assert not (web_refs - web_ids), f"Orphan DOM IDs in web-hw/src/main.ts: {sorted(web_refs - web_ids)}"


def test_manual_lock_and_highlight_waveform_guards_in_source() -> None:
    pc_js = (PROJECT_ROOT / "webui" / "app.js").read_text(encoding="utf-8")
    assert 'if (appState.dualMusicLockMode === "manual" && item.project?.audioTrack)' in pc_js
    assert 'musicStartMode: appState.dualMusicLockMode' in pc_js
    assert 'start_sec_override: appState.dualMusicLockMode === "manual"' in pc_js
    assert "ONNX PC" not in pc_js
    assert "openPcSettingsModal(\"customize\")" in pc_js
    assert "openPcSettingsModal(\"settings\")" in pc_js

    web_ts = (PROJECT_ROOT / "web-hw" / "src" / "main.ts").read_text(encoding="utf-8")
    assert 'openAdvancedDrawer("customize")' in web_ts
    assert 'openAdvancedDrawer("settings")' in web_ts
    assert 'const showHlMusicBox = screen === "highlight" && Boolean(state.musicAudio);' in web_ts
    assert "btn-dual-next-drop" in web_ts
    assert 'document.getElementById("dual-music-mode")' in web_ts
    assert "formatManualLockLabel(state.musicStartSec)" in web_ts


def test_dual_photo_ffmpeg_honors_manual_music_start_and_duration_clamp() -> None:
    work_dir = PROJECT_ROOT / "tmp_audit_dual_test"
    ensure_dir(work_dir)
    try:
        p1 = work_dir / "p1.png"
        p2 = work_dir / "p2.png"
        Image.new("RGB", (360, 640), (40, 80, 140)).save(p1)
        Image.new("RGB", (360, 640), (140, 60, 90)).save(p2)

        wav_path = work_dir / "two_tone_30s.wav"
        run_ffmpeg(
            [
                "-y",
                "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=48000:duration=15",
                "-f", "lavfi", "-i", "sine=frequency=1200:sample_rate=48000:duration=15",
                "-filter_complex", "[0:a]volume=0.8[a0];[1:a]volume=0.6[a1];[a0][a1]concat=n=2:v=0:a=1,aformat=channel_layouts=stereo[aout]",
                "-map", "[aout]",
                "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
                str(wav_path),
            ],
            timeout=30,
        )

        out_mp4 = work_dir / "dual_manual_18s.mp4"
        seen_pcts: list[float] = []
        render_dual_photo_mp4(
            top_image_path=p1,
            bottom_image_path=p2,
            audio_path=wav_path,
            output_path=out_mp4,
            duration_sec=4.0,
            drop_time=1.8,
            quality="720p30",
            color_filter="none",
            music_volume=1.0,
            music_start_sec=18.0,
            watchdog_sec=15.0,
            progress_cb=lambda pct, _msg: seen_pcts.append(float(pct)),
        )
        assert out_mp4.is_file() and out_mp4.stat().st_size > 1000
        assert seen_pcts and seen_pcts[-1] == 100.0
        assert ProcessRegistry.active_count() == 0

        pr = probe_media(out_mp4)
        # Strict duration clamp to 4.0s video duration (must NOT extend to 30s audio!)
        assert abs(pr.duration_sec - 4.0) < 0.25, f"Expected ~4.0s output, got {pr.duration_sec:.2f}s"
        freq = _measure_dominant_freq_hz(out_mp4)
        print(f"Dual-photo FFmpeg FFT peak (target 1200Hz @ 18.0s): {freq:.1f} Hz | dur={pr.duration_sec:.2f}s")
        assert abs(freq - 1200.0) < 35.0, f"Expected ~1200 Hz, got {freq:.1f} Hz"
    finally:
        safe_delete_temp(work_dir)
