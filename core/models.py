"""Pydantic v2 models matching `schemas/timeline_spec.json`."""

from __future__ import annotations

import math
from typing import Literal

from pydantic import BaseModel, Field

StylePresetId = Literal[
    "instant_clean_cut",
    "clean_beat_sync",
    "drill_velocity_pro",
    "hard_bass_shake",
    "tiktok_9_16_autofocus",
]
AspectMode = Literal["original", "16_9_blur", "16_9_crop", "9_16_tiktok", "9_16_blur_bg"]
ImpactMode = Literal["none", "zoom_punch", "soft_flash"]
MusicStartMode = Literal["hype_drop", "skip_silence", "manual"]
ColorFilterId = Literal[
    "none",
    "ig_plum_rose_matte",
    "film_vintage_sharp",
    "film_cool",
    "ig_dark_pink",
    "ig_moody_rose",
    "dark_moody",
]
BeatKind = Literal["MEGA_DROP", "MAIN_BEAT", "SUB_BEAT"]
HighlightSourceKind = Literal["roi", "audio", "fusion", "action_spike", "manual"]


def sec_to_us(sec: float) -> int:
    return max(0, int(round(float(sec) * 1_000_000)))


def snap_to_frame_sec(sec: float, fps: int = 60) -> float:
    return round(float(sec) * fps) / fps


def floor_to_frame_sec(sec: float, fps: int = 60) -> float:
    return math.floor(max(0.0, float(sec)) * fps) / fps


class MediaInfo(BaseModel):
    path: str
    duration_sec: float = Field(ge=0.0)
    width: int = Field(ge=0)
    height: int = Field(ge=0)
    fps: float = Field(ge=0.0)
    is_vfr: bool = False
    has_audio: bool = False
    sample_rate: int = Field(default=0, ge=0)


class BeatEvent(BaseModel):
    timestamp_sec: float = Field(ge=0.0)
    timestamp_us: int = Field(ge=0)
    strength: float = Field(ge=0.0, le=1.0)
    kind: BeatKind


class BeatAnalysisResult(BaseModel):
    audio_path: str
    duration_sec: float = Field(ge=0.0)
    bpm: float = Field(ge=0.0)
    downbeats_sec: list[float] = Field(default_factory=list)
    beats: list[BeatEvent] = Field(default_factory=list)
    waveform_peaks: list[float] = Field(default_factory=list)


class HighlightEvent(BaseModel):
    id: str
    t_impact_sec: float = Field(ge=0.0)
    t_impact_us: int = Field(ge=0)
    score: float = Field(ge=0.0, le=1.0)
    source_kind: HighlightSourceKind
    enabled: bool = True


class NormalizedROI(BaseModel):
    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    w: float = Field(gt=0.0, le=1.0)
    h: float = Field(gt=0.0, le=1.0)


class HSVRange(BaseModel):
    lower: list[int] = Field(min_length=3, max_length=3)
    upper: list[int] = Field(min_length=3, max_length=3)


class ROIPreset(BaseModel):
    name: str
    display_name: str
    game: str
    roi_norm: NormalizedROI
    template_path: str = ""
    match_threshold: float = Field(default=0.55, ge=0.1, le=1.0)
    hsv_ranges: list[HSVRange] = Field(default_factory=list)


class FusionWeights(BaseModel):
    visual: float = Field(default=0.45, ge=0.0, le=1.0)
    audio: float = Field(default=0.35, ge=0.0, le=1.0)
    motion: float = Field(default=0.20, ge=0.0, le=1.0)


class VelocityPoint(BaseModel):
    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.1, le=10.0)


class SegmentEffects(BaseModel):
    flash: bool = False
    zoom_punch: bool = False
    zoom_peak: float = Field(default=1.12, ge=1.0, le=2.0)
    shake: bool = False
    shake_px: float = Field(default=10.0, ge=0.0, le=64.0)
    crop_9_16: bool = False
    crosshair_x: float = Field(default=0.5, ge=0.0, le=1.0)
    crosshair_y: float = Field(default=0.5, ge=0.0, le=1.0)


class TimelineSegment(BaseModel):
    segment_id: str
    highlight_id: str
    beat_kind: BeatKind
    source_start_sec: float = Field(ge=0.0)
    source_duration_sec: float = Field(gt=0.0)
    source_impact_sec: float = Field(ge=0.0)
    target_start_sec: float = Field(ge=0.0)
    target_duration_sec: float = Field(gt=0.0)
    target_impact_sec: float = Field(ge=0.0)
    source_start_us: int = Field(ge=0)
    source_duration_us: int = Field(gt=0)
    source_impact_us: int = Field(ge=0)
    target_start_us: int = Field(ge=0)
    target_duration_us: int = Field(gt=0)
    target_impact_us: int = Field(ge=0)
    speed_curve: list[VelocityPoint] = Field(min_length=2)
    effects: SegmentEffects


class TimeInterval(BaseModel):
    start: float = Field(ge=0.0)
    end: float = Field(gt=0.0)
    label: str = ""


class MusicScanResult(BaseModel):
    audio_path: str
    duration_sec: float = Field(ge=0.0)
    silence_end_sec: float = Field(default=0.0, ge=0.0)
    vocal_or_beat_in_sec: float = Field(default=0.0, ge=0.0)
    hype_drop_start_sec: float = Field(default=0.0, ge=0.0)
    hype_zone_start_sec: float = Field(default=0.0, ge=0.0)
    hype_zone_end_sec: float = Field(default=0.0, ge=0.0)
    waveform_peaks: list[float] = Field(default_factory=list)


class AVSyncEstimate(BaseModel):
    recommended_offset_ms: int = Field(ge=-600, le=600)
    detected_lag_ms: int
    confidence: float = Field(ge=0.0, le=1.0)
    reliable: bool
    message: str


class TimelineSpec(BaseModel):
    schema_version: Literal["1.0.0"] = "1.0.0"
    project_name: str = "BeatCut_Highlight"
    fps: Literal[60] = 60
    style_preset: StylePresetId = "instant_clean_cut"
    aspect_mode: AspectMode = "original"
    impact_mode: ImpactMode = "none"
    pan_x: float = Field(default=0.0, ge=-1.0, le=1.0)
    color_filter: ColorFilterId = "none"
    color_intensity: float = Field(default=0.75, ge=0.0, le=1.0)
    audio_offset_sec: float = Field(default=0.0, ge=0.0)
    total_duration_sec: float = Field(ge=0.0)
    total_duration_us: int = Field(ge=0)
    game_volume: float = Field(default=0.35, ge=0.0, le=2.0)
    music_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    game_audio_offset_ms: int = Field(default=0, ge=-600, le=600)
    music_start_mode: MusicStartMode = "hype_drop"
    video: MediaInfo
    audio: MediaInfo
    segments: list[TimelineSegment] = Field(default_factory=list)
    beats: list[BeatEvent] = Field(default_factory=list)
    highlights: list[HighlightEvent] = Field(default_factory=list)
