from __future__ import annotations

import os
import sys
import types
import wave
from pathlib import Path

import numpy as np
import psutil
from fastapi.testclient import TestClient

from detector import neural_music
from detector.foote_drop import detect_foote_drops
from detector.neural_music import (
    analyze_audio_neural_pipeline,
    create_cpu_onnx_session,
    quantize_kicks_from_drums_and_beats,
)
from server.app import app


def _write_synthetic_25s_drop_wav(out_wav: Path, sr: int = 44100) -> Path:
    """25s signal: 0-6s vocal 600Hz + sustained 55Hz sub-bass (no kicks); 6s Drop with 128 BPM kicks + timbre jump."""
    dur = 25.0
    n = int(round(dur * sr))
    t = np.arange(n, dtype=np.float64) / sr

    # 0-6s intro: smooth 600Hz synth + continuous 55Hz sub-bass drone
    y = np.zeros(n, dtype=np.float64)
    intro_mask = t < 6.0
    y[intro_mask] = (
        0.16 * np.sin(2.0 * np.pi * 600.0 * t[intro_mask])
        + 0.14 * np.sin(2.0 * np.pi * 55.0 * t[intro_mask])
    )

    # 6.0-25.0s drop section: sharp timbral shift (880Hz + 1320Hz chords) + 128 BPM percussive kicks (0.46875s)
    drop_mask = t >= 6.0
    y[drop_mask] = (
        0.22 * np.sin(2.0 * np.pi * 880.0 * t[drop_mask])
        + 0.14 * np.sin(2.0 * np.pi * 1320.0 * t[drop_mask])
        + 0.10 * np.sin(2.0 * np.pi * 220.0 * t[drop_mask])
    )

    beat_period = 60.0 / 128.0  # 0.46875s
    kick_len = int(0.11 * sr)
    kt = np.arange(kick_len, dtype=np.float64) / sr
    # Pitch-dropping punchy sine kick + tiny transient click (loud in 38-125 Hz)
    kick_wave = 0.85 * np.exp(-kt * 26.0) * np.sin(2.0 * np.pi * (95.0 - 45.0 * (kt / 0.11)) * kt)

    cur_t = 6.0
    while cur_t + 0.12 < dur:
        idx0 = int(round(cur_t * sr))
        end_i = min(n, idx0 + kick_len)
        y[idx0:end_i] += kick_wave[: end_i - idx0]
        cur_t += beat_period

    y = np.clip(y, -0.95, 0.95)
    pcm16 = (y * 32767.0).astype(np.int16)
    stereo = np.column_stack([pcm16, pcm16]).reshape(-1)
    with wave.open(str(out_wav), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(stereo.tobytes())
    return out_wav


def test_sequential_neural_pipeline_foote_kicks_and_psutil_ram(tmp_path: Path) -> None:
    wav_path = _write_synthetic_25s_drop_wav(tmp_path / "synth_25s_128bpm.wav")

    proc = psutil.Process(os.getpid())
    rss_before_mb = proc.memory_info().rss / (1024.0 * 1024.0)

    result = analyze_audio_neural_pipeline(
        wav_path,
        clip_duration_sec=20.0,
        beat_model="small0",
        enable_lyrics=False,
        force_dsp=True,
    )

    rss_after_mb = proc.memory_info().rss / (1024.0 * 1024.0)
    parent_delta_mb = rss_after_mb - rss_before_mb

    # 1) Foote Drop within < 0.15s of true 6.0s drop
    best_drop = float(result["dropTime"])
    assert abs(best_drop - 6.0) < 0.15, f"Expected drop ~6.0s, got {best_drop}s"

    # 2) Zero false kicks during sustained 55Hz + 600Hz intro (0.0s - 5.7s)
    kicks = [float(k) for k in result["kickTimes"]]
    intro_kicks = [k for k in kicks if k <= 5.7]
    assert intro_kicks == [], f"Found false kicks in drumless intro: {intro_kicks}"

    # 3) Steady post-drop kicks with IBIs tightly locked (std dev < 25 ms)
    post_kicks = [k for k in kicks if k >= 5.95]
    assert len(post_kicks) >= 24, f"Too few post-drop kicks detected: {len(post_kicks)}"
    ibis_ms = np.diff(post_kicks) * 1000.0
    ibi_std_ms = float(np.std(ibis_ms))
    assert ibi_std_ms < 25.0, f"Post-drop kick std dev too high: {ibi_std_ms:.2f}ms"

    # 4) Subprocess memory isolation: parent RSS growth < 80 MB & child peak < 2200 MB
    assert parent_delta_mb < 80.0, f"Parent RSS grew too much: {parent_delta_mb:.2f} MB"
    stats = result["stageStats"]
    for st_name in ("drums", "beats"):
        st = stats[st_name]
        assert 0.0 < float(st["peak_rss_mb"]) < 2200.0
        assert float(st["parent_rss_delta_mb"]) < 80.0


def test_quantize_kicks_and_foote_direct_contract() -> None:
    # Build synthetic 10ms envelope with 0 energy in [0..5.7s] and crisp 128 BPM impulses from 6.0s
    hop_sec = 0.01
    n_env = 2500
    env = np.zeros(n_env, dtype=np.float32)
    env[0:580] = 0.002  # tiny continuous baseline
    beat_period = 60.0 / 128.0
    beats = [round(i * beat_period, 4) for i in range(int(24.5 / beat_period))]
    downbeats = [beats[i] for i in range(0, len(beats), 4)]
    for b in beats:
        if b >= 5.95:
            idx = int(round(b / hop_sec))
            if idx < n_env:
                env[idx] = 0.85

    kicks = quantize_kicks_from_drums_and_beats(env, beats, env_hop_sec=hop_sec)
    assert all(k >= 5.85 for k in kicks)
    assert len(kicks) >= 35

    # Direct Foote Drop test on 25s synthesized audio
    sr = 22050
    t = np.arange(int(25.0 * sr), dtype=np.float32) / sr
    y = np.where(t < 6.0, 0.2 * np.sin(2 * np.pi * 600 * t), 0.3 * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)
    foote = detect_foote_drops(y, sr, beats, downbeats, env, env_hop_sec=hop_sec, clip_duration_sec=20.0)
    assert abs(float(foote["bestDropTime"]) - 6.0) < 0.15


def test_cpu_onnx_session_forbids_directml(monkeypatch, tmp_path: Path) -> None:
    fake_model = tmp_path / "dummy.onnx"
    fake_model.write_bytes(b"onnx")
    recorded: dict[str, object] = {}

    class FakeSessionOptions:
        def __init__(self) -> None:
            self.intra_op_num_threads = 0
            self.inter_op_num_threads = 0

    class FakeInferenceSession:
        def __init__(self, path, sess_options=None, providers=None) -> None:
            recorded["path"] = path
            recorded["intra"] = sess_options.intra_op_num_threads
            recorded["inter"] = sess_options.inter_op_num_threads
            recorded["providers"] = list(providers or [])

    fake_ort = types.SimpleNamespace(
        SessionOptions=FakeSessionOptions,
        InferenceSession=FakeInferenceSession,
    )
    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort)

    create_cpu_onnx_session(fake_model)
    assert recorded["providers"] == ["CPUExecutionProvider"]
    assert "DmlExecutionProvider" not in recorded["providers"]
    assert recorded["intra"] == 4
    assert recorded["inter"] == 1


def test_server_analyze_neural_and_ai_config_endpoints(monkeypatch, tmp_path: Path) -> None:
    wav_path = _write_synthetic_25s_drop_wav(tmp_path / "api_25s.wav")
    client = TestClient(app)

    with open(wav_path, "rb") as fh:
        res = client.post(
            "/api/analyze-neural",
            files={"audio_file": ("api_25s.wav", fh, "audio/wav")},
            data={"clip_duration_sec": "20.0", "beat_model": "small0", "force_dsp": "true"},
            headers={"X-Session-ID": "bc_neural_test"},
        )
    assert res.status_code == 200, res.text
    payload = res.json()
    assert abs(float(payload["dropTime"]) - 6.0) < 0.15
    assert [k for k in payload["kickTimes"] if k <= 5.7] == []
    st = payload["stageStats"]
    assert float(st["drums"]["peak_rss_mb"]) < 2200.0
    assert float(st["beats"]["peak_rss_mb"]) < 2200.0

    # Verify clean Qwen defaults when .env.local does not override AI_MODEL/DEEPSEEK_MODEL
    import server.app as server_app

    monkeypatch.setattr(server_app, "_get_env_val", lambda _k, default="": default)
    ai_cfg = client.get("/api/ai/config")
    assert ai_cfg.status_code == 200
    assert ai_cfg.json()["model"] == "qwen-flash"
    assert "dashscope" in ai_cfg.json()["baseUrl"].lower()
    assert neural_music is not None
