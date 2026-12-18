"""Foote Checkerboard Kernel Self-Similarity Drop Detector (Beat-Synchronous)."""

from __future__ import annotations

from typing import Any

import librosa
import numpy as np
from scipy.signal import butter, sosfiltfilt


def build_foote_checkerboard_kernel(half_width: int) -> np.ndarray:
    """Build a Gaussian-tapered (2*L, 2*L) Foote checkerboard novelty kernel."""
    L = max(1, int(half_width))
    size = 2 * L
    coords = np.arange(size, dtype=np.float64) - (L - 0.5)
    yy, xx = np.meshgrid(coords, coords, indexing="ij")

    # +1 on top-left and bottom-right quadrants; -1 on off-diagonal quadrants
    signs = np.where((yy * xx) >= 0.0, 1.0, -1.0)
    sigma = max(1.0, L * 0.5)
    gauss = np.exp(-(xx * xx + yy * yy) / (2.0 * sigma * sigma))
    kernel = signs * gauss

    # Enforce exact zero-mean and unit L1 norm so novelty stays scale-consistent across L
    kernel -= np.mean(kernel)
    l1 = float(np.sum(np.abs(kernel)))
    if l1 > 1e-12:
        kernel /= l1
    return kernel.astype(np.float64)


def _compute_low_band_signal(audio_mono: np.ndarray, sr: int) -> np.ndarray:
    """Bandpass filter audio_mono to 38-125 Hz kick/sub-bass range."""
    if audio_mono.size <= 32 or sr <= 300:
        return audio_mono.astype(np.float32, copy=False)
    nyq = 0.5 * float(sr)
    lo = max(0.001, 38.0 / nyq)
    hi = min(0.995, 125.0 / nyq)
    if lo >= hi:
        return audio_mono.astype(np.float32, copy=False)
    sos = butter(4, [lo, hi], btype="bandpass", output="sos")
    return sosfiltfilt(sos, audio_mono).astype(np.float32)


def compute_beat_sync_features(
    audio_mono: np.ndarray,
    sr: int,
    beats: list[float],
    drums_kick_envelope: np.ndarray,
    *,
    env_hop_sec: float = 0.01,
) -> np.ndarray:
    """Compute a beat-synchronous 15-dim feature matrix per beat.

    Dimensions (15 total):
      - [0] beat-aligned drums_kick_envelope mean inside [beat - 0.06, beat + 0.06]
      - [1] beat-aligned drums_kick_envelope max inside [beat - 0.06, beat + 0.06]
      - [2] 38-125 Hz low-band RMS energy from audio_mono across the beat interval
      - [3..14] 12 spectral-shape MFCCs (C1..C12 from n_mfcc=13, n_fft=1024, hop_length=441)
    """
    n_beats = len(beats)
    if n_beats == 0:
        return np.zeros((0, 15), dtype=np.float32)

    y = np.asarray(audio_mono, dtype=np.float32).reshape(-1)
    env = np.asarray(drums_kick_envelope, dtype=np.float32).reshape(-1)
    hop_sec = max(1e-4, float(env_hop_sec))
    dur_sec = float(len(y) / sr) if (sr > 0 and y.size > 0) else (float(beats[-1]) + 0.5)

    # Low-band 38-125 Hz signal
    y_low = _compute_low_band_signal(y, sr) if y.size > 0 else y

    # 13 MFCCs aggregated per beat (drop C0 energy term -> 12 spectral timbre dims + 3 energy dims = 15)
    hop_len = 441
    if y.size >= 256 and sr > 0:
        n_fft = min(1024, max(256, 1 << int(np.floor(np.log2(max(256, y.size))))))
        mfcc_all = librosa.feature.mfcc(
            y=y,
            sr=sr,
            n_mfcc=13,
            n_fft=n_fft,
            hop_length=hop_len,
        )
        mfcc_timbre = mfcc_all[1:13, :]  # (12, T)
        mfcc_times = librosa.frames_to_time(np.arange(mfcc_timbre.shape[1]), sr=sr, hop_length=hop_len)
    else:
        mfcc_timbre = np.zeros((12, 1), dtype=np.float32)
        mfcc_times = np.array([0.0], dtype=np.float32)

    ibis = np.diff(np.asarray(beats, dtype=np.float64))
    median_ibi = float(np.median(ibis)) if ibis.size > 0 else 0.5
    median_ibi = max(0.2, min(1.5, median_ibi))

    feats = np.zeros((n_beats, 15), dtype=np.float32)
    win_half_idx = max(1, int(round(0.06 / hop_sec)))

    for i, b in enumerate(beats):
        t_start = max(0.0, float(b))
        t_end = float(beats[i + 1]) if i + 1 < n_beats else min(dur_sec, t_start + median_ibi)
        if t_end <= t_start:
            t_end = t_start + median_ibi

        # 1. Beat-aligned drums_kick_envelope mean & max inside [b - 0.06, b + 0.06]
        if env.size > 0:
            center_idx = int(round(t_start / hop_sec))
            e0 = max(0, center_idx - win_half_idx)
            e1 = min(env.size, center_idx + win_half_idx + 1)
            if e1 > e0:
                seg_env = env[e0:e1]
                feats[i, 0] = float(np.mean(seg_env))
                feats[i, 1] = float(np.max(seg_env))

        # 2. 38-125 Hz low-band RMS over beat span
        if y_low.size > 0 and sr > 0:
            s0 = max(0, min(y_low.size - 1, int(round(t_start * sr))))
            s1 = max(s0 + 1, min(y_low.size, int(round(t_end * sr))))
            seg_low = y_low[s0:s1]
            feats[i, 2] = float(np.sqrt(np.mean(seg_low * seg_low)))

        # 3. 12 spectral-shape MFCCs aggregated per beat
        if mfcc_times.size > 0:
            m0 = int(np.searchsorted(mfcc_times, t_start, side="left"))
            m1 = int(np.searchsorted(mfcc_times, t_end, side="right"))
            if m1 <= m0:
                nearest = int(np.clip(np.argmin(np.abs(mfcc_times - t_start)), 0, mfcc_timbre.shape[1] - 1))
                feats[i, 3:15] = mfcc_timbre[:, nearest]
            else:
                feats[i, 3:15] = np.mean(mfcc_timbre[:, m0:m1], axis=1)

    return feats


def _env_window_stats(
    env: np.ndarray,
    t0: float,
    t1: float,
    hop_sec: float,
) -> tuple[float, float]:
    """Return (mean, max) of envelope in [t0, t1]."""
    if env.size == 0 or t1 <= t0:
        return 0.0, 0.0
    i0 = max(0, int(round(t0 / hop_sec)))
    i1 = min(env.size, int(round(t1 / hop_sec)))
    if i1 <= i0:
        idx = int(np.clip(i0, 0, env.size - 1))
        val = float(env[idx])
        return val, val
    sl = env[i0:i1]
    return float(np.mean(sl)), float(np.max(sl))


def _snap_music_start_offset(
    global_drop: float,
    track_duration: float,
    clip_duration: float,
    beats: list[float],
    downbeats: list[float],
) -> float:
    """Compute bar-aligned musicStartOffset (0.0 for tracks < 30s, else 4.5-6.5s before drop)."""
    if track_duration < 30.0 or track_duration <= clip_duration + 1.5:
        return 0.0

    min_lead = 4.5
    max_lead = 6.5
    target_lead = 5.5
    win_start = max(0.0, global_drop - max_lead)
    win_end = max(win_start, global_drop - min_lead)
    ideal = max(win_start, min(win_end, global_drop - target_lead))

    # Prefer snapping to a downbeat inside [gDrop - 6.5, gDrop - 4.5]
    best_t: float | None = None
    best_dist = float("inf")
    for db in downbeats:
        if win_start <= db <= win_end:
            d = abs(db - ideal)
            if d < best_dist:
                best_dist = d
                best_t = float(db)

    if best_t is None:
        for bt in beats:
            if win_start <= bt <= win_end:
                d = abs(bt - ideal)
                if d < best_dist:
                    best_dist = d
                    best_t = float(bt)

    raw_offset = best_t if best_t is not None else ideal
    max_valid = max(0.0, track_duration - clip_duration)
    return round(max(0.0, min(max_valid, raw_offset)), 3)


def detect_foote_drops(
    audio_mono: np.ndarray,
    sr: int,
    beats: list[float],
    downbeats: list[float],
    drums_kick_envelope: np.ndarray,
    *,
    env_hop_sec: float = 0.01,
    clip_duration_sec: float = 20.0,
    max_candidates: int = 3,
) -> dict[str, Any]:
    """Detect optimal music drop timestamps using Foote checkerboard SSM novelty + kick/bass contrast."""
    y = np.asarray(audio_mono, dtype=np.float32).reshape(-1)
    env = np.asarray(drums_kick_envelope, dtype=np.float32).reshape(-1)
    hop_sec = max(1e-4, float(env_hop_sec))
    track_dur = float(len(y) / sr) if (sr > 0 and y.size > 0) else (float(beats[-1]) if beats else 0.0)

    if len(beats) < 4:
        fallback_drop = round(min(max(1.0, track_dur * 0.25), max(1.0, track_dur - 1.0)), 3)
        offset = _snap_music_start_offset(fallback_drop, track_dur, clip_duration_sec, beats, downbeats)
        rel_drop = round(max(0.0, fallback_drop - offset), 3)
        return {
            "bestDropTime": fallback_drop,
            "musicStartOffset": offset,
            "dropCandidates": [
                {
                    "globalDropTime": fallback_drop,
                    "musicStartOffset": offset,
                    "dropTime": rel_drop,
                    "leadInSec": rel_drop,
                    "score": 0.0,
                    "label": f"Drop #1 ({fallback_drop:.2f}s)",
                }
            ],
            "noveltyCurve": [],
        }

    # 1. Beat-synchronous 15-dim features -> standardize -> L2-normalize -> Cosine SSM
    feats = compute_beat_sync_features(y, sr, beats, env, env_hop_sec=hop_sec)
    mean = np.mean(feats, axis=0, keepdims=True)
    std = np.std(feats, axis=0, keepdims=True) + 1e-6
    feats_std = (feats - mean) / std
    norms = np.linalg.norm(feats_std, axis=1, keepdims=True) + 1e-8
    feats_l2 = feats_std / norms
    ssm = np.clip(feats_l2 @ feats_l2.T, -1.0, 1.0)

    # 2. Foote checkerboard kernel convolution along main diagonal
    n_beats = len(beats)
    half_width = 4 if (track_dur < 25.0 or n_beats < 32) else 8
    half_width = max(2, min(half_width, (n_beats - 1) // 2))
    kernel = build_foote_checkerboard_kernel(half_width)

    novelty = np.zeros(n_beats, dtype=np.float64)
    for i in range(half_width, n_beats - half_width):
        patch = ssm[i - half_width : i + half_width, i - half_width : i + half_width]
        novelty[i] = float(np.sum(patch * kernel))

    novelty_pos = np.maximum(0.0, novelty)
    max_nov = float(np.max(novelty_pos))
    novelty_norm = (novelty_pos / max_nov) if max_nov > 1e-9 else novelty_pos

    # Precompute global scales for contrast normalization
    kick_p95 = float(np.percentile(env, 95)) if env.size > 0 else 0.0
    kick_p95 = max(1e-6, kick_p95)
    low_rms_beats = feats[:, 2]
    low_p95 = max(1e-6, float(np.percentile(low_rms_beats, 95))) if low_rms_beats.size > 0 else 1.0

    # 3. Score each candidate beat
    downbeat_arr = np.asarray(downbeats, dtype=np.float64)
    beats_arr = np.asarray(beats, dtype=np.float64)
    scores = np.full(n_beats, -1.0, dtype=np.float64)

    for i in range(1, n_beats - 1):
        b = float(beats[i])
        if b < 0.8 or (track_dur > 6.0 and b > track_dur - 1.5):
            continue

        # Pre-drop [b - 2.5s, b] vs Post-drop [b, b + 4.0s]
        pre_mean, _ = _env_window_stats(env, max(0.0, b - 2.5), max(0.0, b - 0.04), hop_sec)
        post_end = min(track_dur, b + 4.0)
        post_mean, _ = _env_window_stats(env, b, post_end, hop_sec)

        # Sustained post-drop energy check over 1s sub-windows across >= 4.0s
        sustained_vals: list[float] = []
        t_cur = b
        while t_cur + 0.5 <= post_end:
            w_mean, _ = _env_window_stats(env, t_cur, min(post_end, t_cur + 1.0), hop_sec)
            sustained_vals.append(w_mean)
            t_cur += 1.0
        post_sustained = float(np.percentile(sustained_vals, 25)) if sustained_vals else post_mean
        sustained_ratio = min(1.0, max(0.0, post_sustained / max(1e-6, 0.35 * kick_p95)))

        # Sharp onset jump right around b: [b - 0.06, b + 0.12] vs [b - 0.55, b - 0.06]
        _, imm_post_max = _env_window_stats(env, max(0.0, b - 0.06), min(track_dur, b + 0.12), hop_sec)
        _, imm_pre_max = _env_window_stats(env, max(0.0, b - 0.55), max(0.0, b - 0.06), hop_sec)
        sharp_jump = max(0.0, imm_post_max - imm_pre_max) / kick_p95
        sharp_jump = min(1.5, sharp_jump)

        # Pre vs post kick contrast
        kick_diff = max(0.0, post_mean - pre_mean) / max(1e-6, 0.25 * kick_p95)
        kick_ratio = min(1.0, np.log1p(max(0.0, post_mean - pre_mean) / max(1e-6, pre_mean + 0.02 * kick_p95)) / 2.0)
        kick_contrast = 0.55 * min(1.0, kick_diff) + 0.45 * kick_ratio

        # Low-band 38-125 Hz contrast across pre vs post beats
        pre_mask = (beats_arr >= max(0.0, b - 2.5)) & (beats_arr < b - 0.04)
        post_mask = (beats_arr >= b) & (beats_arr <= post_end)
        pre_low = float(np.mean(low_rms_beats[pre_mask])) if np.any(pre_mask) else 0.0
        post_low = float(np.mean(low_rms_beats[post_mask])) if np.any(post_mask) else 0.0
        low_contrast = min(1.0, max(0.0, post_low - pre_low) / (0.35 * low_p95))

        # Downbeat alignment bonus (<= 0.08s)
        is_downbeat = bool(downbeat_arr.size > 0 and np.min(np.abs(downbeat_arr - b)) <= 0.08)
        db_bonus = 1.0 if is_downbeat else 0.0

        # Penalize candidates too close to track end (< 4.0s remaining on normal tracks)
        dur_penalty = 0.35 if (track_dur >= 8.0 and (track_dur - b) < 3.8) else 1.0

        raw_score = (
            0.30 * float(novelty_norm[i])
            + 0.25 * kick_contrast
            + 0.22 * sharp_jump
            + 0.10 * sustained_ratio
            + 0.03 * low_contrast
            + 0.15 * db_bonus
        ) * dur_penalty
        scores[i] = raw_score

    # 4. Select up to max_candidates non-overlapping drops (>= 3.5s apart)
    ranked = np.argsort(scores)[::-1]
    chosen_indices: list[int] = []
    for idx in ranked.tolist():
        if scores[idx] <= 0.0:
            continue
        cand_t = float(beats[idx])
        if all(abs(cand_t - float(beats[c])) >= 3.5 for c in chosen_indices):
            chosen_indices.append(idx)
            if len(chosen_indices) >= max(1, int(max_candidates)):
                break

    if not chosen_indices:
        best_idx = int(np.argmax(novelty_norm)) if n_beats > 0 else 0
        chosen_indices = [best_idx]

    candidates: list[dict[str, Any]] = []
    for rank_i, idx in enumerate(chosen_indices):
        raw_b = float(beats[idx])
        # Micro-refine within +-0.06s onto sharpest rising peak in drums_kick_envelope if present
        g_drop = raw_b
        if env.size > 0:
            w0 = max(0, int(round((raw_b - 0.06) / hop_sec)))
            w1 = min(env.size, int(round((raw_b + 0.06) / hop_sec)) + 1)
            if w1 > w0:
                local_env = env[w0:w1]
                local_pk = int(np.argmax(local_env))
                if float(local_env[local_pk]) >= 0.25 * kick_p95:
                    g_drop = float((w0 + local_pk) * hop_sec)

        g_drop = round(max(0.0, min(track_dur, g_drop)), 3)
        offset = _snap_music_start_offset(g_drop, track_dur, clip_duration_sec, beats, downbeats)
        rel_drop = round(max(0.0, g_drop - offset), 3)
        candidates.append(
            {
                "globalDropTime": g_drop,
                "musicStartOffset": offset,
                "dropTime": rel_drop,
                "leadInSec": rel_drop,
                "score": round(float(max(0.0, scores[idx])), 4),
                "label": f"Drop #{rank_i + 1} ({g_drop:.2f}s)",
            }
        )

    best_cand = candidates[0]
    return {
        "bestDropTime": best_cand["globalDropTime"],
        "musicStartOffset": best_cand["musicStartOffset"],
        "dropCandidates": candidates,
        "noveltyCurve": [round(float(v), 4) for v in novelty_norm.tolist()],
    }
