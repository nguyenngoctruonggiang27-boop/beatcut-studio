"""Beat Engine: FFmpeg audio decode + HPSS + Butterworth 30-150Hz sub-bass isolation."""

from __future__ import annotations

import gc
from pathlib import Path
from typing import Callable

import librosa
import numpy as np
from scipy.signal import butter, find_peaks, sosfiltfilt

from bootstrap.ffmpeg_utils import open_ffmpeg_pipe, probe_media, run_ffmpeg
from bootstrap.safe_fs import ensure_dir
from core.models import BeatAnalysisResult, BeatEvent, BeatKind, sec_to_us, snap_to_frame_sec

ANALYSIS_SR = 22050
HOP_LENGTH = 128  # ~5.8ms per onset frame at 22050 Hz


def extract_audio_to_wav(source_path: str | Path, out_wav_path: str | Path) -> Path:
    """Extract audio stream from a video/audio file into 44.1kHz stereo PCM WAV without re-encoding video."""
    src = Path(source_path)
    probe = probe_media(src)
    if not probe.has_audio:
        raise ValueError("File video không có track âm thanh (silent/no audio). Vui lòng chọn file có tiếng.")

    dst = Path(out_wav_path)
    ensure_dir(dst.parent)
    run_ffmpeg(
        [
            "-y",
            "-i",
            str(src),
            "-vn",
            "-sn",
            "-dn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            str(dst),
        ],
        timeout=120,
    )
    if not dst.is_file() or dst.stat().st_size <= 44:
        raise RuntimeError(f"Không trích xuất được file âm thanh WAV từ {src.name}")
    return dst


def decode_audio_mono(audio_path: str | Path, sr: int = ANALYSIS_SR) -> tuple[np.ndarray, float]:
    """Decode audio (or video soundtrack) into mono float32 array via FFmpeg pipe."""
    probe = probe_media(audio_path)
    args = [
        "-i",
        str(Path(audio_path)),
        "-vn",
        "-sn",
        "-ac",
        "1",
        "-ar",
        str(sr),
        "-f",
        "f32le",
        "-",
    ]
    chunks: list[bytes] = []
    with open_ffmpeg_pipe(args) as proc:
        assert proc.stdout is not None
        while True:
            buf = proc.stdout.read(1024 * 256)
            if not buf:
                break
            chunks.append(buf)
    raw = b"".join(chunks)
    if not raw:
        raise RuntimeError(f"Không giải mã được âm thanh từ {audio_path}")
    usable = (len(raw) // 4) * 4
    y = np.frombuffer(raw[:usable], dtype=np.float32).copy()
    dur = probe.duration_sec if probe.duration_sec > 0 else float(len(y) / sr)
    return y, dur


def compute_waveform_peaks(y: np.ndarray, num_bins: int = 2000) -> list[float]:
    if y.size == 0:
        return [0.0] * num_bins
    n = min(num_bins, max(64, y.size))
    edges = np.linspace(0, y.size, n + 1, dtype=np.int64)
    peaks = np.zeros(n, dtype=np.float32)
    abs_y = np.abs(y)
    for i in range(n):
        seg = abs_y[edges[i] : edges[i + 1]]
        if seg.size > 0:
            peaks[i] = float(np.max(seg))
    max_val = float(np.max(peaks))
    if max_val > 1e-6:
        peaks /= max_val
    return [round(float(v), 4) for v in peaks]


def _butter_bandpass_sos(low_hz: float, high_hz: float, sr: int, order: int = 4) -> np.ndarray:
    nyq = 0.5 * sr
    lo = max(0.001, low_hz / nyq)
    hi = min(0.999, high_hz / nyq)
    return butter(order, [lo, hi], btype="bandpass", output="sos")


def _refine_onset_time(
    y_ref: np.ndarray,
    sr: int,
    coarse_time_sec: float,
    search_back_sec: float = 0.025,
    search_fwd_sec: float = 0.015,
) -> float:
    """Pinpoint the rising edge of an impact/kick transient within a tiny window (<5ms accuracy)."""
    c_idx = int(round(coarse_time_sec * sr))
    i0 = max(0, c_idx - int(round(search_back_sec * sr)))
    i1 = min(len(y_ref), c_idx + int(round(search_fwd_sec * sr)))
    if i1 - i0 < 16:
        return coarse_time_sec

    seg = np.abs(y_ref[i0:i1])
    win = max(8, int(0.003 * sr))  # 3ms smoothing window
    kernel = np.ones(win, dtype=np.float32) / float(win)
    env = np.convolve(seg, kernel, mode="same")
    peak_val = float(np.max(env))
    if peak_val <= 1e-6:
        return coarse_time_sec

    # Rising edge: first sample crossing 22% of local peak before peak index
    peak_local = int(np.argmax(env))
    thresh = 0.22 * peak_val
    rising = np.where(env[: peak_local + 1] >= thresh)[0]
    best_local = int(rising[0]) if rising.size > 0 else peak_local
    return float((i0 + best_local) / sr)


def analyze_beats(
    audio_path: str | Path,
    *,
    num_waveform_bins: int = 2000,
    progress_cb: Callable[[float, str], None] | None = None,
) -> BeatAnalysisResult:
    """Analyze Drill/Remix audio into BPM, downbeats, MEGA_DROP/MAIN_BEAT/SUB_BEAT, and waveform."""
    if progress_cb:
        progress_cb(5.0, "Đang giải mã sóng âm bằng FFmpeg...")
    y, duration_sec = decode_audio_mono(audio_path, sr=ANALYSIS_SR)

    if progress_cb:
        progress_cb(25.0, "Đang vẽ dữ liệu sóng âm (waveform)...")
    waveform_peaks = compute_waveform_peaks(y, num_bins=num_waveform_bins)

    if progress_cb:
        progress_cb(45.0, "Đang tách HPSS & lọc Sub-Bass Butterworth (30-150Hz)...")
    if len(y) >= 2048:
        _, y_perc = librosa.effects.hpss(y, margin=(1.0, 2.5))
    else:
        y_perc = y

    sos = _butter_bandpass_sos(30.0, 150.0, ANALYSIS_SR, order=4)
    if len(y_perc) > 32:
        y_sub = sosfiltfilt(sos, y_perc).astype(np.float32)
    else:
        y_sub = y_perc

    sub_rms = float(np.sqrt(np.mean(y_sub * y_sub))) if y_sub.size else 0.0
    perc_rms = float(np.sqrt(np.mean(y_perc * y_perc))) if y_perc.size else 0.0

    # If the audio has strong sub-bass (Drill/Remix), prioritize sub-bass + small percussive hint.
    # If sub-bass is absent (e.g. mid/high synthetic beep), fall back smoothly to percussive/raw signal.
    if perc_rms > 1e-6 and sub_rms > 0.08 * perc_rms:
        sub_norm = y_sub / max(1e-6, float(np.max(np.abs(y_sub))))
        perc_norm = y_perc / max(1e-6, float(np.max(np.abs(y_perc))))
        onset_src = (0.80 * sub_norm + 0.20 * perc_norm).astype(np.float32)
        ref_wave = y_sub
    else:
        onset_src = y_perc if perc_rms > 1e-6 else y
        ref_wave = onset_src

    if progress_cb:
        progress_cb(65.0, "Đang bắt đỉnh Onset & BPM nhịp Drill...")

    onset_env = librosa.onset.onset_strength(
        y=onset_src,
        sr=ANALYSIS_SR,
        hop_length=HOP_LENGTH,
        aggregate=np.median,
    )
    max_env = float(np.max(onset_env)) if onset_env.size else 0.0
    if max_env <= 1e-6:
        return BeatAnalysisResult(
            audio_path=str(Path(audio_path)),
            duration_sec=duration_sec,
            bpm=120.0,
            downbeats_sec=[],
            beats=[],
            waveform_peaks=waveform_peaks,
        )

    env_norm = onset_env / max_env
    min_dist = max(1, int(round(0.16 * ANALYSIS_SR / HOP_LENGTH)))  # >= 160ms between beats
    peaks, _ = find_peaks(env_norm, height=0.18, distance=min_dist, prominence=0.08)

    if len(peaks) == 0:
        peaks, _ = find_peaks(env_norm, height=0.10, distance=min_dist)

    # Extract BPM & beat grid
    tempo_arr, beat_frames = librosa.beat.beat_track(
        onset_envelope=onset_env,
        sr=ANALYSIS_SR,
        hop_length=HOP_LENGTH,
        trim=False,
    )
    bpm = float(np.asarray(tempo_arr).reshape(-1)[0]) if np.size(tempo_arr) > 0 else 140.0
    if bpm <= 0.0:
        bpm = 140.0
    beat_times = librosa.frames_to_time(beat_frames, sr=ANALYSIS_SR, hop_length=HOP_LENGTH)
    downbeats_sec = [round(float(t), 4) for t in beat_times[::4]]

    if progress_cb:
        progress_cb(85.0, "Đang phân loại MEGA_DROP, MAIN_BEAT & SUB_BEAT...")

    # Score each peak using both onset envelope strength and local time-domain sub-bass energy
    # Refine timing against broadband percussive waveform so sub-bass filter rise doesn't add +15ms lag
    timing_wave = y_perc if perc_rms > 1e-6 else y
    candidates: list[tuple[float, float]] = []
    half_win = int(0.03 * ANALYSIS_SR)
    for p in peaks.tolist():
        coarse_t = float(librosa.frames_to_time(p, sr=ANALYSIS_SR, hop_length=HOP_LENGTH))
        exact_t = _refine_onset_time(timing_wave, ANALYSIS_SR, coarse_t, search_back_sec=0.040, search_fwd_sec=0.015)
        exact_t = max(0.0, min(duration_sec, exact_t))
        c_idx = int(round(exact_t * ANALYSIS_SR))
        s0 = max(0, c_idx - int(0.005 * ANALYSIS_SR))
        s1 = min(len(ref_wave), c_idx + half_win)
        local_energy = float(np.sqrt(np.mean(ref_wave[s0:s1] ** 2))) if s1 > s0 else 0.0
        candidates.append((exact_t, 0.55 * float(env_norm[p]) + 0.45 * local_energy))

    # Deduplicate any double hits closer than 150ms keeping the stronger one
    candidates.sort(key=lambda item: item[0])
    deduped: list[tuple[float, float]] = []
    for t_val, raw_score in candidates:
        if deduped and abs(t_val - deduped[-1][0]) < 0.15:
            if raw_score > deduped[-1][1]:
                deduped[-1] = (t_val, raw_score)
        else:
            deduped.append((t_val, raw_score))

    max_raw = max((s for _, s in deduped), default=1.0) or 1.0
    norm_candidates = [(t, min(1.0, s / max_raw)) for t, s in deduped]

    # Classify into MEGA_DROP, MAIN_BEAT, SUB_BEAT
    # Pick top MEGA_DROP candidates spaced at least 1.2s apart
    mega_indices: set[int] = set()
    sorted_by_str = sorted(range(len(norm_candidates)), key=lambda i: norm_candidates[i][1], reverse=True)
    for idx in sorted_by_str:
        t_cur, st_cur = norm_candidates[idx]
        if st_cur < 0.68 and len(mega_indices) > 0:
            break
        if all(abs(t_cur - norm_candidates[m][0]) >= 1.2 for m in mega_indices):
            mega_indices.add(idx)

    events: list[BeatEvent] = []
    for idx, (t_sec, strength) in enumerate(norm_candidates):
        snapped = snap_to_frame_sec(t_sec, 60)
        if idx in mega_indices:
            kind: BeatKind = "MEGA_DROP"
        elif strength >= 0.38:
            kind = "MAIN_BEAT"
        else:
            kind = "SUB_BEAT"
        events.append(
            BeatEvent(
                timestamp_sec=round(snapped, 6),
                timestamp_us=sec_to_us(snapped),
                strength=round(float(strength), 4),
                kind=kind,
            )
        )

    if progress_cb:
        progress_cb(100.0, f"Phát hiện {len(events)} điểm nhịp ({len(mega_indices)} MEGA_DROP).")

    del y, y_perc, y_sub, onset_src, ref_wave, timing_wave, onset_env
    gc.collect()

    return BeatAnalysisResult(
        audio_path=str(Path(audio_path)),
        duration_sec=round(duration_sec, 6),
        bpm=round(bpm, 2),
        downbeats_sec=downbeats_sec,
        beats=events,
        waveform_peaks=waveform_peaks,
    )
