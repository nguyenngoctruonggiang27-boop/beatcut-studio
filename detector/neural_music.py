"""Sequential CPU-only ONNX & DSP music analysis pipeline (8 GB RAM safe)."""

from __future__ import annotations

import argparse
import gc
import importlib.util
import json
import os
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import librosa
import numpy as np
from scipy.ndimage import maximum_filter1d
from scipy.signal import butter, find_peaks, sosfiltfilt

from beat_engine.analyzer import decode_audio_mono
from bootstrap.ffmpeg_utils import probe_media, run_ffmpeg
from bootstrap.safe_fs import PROJECT_ROOT, atomic_write_json, ensure_dir, safe_delete_temp
from detector.foote_drop import detect_foote_drops

ANALYSIS_SR = 22050
ENV_HOP_SEC = 0.01
BEAT_THIS_REPO = "nilsbc/beat-this-onnx"
BEAT_THIS_CACHE_DIR = PROJECT_ROOT / "models" / "beat_this_onnx"


def _windows_subprocess_flags() -> int:
    if os.name == "nt":
        create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        below_normal = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0x00004000)
        return create_no_window | below_normal
    return 0


class SequentialSubprocessRunner:
    """Launch a short-lived Python worker process and poll child RSS until OS reclaims 100% RAM."""

    def __init__(self, poll_interval_sec: float = 0.05) -> None:
        self.poll_interval_sec = max(0.01, float(poll_interval_sec))

    def run(
        self,
        module: str,
        args: list[str],
        *,
        cwd: str | Path | None = None,
        timeout_sec: float = 300.0,
    ) -> dict[str, Any]:
        import psutil

        parent_proc = psutil.Process(os.getpid())
        parent_rss_before_mb = parent_proc.memory_info().rss / (1024.0 * 1024.0)

        env = os.environ.copy()
        env["OMP_NUM_THREADS"] = "4"
        env["MKL_NUM_THREADS"] = "4"
        env["OPENBLAS_NUM_THREADS"] = "4"
        env["NUMEXPR_NUM_THREADS"] = "4"
        env["ORT_DISABLE_ALL_PROVIDERS_EXCEPT_CPU"] = "1"
        env.setdefault("PYTHONIOENCODING", "utf-8")

        work_dir = str(cwd or PROJECT_ROOT)
        existing_pp = env.get("PYTHONPATH", "")
        root_str = str(PROJECT_ROOT)
        if root_str not in existing_pp.split(os.pathsep):
            env["PYTHONPATH"] = f"{root_str}{os.pathsep}{existing_pp}" if existing_pp else root_str

        cmd = [sys.executable, "-m", module, *args]
        t0 = time.monotonic()
        proc = subprocess.Popen(
            cmd,
            cwd=work_dir,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            shell=False,
            creationflags=_windows_subprocess_flags(),
        )

        stdout_chunks: list[bytes] = []
        stderr_chunks: list[bytes] = []

        def _drain(stream: Any, bucket: list[bytes]) -> None:
            if stream is None:
                return
            try:
                while True:
                    chunk = stream.read(8192)
                    if not chunk:
                        break
                    bucket.append(chunk)
            except Exception:
                pass

        t_out = threading.Thread(target=_drain, args=(proc.stdout, stdout_chunks), daemon=True)
        t_err = threading.Thread(target=_drain, args=(proc.stderr, stderr_chunks), daemon=True)
        t_out.start()
        t_err.start()

        peak_rss_mb = 0.0
        child_ps: psutil.Process | None = None
        try:
            child_ps = psutil.Process(proc.pid)
        except Exception:
            child_ps = None

        def _sample_tree_rss_mb(proc_obj: psutil.Process | None) -> float:
            if proc_obj is None:
                return 0.0
            total_bytes = 0
            try:
                total_bytes += proc_obj.memory_info().rss
                for ch in proc_obj.children(recursive=True):
                    try:
                        total_bytes += ch.memory_info().rss
                    except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
                        pass
            except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
                return 0.0
            return total_bytes / (1024.0 * 1024.0)

        try:
            while proc.poll() is None:
                if (time.monotonic() - t0) > timeout_sec:
                    try:
                        proc.kill()
                        proc.wait(timeout=2.0)
                    except Exception:
                        pass
                    raise TimeoutError(f"Worker {module} vượt quá giới hạn {timeout_sec:.0f}s.")
                rss_mb = _sample_tree_rss_mb(child_ps)
                if rss_mb > peak_rss_mb:
                    peak_rss_mb = rss_mb
                time.sleep(self.poll_interval_sec)

            # Sample one final time if available before handle closes
            rss_mb = _sample_tree_rss_mb(child_ps)
            if rss_mb > peak_rss_mb:
                peak_rss_mb = rss_mb

            rc = proc.wait(timeout=5.0)
        finally:
            t_out.join(timeout=2.0)
            t_err.join(timeout=2.0)
            for s in (proc.stdout, proc.stderr):
                if s is not None:
                    try:
                        s.close()
                    except Exception:
                        pass

        elapsed_sec = time.monotonic() - t0
        stdout_text = b"".join(stdout_chunks).decode("utf-8", errors="replace").strip()
        stderr_text = b"".join(stderr_chunks).decode("utf-8", errors="replace").strip()

        if rc != 0:
            tail = "\n".join(stderr_text.splitlines()[-12:]) or stdout_text[-300:]
            raise RuntimeError(f"Worker {module} exited with code {rc}: {tail}")

        gc.collect()
        parent_rss_after_mb = parent_proc.memory_info().rss / (1024.0 * 1024.0)

        return {
            "module": module,
            "returncode": rc,
            "elapsed_sec": round(elapsed_sec, 3),
            "peak_rss_mb": round(peak_rss_mb, 2),
            "parent_rss_before_mb": round(parent_rss_before_mb, 2),
            "parent_rss_after_mb": round(parent_rss_after_mb, 2),
            "parent_rss_delta_mb": round(parent_rss_after_mb - parent_rss_before_mb, 2),
            "stdout": stdout_text,
            "stderr": stderr_text,
        }


def create_cpu_onnx_session(model_path: str | Path) -> Any:
    """Create a strict CPUExecutionProvider ONNX Runtime session (4 intra-op, 1 inter-op)."""
    p = Path(model_path)
    if not p.is_file():
        raise FileNotFoundError(f"Không tìm thấy model ONNX: {p}")

    import onnxruntime as ort  # type: ignore

    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = 4
    sess_opts.inter_op_num_threads = 1
    return ort.InferenceSession(
        str(p),
        sess_options=sess_opts,
        providers=["CPUExecutionProvider"],
    )


def _butter_bandpass_sos(low_hz: float, high_hz: float, sr: int, order: int = 4) -> np.ndarray:
    nyq = 0.5 * float(sr)
    lo = max(0.001, low_hz / nyq)
    hi = min(0.995, high_hz / nyq)
    return butter(order, [lo, hi], btype="bandpass", output="sos")


def _extract_kick_envelope_from_drums(
    drums_mono: np.ndarray,
    sr: int,
    *,
    env_hop_sec: float = ENV_HOP_SEC,
) -> np.ndarray:
    """Extract 38-125 Hz RMS envelope with positive half-wave onset weighting."""
    y = np.asarray(drums_mono, dtype=np.float32).reshape(-1)
    if y.size == 0 or sr <= 300:
        return np.zeros(0, dtype=np.float32)

    if y.size > 32:
        sos = _butter_bandpass_sos(38.0, 125.0, sr, order=4)
        y_kick = sosfiltfilt(sos, y).astype(np.float32)
    else:
        y_kick = y

    hop_len = max(16, int(round(env_hop_sec * sr)))
    n_frames = max(1, y_kick.size // hop_len)
    trimmed = y_kick[: n_frames * hop_len].reshape((n_frames, hop_len))
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1)).astype(np.float32)

    # Positive half-wave onset weighting: steady continuous drone -> ~0, percussive kick -> crisp spike
    pos_rise = np.zeros_like(rms)
    for idx in range(1, rms.size):
        pre_lo = max(0, idx - 3)
        baseline = float(np.min(rms[pre_lo:idx]))
        diff = float(rms[idx]) - baseline
        if diff > 0.0:
            pos_rise[idx] = diff
    if rms.size > 0 and rms[0] > 0.0:
        pos_rise[0] = 0.0

    kick_env = np.sqrt(np.maximum(0.0, rms) * np.maximum(0.0, pos_rise)).astype(np.float32)
    return kick_env


def _find_high_energy_window_start(audio_path: Path, total_dur: float, window_sec: float = 85.0) -> float:
    """Locate the highest-energy [start, start + window_sec] offset for tracks > 90s."""
    if total_dur <= window_sec:
        return 0.0
    y_low, _ = decode_audio_mono(audio_path, sr=8000)
    if y_low.size < 8000:
        return 0.0
    sec_len = 8000
    n_sec = max(1, y_low.size // sec_len)
    sec_rms = np.sqrt(np.mean(y_low[: n_sec * sec_len].reshape((n_sec, sec_len)) ** 2, axis=1))
    win_secs = max(10, min(n_sec, int(round(window_sec))))
    if n_sec <= win_secs:
        return 0.0
    csum = np.concatenate(([0.0], np.cumsum(sec_rms, dtype=np.float64)))
    win_sums = csum[win_secs:] - csum[:-win_secs]
    best_start = int(np.argmax(win_sums))
    max_start = max(0.0, total_dur - window_sec)
    return round(min(max_start, float(best_start)), 3)


def _try_demucs_drums_stem(trimmed_wav: Path, target_sr: int) -> np.ndarray | None:
    """Lazy-try demucs_onnx htdemucs-ft-drums-onnx; return mono float32 or None if unavailable."""
    if importlib.util.find_spec("demucs_onnx") is None:
        return None
    try:
        from demucs_onnx import separate_stem  # type: ignore
    except Exception:
        return None

    res: Any = None
    for call_kwargs in (
        {"model": "htdemucs-ft-drums-onnx", "precision": "fp16weights", "providers": ["cpu"]},
        {"precision": "fp16weights", "providers": ["cpu"]},
    ):
        try:
            res = separate_stem(str(trimmed_wav), "drums", **call_kwargs)
            break
        except TypeError:
            continue
        except Exception:
            return None

    if res is None:
        return None

    if isinstance(res, (str, Path)) and Path(res).is_file():
        y_drums, _ = decode_audio_mono(res, sr=target_sr)
        return y_drums

    if isinstance(res, tuple) and len(res) >= 1:
        arr = np.asarray(res[0], dtype=np.float32)
        src_sr = int(res[1]) if len(res) > 1 and isinstance(res[1], (int, float)) else 44100
    else:
        arr = np.asarray(res, dtype=np.float32)
        src_sr = 44100

    if arr.size == 0:
        return None
    if arr.ndim == 2:
        mono = np.mean(arr, axis=0 if arr.shape[0] <= 8 else 1).astype(np.float32)
    else:
        mono = arr.reshape(-1).astype(np.float32)
    if src_sr != target_sr and mono.size > 16:
        mono = librosa.resample(mono, orig_sr=src_sr, target_sr=target_sr).astype(np.float32)
    return mono


def run_drums_stage(
    audio_path: str | Path,
    out_npz_path: str | Path,
    out_json_path: str | Path,
) -> dict[str, Any]:
    """Stage 1: Isolate drums/percussive stem and extract 10ms 38-125 Hz kick envelope."""
    src = Path(audio_path)
    if not src.is_file():
        raise FileNotFoundError(f"Không tìm thấy file nhạc: {src}")

    probe = probe_media(src)
    duration_sec = float(probe.duration_sec or 0.0)
    window_offset_sec = 0.0
    slice_dur_sec = duration_sec

    work_dir: Path | None = None
    trimmed_wav = src
    try:
        if duration_sec > 90.0:
            slice_dur_sec = 85.0
            window_offset_sec = _find_high_energy_window_start(src, duration_sec, window_sec=slice_dur_sec)
            work_dir = ensure_dir(Path(out_npz_path).parent / f"_drums_slice_{uuid.uuid4().hex[:6]}")
            trimmed_wav = work_dir / "trimmed.wav"
            run_ffmpeg(
                [
                    "-y",
                    "-ss",
                    f"{window_offset_sec:.3f}",
                    "-t",
                    f"{slice_dur_sec:.3f}",
                    "-i",
                    str(src),
                    "-vn",
                    "-acodec",
                    "pcm_s16le",
                    "-ar",
                    "44100",
                    "-ac",
                    "2",
                    str(trimmed_wav),
                ],
                timeout=60,
            )

        backend = "hpss_fallback"
        y_drums = _try_demucs_drums_stem(trimmed_wav, ANALYSIS_SR)
        if y_drums is not None and y_drums.size > 0:
            backend = "demucs_onnx"
        else:
            y_mono, decoded_dur = decode_audio_mono(trimmed_wav, sr=ANALYSIS_SR)
            if duration_sec <= 0.0:
                duration_sec = decoded_dur
            if y_mono.size >= 2048:
                _, y_drums = librosa.effects.hpss(y_mono, margin=2.0)
            else:
                y_drums = y_mono

        kick_env = _extract_kick_envelope_from_drums(y_drums, ANALYSIS_SR, env_hop_sec=ENV_HOP_SEC)

        out_npz = Path(out_npz_path)
        ensure_dir(out_npz.parent)
        np.savez_compressed(
            out_npz,
            drums_kick_envelope=kick_env,
            env_hop_sec=np.float32(ENV_HOP_SEC),
            window_offset_sec=np.float32(window_offset_sec),
            duration_sec=np.float32(duration_sec),
            sr=np.int32(ANALYSIS_SR),
        )

        meta = {
            "out_npz": str(out_npz),
            "env_hop_sec": ENV_HOP_SEC,
            "window_offset_sec": round(float(window_offset_sec), 3),
            "duration_sec": round(float(duration_sec), 4),
            "backend": backend,
            "n_frames": int(kick_env.size),
        }
        atomic_write_json(out_json_path, meta)
        return meta
    finally:
        if work_dir is not None and work_dir.exists():
            safe_delete_temp(work_dir)
        gc.collect()


def _resolve_beat_this_models(beat_model: str) -> tuple[Path | None, Path | None]:
    """Check local cache (and lazy-download via huggingface_hub if installed) for beat_this ONNX files."""
    model_key = "final0" if str(beat_model).strip().lower() == "final0" else "small0"
    model_filename = f"beat_this_{model_key}.onnx"
    logmel_filename = "logmel.onnx"

    cache_dir = BEAT_THIS_CACHE_DIR
    model_path = cache_dir / model_filename
    logmel_path = cache_dir / logmel_filename

    if not model_path.is_file() and importlib.util.find_spec("huggingface_hub") is not None:
        try:
            from huggingface_hub import hf_hub_download  # type: ignore

            ensure_dir(cache_dir)
            hf_hub_download(repo_id=BEAT_THIS_REPO, filename=model_filename, local_dir=str(cache_dir))
            if not logmel_path.is_file():
                try:
                    hf_hub_download(repo_id=BEAT_THIS_REPO, filename=logmel_filename, local_dir=str(cache_dir))
                except Exception:
                    pass
        except Exception:
            pass

    return (
        model_path if model_path.is_file() else None,
        logmel_path if logmel_path.is_file() else None,
    )


def _compute_logmel_fallback(y_22k: np.ndarray) -> np.ndarray:
    """Compute beat_this-compatible log-mel spectrogram (50 fps: n_fft=1024, hop=441, n_mels=128, fmin=30)."""
    mel = librosa.feature.melspectrogram(
        y=y_22k,
        sr=ANALYSIS_SR,
        n_fft=1024,
        hop_length=441,
        n_mels=128,
        fmin=30.0,
        power=1.0,
    )
    logmel = np.log1p(1000.0 * np.maximum(0.0, mel)).astype(np.float32)
    return logmel.T  # (T, 128)


def _run_beat_this_onnx(
    y_22k: np.ndarray,
    model_path: Path,
    logmel_path: Path | None,
) -> tuple[list[float], list[float]] | None:
    """Run CPU ONNX beat_this inference + scipy peak picking (no madmom)."""
    if importlib.util.find_spec("onnxruntime") is None:
        return None

    try:
        if logmel_path is not None and logmel_path.is_file():
            logmel_sess = create_cpu_onnx_session(logmel_path)
            lm_in = logmel_sess.get_inputs()[0].name
            lm_outs = [o.name for o in logmel_sess.get_outputs()]
            lm_res = logmel_sess.run(lm_outs, {lm_in: y_22k.astype(np.float32)[None, :]})
            mel_frames = np.asarray(lm_res[0], dtype=np.float32)
            if mel_frames.ndim == 3:
                mel_frames = mel_frames[0]
            if mel_frames.shape[0] == 128 and mel_frames.shape[1] != 128:
                mel_frames = mel_frames.T
            del logmel_sess
            gc.collect()
        else:
            mel_frames = _compute_logmel_fallback(y_22k)

        if mel_frames.shape[0] < 10:
            return None

        beat_sess = create_cpu_onnx_session(model_path)
        in_meta = beat_sess.get_inputs()[0]
        in_name = in_meta.name
        out_names = [o.name for o in beat_sess.get_outputs()]
        in_rank = len(in_meta.shape) if getattr(in_meta, "shape", None) else 3

        chunk_size = 1500
        total_frames = mel_frames.shape[0]
        beat_logits_chunks: list[np.ndarray] = []
        downbeat_logits_chunks: list[np.ndarray] = []

        for s in range(0, total_frames, chunk_size):
            chunk = mel_frames[s : s + chunk_size]
            x = chunk[None, :, :] if in_rank == 3 else chunk
            outs = beat_sess.run(out_names, {in_name: x.astype(np.float32)})
            b_arr = np.asarray(outs[0], dtype=np.float32).reshape(-1)
            db_arr = np.asarray(outs[1], dtype=np.float32).reshape(-1) if len(outs) > 1 else np.zeros_like(b_arr)
            beat_logits_chunks.append(b_arr[: chunk.shape[0]])
            downbeat_logits_chunks.append(db_arr[: chunk.shape[0]])

        del beat_sess
        gc.collect()

        beat_logits = np.concatenate(beat_logits_chunks)
        db_logits = np.concatenate(downbeat_logits_chunks)
        beat_probs = 1.0 / (1.0 + np.exp(-np.clip(beat_logits, -30.0, 30.0)))
        db_probs = 1.0 / (1.0 + np.exp(-np.clip(db_logits, -30.0, 30.0)))

        fps = 50.0  # 22050 / 441
        beat_peaks, _ = find_peaks(beat_probs, height=0.35, distance=int(0.25 * fps))
        db_peaks, _ = find_peaks(db_probs, height=0.30, distance=int(1.0 * fps))

        beats = [round(float(p / fps), 4) for p in beat_peaks.tolist()]
        downbeats = [round(float(p / fps), 4) for p in db_peaks.tolist()]
        if len(beats) < 4:
            return None
        return beats, downbeats
    except Exception:
        return None


def _run_dsp_beats_fallback(y_22k: np.ndarray, duration_sec: float) -> tuple[float, list[float], list[float]]:
    """Estimate BPM in [85, 165], lock uniform beat lattice onto kick phase, and align 4/4 downbeats."""
    if y_22k.size < 2048 or duration_sec <= 0.5:
        return 120.0, [], []

    _, y_perc = librosa.effects.hpss(y_22k, margin=2.0)

    hop_len = 221  # ~10.02ms at 22050 Hz
    hop_sec = hop_len / float(ANALYSIS_SR)

    # Percussive low-band (38-150 Hz) kick envelope + broadband percussive onset strength
    sos_low = _butter_bandpass_sos(38.0, 150.0, ANALYSIS_SR, order=4)
    y_perc_low = sosfiltfilt(sos_low, y_perc).astype(np.float32) if y_perc.size > 32 else y_perc
    n_frames = max(1, y_perc_low.size // hop_len)
    trimmed_low = y_perc_low[: n_frames * hop_len].reshape((n_frames, hop_len))
    low_rms = np.sqrt(np.mean(trimmed_low * trimmed_low, axis=1)).astype(np.float32)

    low_flux = np.zeros_like(low_rms)
    for idx in range(1, low_rms.size):
        pre_lo = max(0, idx - 3)
        diff = float(low_rms[idx]) - float(np.min(low_rms[pre_lo:idx]))
        if diff > 0.0:
            low_flux[idx] = diff

    broad_onset = librosa.onset.onset_strength(y=y_perc, sr=ANALYSIS_SR, hop_length=hop_len, aggregate=np.median)
    if broad_onset.size != n_frames:
        broad_onset = np.interp(
            np.linspace(0.0, 1.0, n_frames),
            np.linspace(0.0, 1.0, max(1, broad_onset.size)),
            broad_onset if broad_onset.size > 0 else np.zeros(1, dtype=np.float32),
        ).astype(np.float32)

    low_max = float(np.max(low_flux))
    broad_max = float(np.max(broad_onset))
    low_norm = (low_flux / low_max) if low_max > 1e-6 else np.zeros_like(low_flux)
    broad_norm = (broad_onset / broad_max) if broad_max > 1e-6 else np.zeros_like(broad_onset)
    onset_env = (0.65 * low_norm + 0.35 * broad_norm).astype(np.float32)

    if float(np.max(onset_env)) <= 1e-6:
        bpm = 120.0
        period = 60.0 / bpm
        beats = [round(t, 4) for t in np.arange(0.0, duration_sec, period).tolist()]
        return bpm, beats, beats[::4]

    # Small tolerance (~20ms) max-filter for robust comb-filter alignment
    onset_smooth = maximum_filter1d(onset_env, size=3).astype(np.float64)

    # Active-energy weighting: focus comb energy on frames with real onset activity
    env_p85 = float(np.percentile(onset_smooth, 85))
    peak_mask = onset_smooth >= max(0.15, 0.30 * env_p85)
    active_times = np.flatnonzero(peak_mask).astype(np.float64) * hop_sec

    def _score_bpm_phase(bpm_cand: float, phase_step: float = 0.01) -> tuple[float, float]:
        period = 60.0 / bpm_cand
        phases = np.arange(0.0, period, phase_step, dtype=np.float64)
        best_sc = -1.0
        best_ph = 0.0
        k_max = int(np.floor(duration_sec / period)) + 1
        ks = np.arange(k_max, dtype=np.float64)[:, None]  # (K, 1)
        grid = phases[None, :] + ks * period  # (K, P)
        valid = grid < duration_sec
        idx_grid = np.clip(np.round(grid / hop_sec).astype(np.int64), 0, onset_smooth.size - 1)
        vals = np.where(valid, onset_smooth[idx_grid], 0.0)

        # Restrict evaluation to active region if track has quiet intro
        if active_times.size >= 4:
            act_lo = float(active_times[0]) - 0.1
            act_hi = float(active_times[-1]) + 0.1
            act_valid = valid & (grid >= act_lo) & (grid <= act_hi)
            counts = np.maximum(1.0, np.sum(act_valid, axis=0))
            mean_hits = np.sum(np.where(act_valid, vals, 0.0), axis=0) / counts
        else:
            counts = np.maximum(1.0, np.sum(valid, axis=0))
            mean_hits = np.sum(vals, axis=0) / counts

        best_col = int(np.argmax(mean_hits))
        best_sc = float(mean_hits[best_col])
        best_ph = float(phases[best_col])
        return best_sc, best_ph

    # Coarse scan in [85, 165] BPM
    coarse_bpms = np.arange(85.0, 165.5, 0.5)
    coarse_scores: list[tuple[float, float, float]] = []
    for cand in coarse_bpms.tolist():
        sc, ph = _score_bpm_phase(cand, phase_step=0.01)
        coarse_scores.append((sc, cand, ph))

    coarse_scores.sort(key=lambda item: item[0], reverse=True)
    best_coarse_sc, best_coarse_bpm, _ = coarse_scores[0]

    # Resolve half/double tempo ambiguity inside [85, 165]: prefer double tempo if >= 88% of score
    for sc, cand, _ in coarse_scores:
        if abs(cand - 2.0 * best_coarse_bpm) <= 2.5 and sc >= 0.88 * best_coarse_sc:
            best_coarse_bpm = cand
            best_coarse_sc = sc
            break

    # Fine scan +-1.5 BPM at 0.05 BPM resolution and 0.002s phase resolution
    fine_bpms = np.arange(max(85.0, best_coarse_bpm - 1.5), min(165.0, best_coarse_bpm + 1.5) + 0.025, 0.05)
    best_bpm = best_coarse_bpm
    best_phase = 0.0
    best_fine_sc = -1.0
    for cand in fine_bpms.tolist():
        sc, ph = _score_bpm_phase(cand, phase_step=0.002)
        if sc > best_fine_sc:
            best_fine_sc = sc
            best_bpm = cand
            best_phase = ph

    period = 60.0 / best_bpm
    beats: list[float] = []
    t_cur = best_phase
    while t_cur < duration_sec - 0.02:
        beats.append(round(float(t_cur), 4))
        t_cur += period

    if len(beats) < 4:
        return round(best_bpm, 2), beats, beats[::4]

    # Align 4/4 downbeats with real beat 1 (prefer sharp kick entry / structural onset jump)
    phase_scores = [0.0, 0.0, 0.0, 0.0]
    for r in range(4):
        bar_score = 0.0
        for idx in range(r, len(beats), 4):
            bt = beats[idx]
            f_idx = int(np.clip(round(bt / hop_sec), 0, onset_smooth.size - 1))
            cur_val = float(onset_smooth[f_idx])
            pre_lo = max(0, int(round((bt - 2.0) / hop_sec)))
            pre_hi = max(pre_lo + 1, int(round((bt - 0.15) / hop_sec)))
            pre_mean = float(np.mean(onset_env[pre_lo:pre_hi])) if pre_hi > pre_lo else 0.0
            entry_jump = max(0.0, cur_val - pre_mean)
            bar_score += cur_val + 2.5 * entry_jump
        phase_scores[r] = bar_score

    best_r = int(np.argmax(phase_scores))
    downbeats = [beats[i] for i in range(best_r, len(beats), 4)]
    return round(float(best_bpm), 2), beats, downbeats


def run_beats_stage(
    audio_path: str | Path,
    out_json_path: str | Path,
    *,
    beat_model: str = "small0",
    force_dsp: bool = False,
) -> dict[str, Any]:
    """Stage 2: Resample to 22,050 Hz mono and detect beats & downbeats via beat_this ONNX or DSP fallback."""
    src = Path(audio_path)
    if not src.is_file():
        raise FileNotFoundError(f"Không tìm thấy file nhạc: {src}")

    y_22k, duration_sec = decode_audio_mono(src, sr=ANALYSIS_SR)
    if duration_sec <= 0.0 and y_22k.size > 0:
        duration_sec = float(y_22k.size / float(ANALYSIS_SR))

    backend = "dsp_fallback"
    beats: list[float] = []
    downbeats: list[float] = []
    bpm = 120.0

    if not force_dsp:
        model_path, logmel_path = _resolve_beat_this_models(beat_model)
        if model_path is not None:
            onnx_res = _run_beat_this_onnx(y_22k, model_path, logmel_path)
            if onnx_res is not None:
                beats, downbeats = onnx_res
                backend = "beat_this_onnx"
                if len(beats) >= 2:
                    ibis = np.diff(np.asarray(beats, dtype=np.float64))
                    med_ibi = float(np.median(ibis))
                    if 0.25 <= med_ibi <= 1.2:
                        bpm = round(60.0 / med_ibi, 2)

    if backend != "beat_this_onnx":
        bpm, beats, downbeats = _run_dsp_beats_fallback(y_22k, duration_sec)

    result = {
        "bpm": round(float(bpm), 2),
        "beats": beats,
        "downbeats": downbeats,
        "duration_sec": round(float(duration_sec), 4),
        "backend": backend,
        "beat_model": beat_model,
    }
    atomic_write_json(out_json_path, result)
    del y_22k
    gc.collect()
    return result


def quantize_kicks_from_drums_and_beats(
    drums_kick_envelope: np.ndarray,
    beats: list[float],
    *,
    env_hop_sec: float = 0.01,
    window_sec: float = 0.06,
) -> list[float]:
    """Gate uniform beat grid against kick envelope using adaptive global + local floors and 3-beat state filter."""
    env = np.asarray(drums_kick_envelope, dtype=np.float32).reshape(-1)
    if env.size == 0 or not beats:
        return []

    hop_sec = max(1e-4, float(env_hop_sec))
    win_frames = max(1, int(round(window_sec / hop_sec)))
    local_half_frames = max(10, int(round(1.5 / hop_sec)))

    n_beats = len(beats)
    beat_peaks = np.zeros(n_beats, dtype=np.float32)
    local_floors = np.zeros(n_beats, dtype=np.float32)

    for i, b in enumerate(beats):
        c_idx = int(round(float(b) / hop_sec))
        w0 = max(0, c_idx - win_frames)
        w1 = min(env.size, c_idx + win_frames + 1)
        if w1 > w0:
            beat_peaks[i] = float(np.max(env[w0:w1]))

        l0 = max(0, c_idx - local_half_frames)
        l1 = min(env.size, c_idx + local_half_frames + 1)
        if l1 > l0:
            # Local quiet baseline (35th percentile around the beat)
            local_floors[i] = float(np.percentile(env[l0:l1], 35))

    max_beat_peak = float(np.max(beat_peaks))
    beat_p90 = float(np.percentile(beat_peaks, 90))
    env_p75 = float(np.percentile(env, 75))

    # Reject completely kick-less tracks (e.g. pure sustained sub-bass/vocal ripple)
    if max_beat_peak <= 1e-5 or beat_p90 <= 1e-5:
        return []
    if env_p75 > 1e-6 and max_beat_peak < 3.0 * env_p75 and beat_p90 < 2.2 * env_p75:
        return []

    global_floor = max(1e-5, 0.25 * beat_p90, 2.5 * env_p75)
    raw_hits = [
        bool(beat_peaks[i] >= max(global_floor, 2.2 * float(local_floors[i])))
        for i in range(n_beats)
    ]

    # 3-beat state filter:
    # - Inactive -> Active only if >= 2 hits within [i, i+1, i+2] (suppresses isolated intro glitches)
    # - Active -> bridges at most 1 missed beat if i+1 is a hit; exits cleanly on 2+ missed beats
    kicks: list[float] = []
    active = False
    for i in range(n_beats):
        if not active:
            lookahead = raw_hits[i : min(n_beats, i + 3)]
            if raw_hits[i] and sum(1 for h in lookahead if h) >= 2:
                active = True
                kicks.append(round(float(beats[i]), 4))
        else:
            if raw_hits[i]:
                kicks.append(round(float(beats[i]), 4))
            elif (i + 1 < n_beats) and raw_hits[i + 1]:
                # Bridge single missed beat to preserve 4/4 groove
                kicks.append(round(float(beats[i]), 4))
            else:
                active = False

    return kicks


def _compute_music_telemetry(
    audio_mono: np.ndarray,
    sr: int,
    drums_kick_envelope: np.ndarray,
    *,
    bpm: float,
    music_start_offset: float,
    drop_time_rel: float,
    clip_duration_sec: float,
    clip_kicks: list[float],
    env_hop_sec: float = ENV_HOP_SEC,
) -> dict[str, Any]:
    """Build MusicTelemetry JSON object matching web-hw/src/engine/types.ts."""
    s0 = max(0, min(audio_mono.size, int(round(music_start_offset * sr))))
    s1 = max(s0, min(audio_mono.size, int(round((music_start_offset + clip_duration_sec) * sr))))
    clip = audio_mono[s0:s1]

    # Pre vs post kick envelope contrast inside clip
    e0 = max(0, min(drums_kick_envelope.size, int(round(music_start_offset / env_hop_sec))))
    e1 = max(e0, min(drums_kick_envelope.size, int(round((music_start_offset + clip_duration_sec) / env_hop_sec))))
    clip_env = drums_kick_envelope[e0:e1]

    drop_contrast_db = 0.0
    has_strong_drop = False
    if clip_env.size > 4:
        pre_lo = max(0, int(round(max(0.0, drop_time_rel - 2.5) / env_hop_sec)))
        pre_hi = max(1, min(clip_env.size, int(round(drop_time_rel / env_hop_sec))))
        post_lo = max(0, min(clip_env.size - 1, int(round(drop_time_rel / env_hop_sec))))
        post_hi = max(post_lo + 1, min(clip_env.size, int(round(min(clip_duration_sec, drop_time_rel + 2.5) / env_hop_sec))))

        pre_mean = float(np.mean(clip_env[pre_lo:pre_hi])) if pre_hi > pre_lo else 0.0
        post_slice = clip_env[post_lo:post_hi]
        post_mean = float(np.mean(post_slice)) if post_slice.size > 0 else 0.0
        post_p90 = float(np.percentile(post_slice, 90)) if post_slice.size > 0 else 0.0
        global_p95 = float(np.percentile(clip_env, 95))

        ratio = max(post_mean, 1e-5) / max(pre_mean, 1e-5)
        drop_contrast_db = round(float(np.clip(20.0 * np.log10(ratio), -20.0, 40.0)), 2)
        has_strong_drop = bool(
            drop_contrast_db >= 5.5 and global_p95 >= 0.005 and post_p90 >= 0.35 * global_p95
        )

    # Stutter intro check (10ms RMS flux peaks spaced 0.12-0.24s right before Drop)
    has_stutter_intro = False
    stutter_times: list[float] = []
    hop10 = max(80, int(round(0.01 * sr)))
    n10 = clip.size // hop10
    if n10 >= 12:
        rms10 = np.sqrt(np.mean(clip[: n10 * hop10].reshape((n10, hop10)) ** 2, axis=1))
        flux10 = np.maximum(0.0, np.diff(rms10, prepend=rms10[0]))
        flux_thresh = max(1e-4, 0.25 * float(np.percentile(flux10, 95)))
        f_start = max(1, int(round(max(0.0, drop_time_rel - 2.0) / 0.01)))
        f_end = min(n10 - 1, max(f_start, int(round(drop_time_rel / 0.01))))
        if f_end > f_start + 2:
            pk_idx, _ = find_peaks(flux10[f_start:f_end], height=flux_thresh, distance=9)
            pk_times = [round(float((f_start + p) * 0.01), 3) for p in pk_idx.tolist()]
            if len(pk_times) >= 4:
                run_start = 0
                run_len = 0
                best_start = 0
                best_len = 0
                for idx in range(1, len(pk_times)):
                    gap = pk_times[idx] - pk_times[idx - 1]
                    if 0.12 <= gap <= 0.24:
                        if run_len == 0:
                            run_start = idx - 1
                        run_len += 1
                        if run_len > best_len:
                            best_len = run_len
                            best_start = run_start
                    else:
                        run_len = 0
                if best_len >= 3:
                    has_stutter_intro = True
                    stutter_times = pk_times[best_start : best_start + best_len + 1]

    # Per-second energy timeline (max 25 points)
    n_bins = min(25, max(1, int(np.floor(clip_duration_sec))))
    raw_sec_rms: list[float] = []
    for sec in range(n_bins):
        a = min(clip.size, int(round(sec * sr)))
        b = min(clip.size, int(round((sec + 1) * sr)))
        r = float(np.sqrt(np.mean(clip[a:b] ** 2))) if b > a else 0.0
        raw_sec_rms.append(r)
    max_sec = max(1e-5, max(raw_sec_rms, default=1e-5))
    energy_timeline = [round(v / max_sec, 2) for v in raw_sec_rms]

    pre_vals = [v for i, v in enumerate(energy_timeline) if (i + 0.5) < drop_time_rel]
    post_vals = [v for i, v in enumerate(energy_timeline) if (i + 0.5) >= drop_time_rel]
    pre_drop_energy = round(sum(pre_vals) / len(pre_vals), 3) if pre_vals else 0.0
    post_drop_energy = round(sum(post_vals) / len(post_vals), 3) if post_vals else 0.0

    kick_cov = round(
        float(np.clip((len(clip_kicks) * (60.0 / max(60.0, bpm))) / max(0.5, clip_duration_sec), 0.0, 1.0)),
        3,
    )

    return {
        "bpm": round(float(bpm), 2),
        "introDuration": round(float(drop_time_rel), 3),
        "dropTime": round(float(drop_time_rel), 3),
        "clipDurationSec": round(float(clip_duration_sec), 3),
        "dropContrastDb": drop_contrast_db,
        "hasStrongDrop": has_strong_drop,
        "hasStutterIntro": has_stutter_intro,
        "stutterTimes": stutter_times,
        "kickCoverageRatio": kick_cov,
        "energyTimeline": energy_timeline,
        "preDropEnergy": pre_drop_energy,
        "postDropEnergy": post_drop_energy,
    }


def analyze_audio_neural_pipeline(
    wav_path: str | Path,
    *,
    clip_duration_sec: float = 20.0,
    beat_model: str = "small0",
    enable_lyrics: bool = False,
    whisper_model: str = "base",
    force_dsp: bool = False,
    start_sec_override: float | None = None,
) -> dict[str, Any]:
    """Orchestrate Stage 1 (drums) -> Stage 2 (beats) -> Stage 3 (Foote drop) -> optional Stage 4 (lyrics)."""
    src = Path(wav_path)
    if not src.is_file():
        raise FileNotFoundError(f"Không tìm thấy file âm thanh: {src}")

    tmp_dir = ensure_dir(PROJECT_ROOT / "temp_work" / f"neural_{uuid.uuid4().hex[:8]}")
    drums_npz = tmp_dir / "drums.npz"
    drums_json = tmp_dir / "drums.json"
    beats_json = tmp_dir / "beats.json"

    runner = SequentialSubprocessRunner()
    stage_stats: dict[str, Any] = {}

    try:
        # Stage 1: Drums/Percussive stem + 38-125 Hz kick envelope in isolated subprocess
        s1_proc = runner.run(
            "detector.neural_music",
            [
                "--stage",
                "drums",
                "--audio",
                str(src),
                "--out-npz",
                str(drums_npz),
                "--out-json",
                str(drums_json),
            ],
        )
        drums_meta = json.loads(drums_json.read_text(encoding="utf-8"))
        stage_stats["drums"] = {
            "elapsed_sec": s1_proc["elapsed_sec"],
            "peak_rss_mb": s1_proc["peak_rss_mb"],
            "parent_rss_delta_mb": s1_proc["parent_rss_delta_mb"],
            "backend": drums_meta.get("backend", "hpss_fallback"),
        }

        # Stage 2: Beat & Downbeat tracking in isolated subprocess
        beat_args = [
            "--stage",
            "beats",
            "--audio",
            str(src),
            "--out-json",
            str(beats_json),
            "--beat-model",
            str(beat_model or "small0"),
        ]
        if force_dsp:
            beat_args.append("--force-dsp")
        s2_proc = runner.run("detector.neural_music", beat_args)
        beats_meta = json.loads(beats_json.read_text(encoding="utf-8"))
        stage_stats["beats"] = {
            "elapsed_sec": s2_proc["elapsed_sec"],
            "peak_rss_mb": s2_proc["peak_rss_mb"],
            "parent_rss_delta_mb": s2_proc["parent_rss_delta_mb"],
            "backend": beats_meta.get("backend", "dsp_fallback"),
        }

        # Stage 3: Light in-process NumPy kick quantization & Foote drop detection
        t_s3 = time.monotonic()
        with np.load(drums_npz) as npz_data:
            raw_kick_env = np.asarray(npz_data["drums_kick_envelope"], dtype=np.float32)
            env_hop_sec = float(npz_data["env_hop_sec"])
            win_offset = float(npz_data["window_offset_sec"])
            track_dur = float(npz_data["duration_sec"])

        all_beats = [float(b) for b in beats_meta.get("beats", [])]
        all_downbeats = [float(db) for db in beats_meta.get("downbeats", [])]
        bpm = float(beats_meta.get("bpm", 120.0))

        # Align kick envelope to full track timeline if Stage 1 sliced > 90s audio
        if win_offset > 0.0:
            pad_frames = int(round(win_offset / env_hop_sec))
            full_frames = max(pad_frames + raw_kick_env.size, int(round(track_dur / env_hop_sec)))
            aligned_env = np.zeros(full_frames, dtype=np.float32)
            end_idx = min(full_frames, pad_frames + raw_kick_env.size)
            aligned_env[pad_frames:end_idx] = raw_kick_env[: end_idx - pad_frames]
            drums_kick_env = aligned_env
        else:
            drums_kick_env = raw_kick_env

        audio_mono, decoded_dur = decode_audio_mono(src, sr=ANALYSIS_SR)
        if track_dur <= 0.0:
            track_dur = decoded_dur

        all_kicks = quantize_kicks_from_drums_and_beats(
            drums_kick_env,
            all_beats,
            env_hop_sec=env_hop_sec,
        )

        effective_clip_dur = min(float(clip_duration_sec), track_dur) if track_dur > 0.5 else float(clip_duration_sec)
        drop_res = detect_foote_drops(
            audio_mono,
            ANALYSIS_SR,
            all_beats,
            all_downbeats,
            drums_kick_env,
            env_hop_sec=env_hop_sec,
            clip_duration_sec=effective_clip_dur,
        )

        if start_sec_override is not None:
            music_start_offset = round(
                max(0.0, min(max(0.0, track_dur - effective_clip_dur), float(start_sec_override))),
                3,
            )
        else:
            music_start_offset = float(drop_res["musicStartOffset"])

        best_global_drop = float(drop_res["bestDropTime"])
        rel_drop = round(max(0.0, min(effective_clip_dur, best_global_drop - music_start_offset)), 3)
        clip_end = music_start_offset + effective_clip_dur

        clip_beats = [
            round(b - music_start_offset, 4)
            for b in all_beats
            if music_start_offset - 0.02 <= b <= clip_end + 0.02
        ]
        clip_downbeats = [
            round(db - music_start_offset, 4)
            for db in all_downbeats
            if music_start_offset - 0.02 <= db <= clip_end + 0.02
        ]
        clip_kicks = [
            round(k - music_start_offset, 4)
            for k in all_kicks
            if music_start_offset - 0.02 <= k <= clip_end + 0.02
        ]

        telemetry = _compute_music_telemetry(
            audio_mono,
            ANALYSIS_SR,
            drums_kick_env,
            bpm=bpm,
            music_start_offset=music_start_offset,
            drop_time_rel=rel_drop,
            clip_duration_sec=effective_clip_dur,
            clip_kicks=clip_kicks,
            env_hop_sec=env_hop_sec,
        )
        stage_stats["foote_drop"] = {
            "elapsed_sec": round(time.monotonic() - t_s3, 3),
            "peak_rss_mb": 0.0,
        }

        del audio_mono, drums_kick_env
        gc.collect()

        # Stage 4: Optional faster-whisper lyrics subprocess ONLY on [musicStartOffset, +clipDuration]
        lyrics_segments: list[dict[str, Any]] = []
        if enable_lyrics:
            try:
                from detector.lyrics_pc import transcribe_clip_subprocess

                lyrics_res = transcribe_clip_subprocess(
                    src,
                    start_sec=music_start_offset,
                    duration_sec=effective_clip_dur,
                    model_size=whisper_model,
                )
                lyrics_segments = list(lyrics_res.get("segments", []))
                stage_stats["lyrics"] = lyrics_res.get("stageStats", {})
            except Exception as exc:
                stage_stats["lyrics"] = {"skipped": True, "reason": str(exc)}

        return {
            "bpm": round(bpm, 2),
            "durationSec": round(track_dur, 3),
            "clipDurationSec": round(effective_clip_dur, 3),
            "musicStartOffset": round(music_start_offset, 3),
            "dropTime": rel_drop,
            "bestDropTime": round(best_global_drop, 3),
            "beats": clip_beats,
            "downbeats": clip_downbeats,
            "kickTimes": clip_kicks,
            "allBeats": all_beats,
            "allDownbeats": all_downbeats,
            "allKickTimes": all_kicks,
            "dropCandidates": drop_res.get("dropCandidates", []),
            "noveltyCurve": drop_res.get("noveltyCurve", []),
            "lyricsSegments": lyrics_segments,
            "telemetry": telemetry,
            "stageStats": stage_stats,
        }
    finally:
        if tmp_dir.exists():
            safe_delete_temp(tmp_dir)


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="BeatCut Sequential Neural Music Stage Worker")
    parser.add_argument("--stage", required=True, choices=("drums", "beats"))
    parser.add_argument("--audio", required=True)
    parser.add_argument("--out-npz", default="")
    parser.add_argument("--out-json", required=True)
    parser.add_argument("--beat-model", default="small0")
    parser.add_argument("--force-dsp", action="store_true")
    args = parser.parse_args(argv)

    if args.stage == "drums":
        if not args.out_npz:
            parser.error("--out-npz is required for --stage drums")
        run_drums_stage(args.audio, args.out_npz, args.out_json)
    elif args.stage == "beats":
        run_beats_stage(
            args.audio,
            args.out_json,
            beat_model=args.beat_model,
            force_dsp=bool(args.force_dsp),
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
