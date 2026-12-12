"""Impact-to-Drop Aligner: frame-exact matching of gameplay highlights to musical beats."""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from assembler.styles import STYLE_PRESETS, StyleConfig, build_segment_effects, build_speed_curve
from core.models import (
    BeatAnalysisResult,
    BeatEvent,
    HighlightEvent,
    MediaInfo,
    StylePresetId,
    TimelineSegment,
    TimelineSpec,
    sec_to_us,
    snap_to_frame_sec,
)


@dataclass(frozen=True)
class SubPartPlan:
    """Exact 60fps sub-interval for piecewise velocity rendering with 0-frame drift."""

    source_start_sec: float
    source_duration_sec: float
    speed: float
    target_frames: int
    is_impact_part: bool = False


def compute_subparts_for_segment(
    seg: TimelineSegment,
    style: StyleConfig,
) -> list[SubPartPlan]:
    """Split a TimelineSegment into exact 60fps sub-parts whose target frames sum cleanly."""
    target_pre_frames = max(0, int(round((seg.target_impact_sec - seg.target_start_sec) * 60)))
    target_total_frames = max(1, int(round(seg.target_duration_sec * 60)))
    target_post_frames = max(1, target_total_frames - target_pre_frames)

    if not style.use_velocity:
        # Single constant-speed segment anchored precisely at source_impact
        # Wait: ensure source_start matches target_pre_frames exactly
        s_pre = target_pre_frames / 60.0
        s_post = target_post_frames / 60.0
        return [
            SubPartPlan(
                source_start_sec=max(0.0, seg.source_impact_sec - s_pre),
                source_duration_sec=s_pre + s_post,
                speed=1.0,
                target_frames=target_pre_frames + target_post_frames,
                is_impact_part=True,
            )
        ]

    # Pre-roll: lead (1.0x) + slow (0.5x right before impact)
    slow_frames = min(target_pre_frames, style.slow_target_frames)
    lead_frames = max(0, target_pre_frames - slow_frames)
    s_slow = (slow_frames / 60.0) * style.slow_speed
    s_lead = lead_frames / 60.0

    # Post-roll: burst (1.35x starting AT source_impact) + settle (1.0x)
    burst_frames = min(target_post_frames, style.burst_target_frames)
    settle_frames = max(0, target_post_frames - burst_frames)
    s_burst = (burst_frames / 60.0) * style.burst_speed
    s_settle = settle_frames / 60.0

    # Ensure source_start >= 0 even if clip is near start of source video
    if seg.source_impact_sec < (s_lead + s_slow):
        avail = max(0.0, seg.source_impact_sec)
        if target_pre_frames > 0 and avail > 0.01:
            # Uniformly slow pre-roll so source_impact still hits target_impact exact frame
            eff_speed = max(0.2, avail / (target_pre_frames / 60.0))
            parts: list[SubPartPlan] = [
                SubPartPlan(
                    source_start_sec=0.0,
                    source_duration_sec=avail,
                    speed=eff_speed,
                    target_frames=target_pre_frames,
                    is_impact_part=False,
                )
            ]
        else:
            parts = []
    else:
        parts = []
        if lead_frames > 0:
            parts.append(
                SubPartPlan(
                    source_start_sec=seg.source_impact_sec - s_slow - s_lead,
                    source_duration_sec=s_lead,
                    speed=1.0,
                    target_frames=lead_frames,
                    is_impact_part=False,
                )
            )
        if slow_frames > 0:
            parts.append(
                SubPartPlan(
                    source_start_sec=seg.source_impact_sec - s_slow,
                    source_duration_sec=s_slow,
                    speed=style.slow_speed,
                    target_frames=slow_frames,
                    is_impact_part=False,
                )
            )

    if burst_frames > 0:
        parts.append(
            SubPartPlan(
                source_start_sec=seg.source_impact_sec,
                source_duration_sec=s_burst,
                speed=style.burst_speed,
                target_frames=burst_frames,
                is_impact_part=True,
            )
        )
    if settle_frames > 0:
        parts.append(
            SubPartPlan(
                source_start_sec=seg.source_impact_sec + s_burst,
                source_duration_sec=s_settle,
                speed=1.0,
                target_frames=settle_frames,
                is_impact_part=(burst_frames == 0),
            )
        )
    return parts


def _required_source_pre_post(style: StyleConfig, target_pre_sec: float, target_post_sec: float) -> tuple[float, float]:
    if not style.use_velocity:
        return target_pre_sec, target_post_sec
    slow_t = min(target_pre_sec, style.slow_target_frames / 60.0)
    lead_t = max(0.0, target_pre_sec - slow_t)
    burst_t = min(target_post_sec, style.burst_target_frames / 60.0)
    settle_t = max(0.0, target_post_sec - burst_t)
    return lead_t + slow_t * style.slow_speed, burst_t * style.burst_speed + settle_t


def build_timeline(
    *,
    video_info: MediaInfo,
    audio_info: MediaInfo,
    beat_analysis: BeatAnalysisResult,
    highlights: list[HighlightEvent],
    style_preset: StylePresetId = "drill_velocity_pro",
    project_name: str = "BeatCut_Highlight",
    include_sub_beats: bool = False,
    min_clip_spacing_sec: float = 0.85,
) -> TimelineSpec:
    """Align enabled highlights onto musical beats with frame-exact 60fps precision."""
    style = STYLE_PRESETS[style_preset]
    active_hl = sorted(
        [h for h in highlights if h.enabled],
        key=lambda h: h.t_impact_sec,
    )
    if not active_hl:
        return TimelineSpec(
            project_name=project_name,
            fps=60,
            style_preset=style_preset,
            audio_offset_sec=0.0,
            total_duration_sec=0.0,
            total_duration_us=0,
            video=video_info,
            audio=audio_info,
            segments=[],
            beats=beat_analysis.beats,
            highlights=highlights,
        )

    allowed_kinds = {"MEGA_DROP", "MAIN_BEAT"}
    if include_sub_beats:
        allowed_kinds.add("SUB_BEAT")

    raw_beats = [b for b in beat_analysis.beats if b.kind in allowed_kinds]
    if not raw_beats:
        raw_beats = list(beat_analysis.beats)
    if not raw_beats:
        # Synthetic fallback beat grid if music track was completely silent
        step = 1.5
        t = 1.0
        while t < max(2.0, audio_info.duration_sec - 0.5):
            raw_beats.append(
                BeatEvent(
                    timestamp_sec=snap_to_frame_sec(t, 60),
                    timestamp_us=sec_to_us(snap_to_frame_sec(t, 60)),
                    strength=0.9,
                    kind="MEGA_DROP",
                )
            )
            t += step

    # Filter beats by minimum spacing, prioritizing MEGA_DROP over MAIN_BEAT
    raw_beats_sorted = sorted(raw_beats, key=lambda b: b.timestamp_sec)
    selected_beats: list[BeatEvent] = []
    for b in raw_beats_sorted:
        if not selected_beats:
            selected_beats.append(b)
            continue
        gap = b.timestamp_sec - selected_beats[-1].timestamp_sec
        if gap >= min_clip_spacing_sec:
            selected_beats.append(b)
        elif b.kind == "MEGA_DROP" and selected_beats[-1].kind != "MEGA_DROP":
            selected_beats[-1] = b

    # Match as many highlights as beats (prioritizing highest-score highlights if fewer beats)
    n_pairs = min(len(active_hl), len(selected_beats))
    if len(active_hl) > n_pairs:
        top_hl = sorted(active_hl, key=lambda h: h.score, reverse=True)[:n_pairs]
        top_hl.sort(key=lambda h: h.t_impact_sec)
    else:
        top_hl = active_hl[:n_pairs]

    # Prioritize MEGA_DROP beats if we have more beats than highlights
    if len(selected_beats) > n_pairs:
        mega_beats = [b for b in selected_beats if b.kind == "MEGA_DROP"]
        if len(mega_beats) >= n_pairs:
            chosen_beats = mega_beats[:n_pairs]
        else:
            chosen_set = {id(b) for b in mega_beats}
            extra = [b for b in selected_beats if id(b) not in chosen_set][: n_pairs - len(mega_beats)]
            chosen_beats = sorted(mega_beats + extra, key=lambda b: b.timestamp_sec)
    else:
        chosen_beats = selected_beats[:n_pairs]

    # Decide audio_offset_sec if the first beat occurs way later than video's first highlight pre-roll
    first_beat_t = snap_to_frame_sec(chosen_beats[0].timestamp_sec, 60)
    first_hl_t = snap_to_frame_sec(top_hl[0].t_impact_sec, 60)
    max_first_pre = min(2.5, max(0.4, first_hl_t))
    if first_beat_t > max_first_pre + 0.5:
        audio_offset_sec = snap_to_frame_sec(first_beat_t - max_first_pre, 60)
    else:
        audio_offset_sec = 0.0

    # Target impact timestamps relative to timeline t=0
    target_impacts = [
        max(snap_to_frame_sec(0.25, 60), snap_to_frame_sec(b.timestamp_sec - audio_offset_sec, 60))
        for b in chosen_beats
    ]

    # Ensure strictly increasing target_impacts (at least 0.5s apart)
    clean_pairs: list[tuple[HighlightEvent, BeatEvent, float]] = []
    for hl, beat, t_imp in zip(top_hl, chosen_beats, target_impacts):
        if clean_pairs and (t_imp - clean_pairs[-1][2]) < 0.5:
            continue
        clean_pairs.append((hl, beat, t_imp))

    if not clean_pairs:
        return TimelineSpec(
            project_name=project_name,
            fps=60,
            style_preset=style_preset,
            audio_offset_sec=0.0,
            total_duration_sec=0.0,
            total_duration_us=0,
            video=video_info,
            audio=audio_info,
            segments=[],
            beats=beat_analysis.beats,
            highlights=highlights,
        )

    # Compute seamless cut boundaries between consecutive target impacts
    cut_points: list[float] = [0.0]
    for i in range(len(clean_pairs) - 1):
        t_cur = clean_pairs[i][2]
        t_nxt = clean_pairs[i + 1][2]
        gap = t_nxt - t_cur
        # Post-roll around 40% of gap (capped at 1.0s), leaving 60% as lead-in to next drop
        post = min(1.0, gap * 0.42)
        cut = snap_to_frame_sec(t_cur + post, 60)
        cut = max(snap_to_frame_sec(t_cur + 0.15, 60), min(snap_to_frame_sec(t_nxt - 0.15, 60), cut))
        cut_points.append(cut)

    last_imp = clean_pairs[-1][2]
    max_audio_rem = max(0.4, (audio_info.duration_sec - audio_offset_sec) - last_imp)
    max_video_rem = max(0.4, video_info.duration_sec - clean_pairs[-1][0].t_impact_sec)
    tail = snap_to_frame_sec(min(1.5, max_audio_rem, max_video_rem), 60)
    cut_points.append(snap_to_frame_sec(last_imp + max(0.35, tail), 60))

    segments: list[TimelineSegment] = []
    prev_source_end = 0.0
    for idx, (hl, beat, t_imp) in enumerate(clean_pairs):
        t_start = cut_points[idx]
        t_end = cut_points[idx + 1]
        if t_end <= t_start:
            continue
        t_dur = snap_to_frame_sec(t_end - t_start, 60)
        t_pre = max(0.0, snap_to_frame_sec(t_imp - t_start, 60))
        t_post = max(1.0 / 60.0, snap_to_frame_sec(t_end - t_imp, 60))

        s_imp = snap_to_frame_sec(hl.t_impact_sec, 60)
        s_pre_req, s_post_req = _required_source_pre_post(style, t_pre, t_post)

        # Prevent source overlap with previous clip by trimming t_start forward only if needed?
        # Keep timeline t_start exact; adjust source_start >= prev_source_end if possible
        s_start = max(0.0, s_imp - s_pre_req)
        if s_start < prev_source_end and s_imp > prev_source_end + 0.15:
            s_start = prev_source_end

        s_end = min(video_info.duration_sec, s_imp + s_post_req)
        s_dur = max(0.1, s_end - s_start)
        prev_source_end = s_end

        seg = TimelineSegment(
            segment_id=f"seg_{idx + 1:02d}_{uuid.uuid4().hex[:6]}",
            highlight_id=hl.id,
            beat_kind=beat.kind,
            source_start_sec=round(s_start, 6),
            source_duration_sec=round(s_dur, 6),
            source_impact_sec=round(s_imp, 6),
            target_start_sec=round(t_start, 6),
            target_duration_sec=round(t_dur, 6),
            target_impact_sec=round(t_imp, 6),
            source_start_us=sec_to_us(s_start),
            source_duration_us=sec_to_us(s_dur),
            source_impact_us=sec_to_us(s_imp),
            target_start_us=sec_to_us(t_start),
            target_duration_us=sec_to_us(t_dur),
            target_impact_us=sec_to_us(t_imp),
            speed_curve=build_speed_curve(style, t_pre, t_dur),
            effects=build_segment_effects(style, beat.kind == "MEGA_DROP"),
        )
        segments.append(seg)

    total_dur = segments[-1].target_start_sec + segments[-1].target_duration_sec if segments else 0.0
    total_dur = snap_to_frame_sec(total_dur, 60)
    return TimelineSpec(
        project_name=project_name,
        fps=60,
        style_preset=style_preset,
        audio_offset_sec=round(audio_offset_sec, 6),
        total_duration_sec=round(total_dur, 6),
        total_duration_us=sec_to_us(total_dur),
        video=video_info,
        audio=audio_info,
        segments=segments,
        beats=beat_analysis.beats,
        highlights=highlights,
    )
