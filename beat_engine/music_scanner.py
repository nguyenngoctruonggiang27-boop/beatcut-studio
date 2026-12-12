"""Smart Music Scanner: detect leading silence, beat entry, and hype drop region."""

from __future__ import annotations

import gc
from pathlib import Path

import librosa
import numpy as np
from scipy.signal import butter, sosfiltfilt

from beat_engine.analyzer import ANALYSIS_SR, compute_waveform_peaks, decode_audio_mono
from core.models import MusicScanResult


def scan_music_smart(
    audio_path: str | Path,
    *,
    num_bins: int = 600,
    target_video_duration: float = 0.0,
) -> MusicScanResult:
    """Analyze audio RMS, 40-160Hz sub-bass energy, and onset density to locate entry & hype drop."""
    y, duration_sec = decode_audio_mono(audio_path, sr=ANALYSIS_SR)
    waveform_peaks = compute_waveform_peaks(y, num_bins=num_bins)

    if y.size < 256 or duration_sec <= 0.1:
        return MusicScanResult(
            audio_path=str(Path(audio_path)),
            duration_sec=max(0.0, duration_sec),
            silence_end_sec=0.0,
            vocal_or_beat_in_sec=0.0,
            hype_drop_start_sec=0.0,
            hype_zone_start_sec=0.0,
            hype_zone_end_sec=max(0.0, duration_sec),
            waveform_peaks=waveform_peaks,
        )

    # 50ms frame resolution (20 Hz)
    frame_len = max(256, int(round(0.05 * ANALYSIS_SR)))
    n_frames = max(1, len(y) // frame_len)
    trimmed = y[: n_frames * frame_len].reshape((n_frames, frame_len))
    rms_env = np.sqrt(np.mean(trimmed * trimmed, axis=1)).astype(np.float32)

    # 40-160Hz bass energy
    nyq = 0.5 * ANALYSIS_SR
    sos = butter(4, [40.0 / nyq, 160.0 / nyq], btype="bandpass", output="sos")
    if len(y) > 32:
        y_bass = sosfiltfilt(sos, y).astype(np.float32)
    else:
        y_bass = y
    bass_trim = y_bass[: n_frames * frame_len].reshape((n_frames, frame_len))
    bass_env = np.sqrt(np.mean(bass_trim * bass_trim, axis=1)).astype(np.float32)

    # Onset density aligned to 20 Hz frames
    onset_raw = librosa.onset.onset_strength(y=y, sr=ANALYSIS_SR, hop_length=512)
    if onset_raw.size > 0:
        onset_env = np.interp(
            np.linspace(0, 1, n_frames),
            np.linspace(0, 1, onset_raw.size),
            onset_raw,
        ).astype(np.float32)
    else:
        onset_env = np.zeros(n_frames, dtype=np.float32)

    frame_dt = frame_len / float(ANALYSIS_SR)
    peak_rms = float(np.max(rms_env))
    peak_bass = float(np.max(bass_env))
    peak_onset = float(np.max(onset_env))

    # 1. Detect end of leading silence (sustained >= 3 frames = 150ms above threshold)
    sil_thresh = max(0.012, 0.08 * peak_rms)
    silence_end_idx = 0
    consec = 0
    for idx, val in enumerate(rms_env.tolist()):
        if val >= sil_thresh:
            consec += 1
            if consec >= 3:
                silence_end_idx = max(0, idx - 2)
                break
        else:
            consec = 0
    silence_end_sec = round(silence_end_idx * frame_dt, 3)

    # 2. Detect first real beat/vocal entry (>= 22% of peak RMS or strong onset after silence)
    entry_thresh = max(0.025, 0.22 * peak_rms)
    vocal_in_idx = silence_end_idx
    for idx in range(silence_end_idx, n_frames):
        if rms_env[idx] >= entry_thresh or (peak_onset > 1e-5 and onset_env[idx] >= 0.35 * peak_onset):
            vocal_in_idx = idx
            break
    vocal_or_beat_in_sec = round(vocal_in_idx * frame_dt, 3)

    # 3. Sliding-window Hype Drop Finder (4.0s window across RMS + Bass + Onset)
    rms_norm = rms_env / max(1e-6, peak_rms)
    bass_norm = bass_env / max(1e-6, peak_bass) if peak_bass > 1e-5 else rms_norm
    onset_norm = onset_env / max(1e-6, peak_onset) if peak_onset > 1e-5 else np.zeros_like(rms_norm)
    hype_score = 0.40 * rms_norm + 0.40 * bass_norm + 0.20 * onset_norm

    win_frames = max(4, min(n_frames, int(round(4.0 / frame_dt))))
    if target_video_duration > 0.0:
        max_valid_sec = max(
            silence_end_sec,
            min(duration_sec * 0.45, duration_sec - float(target_video_duration)),
        )
    else:
        max_valid_sec = max(silence_end_sec, duration_sec - 4.0)

    max_search_idx = min(n_frames, max(silence_end_idx + win_frames + 1, int(round(max_valid_sec / frame_dt)) + win_frames))
    search_slice = hype_score[silence_end_idx:max_search_idx]

    if len(search_slice) > win_frames:
        csum = np.concatenate(([0.0], np.cumsum(search_slice, dtype=np.float64)))
        win_means = (csum[win_frames:] - csum[:-win_frames]) / float(win_frames)
        best_win_start = silence_end_idx + int(np.argmax(win_means))
    else:
        best_win_start = silence_end_idx

    # Refine leading edge inside [max(silence_end_idx, best_win_start - 1.5s), min(max_valid_idx, best_win_start + 1.5s)]
    back_frames = int(round(1.5 / frame_dt))
    fwd_frames = int(round(1.5 / frame_dt))
    max_valid_idx = max(silence_end_idx, int(round(max_valid_sec / frame_dt)))
    s0 = max(silence_end_idx, best_win_start - back_frames)
    s1 = min(n_frames, max_valid_idx + 1, best_win_start + fwd_frames)

    if s1 - s0 >= 3:
        local = hype_score[s0:s1]
        local_peak = float(np.max(local))
        jump_idx = np.where(local >= 0.55 * local_peak)[0]
        drop_idx = s0 + int(jump_idx[0]) if jump_idx.size > 0 else min(best_win_start, max_valid_idx)
    else:
        drop_idx = min(best_win_start, max_valid_idx)

    raw_drop_sec = min(max_valid_sec, drop_idx * frame_dt)
    hype_drop_start_sec = round(max(silence_end_sec, raw_drop_sec - 0.5), 3)
    hype_zone_start_sec = round(max(0.0, raw_drop_sec), 3)
    hype_zone_end_sec = round(min(duration_sec, hype_zone_start_sec + max(4.0, duration_sec * 0.25)), 3)

    del y, y_bass, rms_env, bass_env, onset_env
    gc.collect()

    return MusicScanResult(
        audio_path=str(Path(audio_path)),
        duration_sec=round(duration_sec, 4),
        silence_end_sec=silence_end_sec,
        vocal_or_beat_in_sec=vocal_or_beat_in_sec,
        hype_drop_start_sec=hype_drop_start_sec,
        hype_zone_start_sec=hype_zone_start_sec,
        hype_zone_end_sec=hype_zone_end_sec,
        waveform_peaks=waveform_peaks,
    )
