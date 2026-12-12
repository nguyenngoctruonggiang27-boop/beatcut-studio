"""Edit style preset definitions for BeatCut Studio."""

from __future__ import annotations

from dataclasses import dataclass

from core.models import SegmentEffects, StylePresetId, VelocityPoint


@dataclass(frozen=True)
class StyleConfig:
    id: StylePresetId
    label_vi: str
    description_vi: str
    use_velocity: bool
    slow_speed: float
    slow_target_frames: int  # @ 60fps
    burst_speed: float
    burst_target_frames: int  # @ 60fps
    flash_on_drop: bool
    zoom_punch_on_drop: bool
    zoom_peak: float
    shake_on_drop: bool
    shake_px: float
    crop_9_16: bool


STYLE_PRESETS: dict[StylePresetId, StyleConfig] = {
    "instant_clean_cut": StyleConfig(
        id="instant_clean_cut",
        label_vi="Ăn Ngay (1.0x)",
        description_vi="Cắt sạch banner DIỆT LIÊN HOÀN / HIGHLIGHT / màn đen, giữ 100% tốc độ gốc 1.0x.",
        use_velocity=False,
        slow_speed=1.0,
        slow_target_frames=0,
        burst_speed=1.0,
        burst_target_frames=0,
        flash_on_drop=False,
        zoom_punch_on_drop=False,
        zoom_peak=1.0,
        shake_on_drop=False,
        shake_px=0.0,
        crop_9_16=False,
    ),
    "clean_beat_sync": StyleConfig(
        id="clean_beat_sync",
        label_vi="Clean Beat-Sync",
        description_vi="Cắt sắc nét chuẩn từng nhịp bass, giữ nguyên tốc độ 1.0x gốc.",
        use_velocity=False,
        slow_speed=1.0,
        slow_target_frames=0,
        burst_speed=1.0,
        burst_target_frames=0,
        flash_on_drop=False,
        zoom_punch_on_drop=False,
        zoom_peak=1.0,
        shake_on_drop=False,
        shake_px=0.0,
        crop_9_16=False,
    ),
    "drill_velocity_pro": StyleConfig(
        id="drill_velocity_pro",
        label_vi="Drill Velocity Pro",
        description_vi="Speed-ramp 0.5x tạo đà -> giật 1.35x khoảnh khắc nổ đạn -> 1.0x + nháy flash.",
        use_velocity=True,
        slow_speed=0.5,
        slow_target_frames=24,  # 0.40s target = 0.20s source (12 frames)
        burst_speed=1.35,
        burst_target_frames=20,  # 0.3333s target = 0.45s source (27 frames)
        flash_on_drop=True,
        zoom_punch_on_drop=False,
        zoom_peak=1.0,
        shake_on_drop=False,
        shake_px=0.0,
        crop_9_16=False,
    ),
    "hard_bass_shake": StyleConfig(
        id="hard_bass_shake",
        label_vi="Hard Bass Shake",
        description_vi="Velocity Pro + Zoom-Punch (1.0x -> 1.12x -> 1.0x) + Rung màn hình ở MEGA_DROP.",
        use_velocity=True,
        slow_speed=0.5,
        slow_target_frames=24,
        burst_speed=1.35,
        burst_target_frames=20,
        flash_on_drop=True,
        zoom_punch_on_drop=True,
        zoom_peak=1.12,
        shake_on_drop=True,
        shake_px=12.0,
        crop_9_16=False,
    ),
    "tiktok_9_16_autofocus": StyleConfig(
        id="tiktok_9_16_autofocus",
        label_vi="TikTok 9:16 Auto-Focus",
        description_vi="Tự động crop dọc 9:16 căn giữa tâm ngắm (crosshair) + Velocity nhẹ.",
        use_velocity=True,
        slow_speed=0.5,
        slow_target_frames=24,
        burst_speed=1.35,
        burst_target_frames=20,
        flash_on_drop=True,
        zoom_punch_on_drop=True,
        zoom_peak=1.08,
        shake_on_drop=False,
        shake_px=0.0,
        crop_9_16=True,
    ),
}


def build_segment_effects(style: StyleConfig, is_mega_drop: bool) -> SegmentEffects:
    return SegmentEffects(
        flash=style.flash_on_drop and is_mega_drop,
        zoom_punch=style.zoom_punch_on_drop and is_mega_drop,
        zoom_peak=style.zoom_peak if (style.zoom_punch_on_drop and is_mega_drop) else 1.0,
        shake=style.shake_on_drop and is_mega_drop,
        shake_px=style.shake_px if (style.shake_on_drop and is_mega_drop) else 0.0,
        crop_9_16=style.crop_9_16,
        crosshair_x=0.5,
        crosshair_y=0.5,
    )


def build_speed_curve(
    style: StyleConfig,
    target_pre_sec: float,
    target_duration_sec: float,
) -> list[VelocityPoint]:
    if not style.use_velocity or target_duration_sec <= 0.1:
        return [VelocityPoint(x=0.0, y=1.0), VelocityPoint(x=1.0, y=1.0)]

    impact_x = max(0.05, min(0.90, target_pre_sec / target_duration_sec))
    slow_dur = min(target_pre_sec, style.slow_target_frames / 60.0)
    slow_start_x = max(0.0, (target_pre_sec - slow_dur) / target_duration_sec)
    burst_dur = min(max(0.05, target_duration_sec - target_pre_sec), style.burst_target_frames / 60.0)
    burst_end_x = min(0.98, (target_pre_sec + burst_dur) / target_duration_sec)

    points: list[VelocityPoint] = [VelocityPoint(x=0.0, y=1.0)]
    if slow_start_x > 0.02:
        points.append(VelocityPoint(x=round(slow_start_x - 0.01, 4), y=1.0))
    points.append(VelocityPoint(x=round(slow_start_x, 4), y=style.slow_speed))
    points.append(VelocityPoint(x=round(max(slow_start_x + 0.01, impact_x - 0.01), 4), y=style.slow_speed))
    points.append(VelocityPoint(x=round(impact_x, 4), y=style.burst_speed))
    points.append(VelocityPoint(x=round(max(impact_x + 0.01, burst_end_x), 4), y=style.burst_speed))
    if burst_end_x < 0.98:
        points.append(VelocityPoint(x=round(min(0.99, burst_end_x + 0.02), 4), y=1.0))
    points.append(VelocityPoint(x=1.0, y=1.0))
    return points
