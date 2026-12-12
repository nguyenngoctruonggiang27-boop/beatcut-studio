"""Zero-Crash CapCut PC Draft Injector (Template Cloning + Microsecond Precision + Auto-Backup)."""

from __future__ import annotations

import json
import os
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

from bootstrap.ffmpeg_utils import run_ffmpeg
from bootstrap.safe_fs import atomic_write_bytes, atomic_write_json, backup_file_with_timestamp, ensure_dir
from core.models import TimelineSpec, sec_to_us

CAPCUT_TEMPLATE_VERSION = 360000
CAPCUT_TEMPLATE_NEW_VERSION = "193.0.0"


def _uid() -> str:
    return str(uuid.uuid4()).upper()


def _capcut_path_str(p: str | Path) -> str:
    return str(Path(p).resolve()).replace("\\", "/")


def detect_capcut_draft_root(override_root: str | Path | None = None) -> Path:
    """Detect `%LocalAppData%\\CapCut\\User Data\\Projects\\com.lveditor.draft\\`."""
    if override_root is not None:
        return Path(override_root)
    env_override = os.environ.get("BEATCUT_CAPCUT_ROOT")
    if env_override:
        return Path(env_override)
    local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(local_app) / "CapCut" / "User Data" / "Projects" / "com.lveditor.draft"


def detect_capcut_exe() -> Path | None:
    local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    candidate = Path(local_app) / "CapCut" / "Apps" / "CapCut.exe"
    return candidate if candidate.is_file() else None


def open_capcut_pc() -> bool:
    exe = detect_capcut_exe()
    if exe is None:
        return False
    subprocess.Popen([str(exe)], stdin=subprocess.DEVNULL, shell=False)
    return True


def _find_template_draft_dir(capcut_root: Path) -> Path | None:
    if not capcut_root.is_dir():
        return None
    candidates: list[tuple[float, Path]] = []
    for entry in capcut_root.iterdir():
        if entry.is_dir():
            dc = entry / "draft_content.json"
            dm = entry / "draft_meta_info.json"
            if dc.is_file() and dm.is_file():
                candidates.append((dc.stat().st_mtime, entry))
    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


def _default_materials_dict() -> dict[str, list[Any]]:
    keys = [
        "flowers", "videos", "tail_leaders", "audios", "images", "texts", "effects",
        "stickers", "canvases", "transitions", "audio_effects", "audio_fades", "beats",
        "material_animations", "placeholders", "placeholder_infos", "speeds",
        "common_mask", "chromas", "text_templates", "realtime_denoises",
        "audio_pannings", "audio_pitch_shifts", "video_trackings", "hsl", "drafts",
        "color_curves", "hsl_curves", "primary_color_wheels", "log_color_wheels",
        "video_effects", "ai_text_effects", "ai_generate_holders", "audio_balances",
        "handwrites", "manual_deformations", "manual_beautys", "plugin_effects",
        "sound_channel_mappings", "green_screens", "shapes", "material_colors",
        "digital_humans", "digital_human_model_dressing", "smart_crops", "ai_translates",
        "audio_track_indexes", "loudnesses", "vocal_beautifys", "vocal_separations",
        "smart_relights", "time_marks", "multi_language_refs", "video_shadows",
        "video_strokes", "video_radius",
    ]
    return {k: [] for k in keys}


def _load_base_draft_content(template_dir: Path | None) -> dict[str, Any]:
    if template_dir is not None:
        try:
            dc = json.loads((template_dir / "draft_content.json").read_text(encoding="utf-8"))
            if isinstance(dc, dict) and "materials" in dc and "tracks" in dc:
                # Clone schema structure, wipe old materials/tracks/keyframes
                for k in list(dc["materials"].keys()):
                    if isinstance(dc["materials"][k], list):
                        dc["materials"][k] = []
                dc["tracks"] = []
                dc["keyframes"] = {
                    "adjusts": [], "audios": [], "effects": [], "filters": [],
                    "handwrites": [], "stickers": [], "texts": [], "videos": [],
                }
                dc["keyframe_graph_list"] = []
                dc["relationships"] = []
                dc["time_marks"] = None
                return dc
        except Exception:
            pass

    return {
        "id": _uid(),
        "version": CAPCUT_TEMPLATE_VERSION,
        "new_version": CAPCUT_TEMPLATE_NEW_VERSION,
        "name": "",
        "duration": 0,
        "create_time": int(time.time()),
        "update_time": int(time.time()),
        "fps": 60.0,
        "is_drop_frame_timecode": False,
        "color_space": 0,
        "config": {
            "adjust_max_index": 1,
            "attachment_info": [],
            "combination_max_index": 1,
            "export_range": None,
            "extract_audio_last_index": 1,
            "lyrics_recognition_id": "",
            "lyrics_sync": True,
            "maintrack_adsorb": True,
            "material_save_mode": 0,
            "multi_language_mode": "none",
            "original_sound_last_index": 1,
            "record_audio_last_index": 1,
            "sticker_max_index": 1,
            "subtitle_keywords_config": None,
            "subtitle_recognition_id": "",
            "subtitle_sync": True,
            "system_font_list": [],
            "video_mute": False,
            "zoom_info_params": None,
        },
        "canvas_config": {"ratio": "16:9", "width": 1920, "height": 1080, "background": None},
        "tracks": [],
        "group_container": None,
        "materials": _default_materials_dict(),
        "keyframes": {
            "adjusts": [], "audios": [], "effects": [], "filters": [],
            "handwrites": [], "stickers": [], "texts": [], "videos": [],
        },
        "keyframe_graph_list": [],
        "platform": {
            "app_id": 359289,
            "app_source": "cc",
            "app_version": "9.8.0",
            "device_id": "",
            "hard_disk_id": "",
            "mac_address": "",
            "os": "windows",
            "os_version": "10.0.19045",
        },
        "last_modified_platform": {
            "app_id": 359289,
            "app_source": "cc",
            "app_version": "9.8.0",
            "device_id": "",
            "hard_disk_id": "",
            "mac_address": "",
            "os": "windows",
            "os_version": "10.0.19045",
        },
        "mutable_config": None,
        "cover": None,
        "retouch_cover": None,
        "extra_info": None,
        "relationships": [],
        "mixed_track_mode_on": False,
        "render_index_track_mode_on": True,
        "free_render_index_mode_on": False,
        "static_cover_image_path": "",
        "source": "default",
        "time_marks": None,
        "path": "",
        "lyrics_effects": [],
        "uneven_animation_template_info": {"composition": "", "content": "", "order": "", "sub_template_info_list": []},
        "draft_type": "",
        "smart_ads_info": {"draft_url": "", "page_from": "", "routine": ""},
        "function_assistant_info": {"smart_rec_applied": False},
    }


def _make_kf(time_offset_us: int, value: float) -> dict[str, Any]:
    return {
        "id": _uid(),
        "curveType": "Line",
        "time_offset": int(max(0, time_offset_us)),
        "left_control": {"x": 0.0, "y": 0.0},
        "right_control": {"x": 0.0, "y": 0.0},
        "values": [float(value)],
        "string_value": "",
        "graphID": "",
    }


def _build_impact_keyframes(
    impact_offset_us: int,
    seg_dur_us: int,
    zoom_punch: bool,
    zoom_peak: float,
    shake: bool,
    shake_px: float,
) -> list[dict[str, Any]]:
    kfs: list[dict[str, Any]] = []
    t0 = max(0, min(seg_dur_us, impact_offset_us))
    t_end = min(seg_dur_us, t0 + 250_000)

    if zoom_punch and zoom_peak > 1.0:
        for prop in ("KFTypeScaleX", "KFTypeScaleY"):
            pts = [_make_kf(0, 1.0)]
            if t0 > 33_333:
                pts.append(_make_kf(t0 - 16_667, 1.0))
            pts.append(_make_kf(t0, zoom_peak))
            pts.append(_make_kf(t_end, 1.0))
            kfs.append({"id": _uid(), "material_id": "", "property_type": prop, "keyframe_list": pts})

    if shake and shake_px > 0.0:
        amp = min(0.06, shake_px / 1000.0)
        deltas_x = [amp, -amp * 0.8, amp * 0.5, -amp * 0.3, 0.0]
        deltas_y = [-amp * 0.7, amp * 0.8, -amp * 0.4, amp * 0.2, 0.0]
        step = 33_333  # ~2 frames @ 60fps
        for prop, deltas in (("KFTypePositionX", deltas_x), ("KFTypePositionY", deltas_y)):
            pts = [_make_kf(0, 0.0)]
            if t0 > 16_667:
                pts.append(_make_kf(t0 - 16_667, 0.0))
            for i, d in enumerate(deltas):
                pts.append(_make_kf(min(seg_dur_us, t0 + i * step), d))
            kfs.append({"id": _uid(), "material_id": "", "property_type": prop, "keyframe_list": pts})
    return kfs


def _generate_cover_jpg(video_path: str, timestamp_sec: float, out_path: Path) -> None:
    try:
        run_ffmpeg(
            [
                "-y",
                "-ss",
                f"{max(0.0, timestamp_sec):.6f}",
                "-i",
                video_path,
                "-frames:v",
                "1",
                "-vf",
                "scale=640:-2",
                "-q:v",
                "4",
                str(out_path),
            ],
            timeout=20,
        )
    except Exception:
        # Fallback black cover if video frame extract fails
        from PIL import Image

        img = Image.new("RGB", (640, 360), (15, 17, 21))
        img.save(out_path, format="JPEG", quality=85)


def inject_capcut_draft(
    spec: TimelineSpec,
    *,
    capcut_root: str | Path | None = None,
    project_name: str | None = None,
) -> dict[str, Any]:
    """Build a complete, zero-crash CapCut PC draft project and register it safely."""
    root_dir = detect_capcut_draft_root(capcut_root)
    ensure_dir(root_dir)
    template_dir = _find_template_draft_dir(root_dir)

    raw_name = (project_name or spec.project_name or "BeatCut_Highlight").strip()
    safe_folder_name = "".join(c for c in raw_name if c not in '<>:"/\\|?*').strip() or "BeatCut_Highlight"
    draft_dir = root_dir / safe_folder_name
    counter = 1
    while draft_dir.exists():
        draft_dir = root_dir / f"{safe_folder_name}_{counter}"
        counter += 1
    ensure_dir(draft_dir)
    draft_name = draft_dir.name
    draft_id = _uid()
    now_us = int(time.time() * 1_000_000)

    dc = _load_base_draft_content(template_dir)
    dc["id"] = draft_id
    dc["name"] = draft_name
    dc["fps"] = 60.0
    dc["duration"] = spec.total_duration_us
    dc["create_time"] = int(time.time())
    dc["update_time"] = int(time.time())

    if spec.aspect_mode == "9_16_tiktok" or spec.style_preset == "tiktok_9_16_autofocus":
        dc["canvas_config"] = {"ratio": "9:16", "width": 1080, "height": 1920, "background": None}
    elif spec.aspect_mode in ("16_9_blur", "16_9_crop"):
        dc["canvas_config"] = {"ratio": "16:9", "width": 1920, "height": 1080, "background": None}
    else:
        w = spec.video.width or 1920
        h = spec.video.height or 1080
        ratio = f"{w}:{h}" if w and h else "16:9"
        dc["canvas_config"] = {"ratio": ratio, "width": w, "height": h, "background": None}

    materials = dc["materials"]
    for key in _default_materials_dict():
        materials.setdefault(key, [])

    video_mat_id = _uid()
    audio_mat_id = _uid()
    is_instant = spec.style_preset == "instant_clean_cut"
    has_music = bool(spec.audio.path and Path(spec.audio.path).is_file())
    video_dur_us = max(spec.total_duration_us, sec_to_us(spec.video.duration_sec))
    audio_dur_us = max(spec.total_duration_us, sec_to_us(spec.audio.duration_sec)) if has_music else 0

    materials["videos"].append(
        {
            "id": video_mat_id,
            "unique_id": uuid.uuid4().hex,
            "type": "video",
            "duration": video_dur_us,
            "path": _capcut_path_str(spec.video.path),
            "media_path": "",
            "local_id": "",
            "has_audio": spec.video.has_audio,
            "reverse_path": "",
            "intensifies_path": "",
            "reverse_intensifies_path": "",
            "intensifies_audio_path": "",
            "cartoon_path": "",
            "width": spec.video.width or 1920,
            "height": spec.video.height or 1080,
            "category_id": "",
            "category_name": "local",
            "material_id": "",
            "material_name": Path(spec.video.path).name,
            "material_url": "",
            "crop": {
                "upper_left_x": 0.0, "upper_left_y": 0.0,
                "upper_right_x": 1.0, "upper_right_y": 0.0,
                "lower_left_x": 0.0, "lower_left_y": 1.0,
                "lower_right_x": 1.0, "lower_right_y": 1.0,
            },
            "crop_ratio": "free",
            "audio_fade": None,
            "crop_scale": 1.0,
            "extra_type_option": 0,
            "source": 0,
            "source_platform": 0,
            "check_flag": 62978047,
        }
    )

    if has_music:
        materials["audios"].append(
            {
                "id": audio_mat_id,
                "unique_id": uuid.uuid4().hex,
                "type": "music",
                "name": Path(spec.audio.path).stem,
                "duration": audio_dur_us,
                "path": _capcut_path_str(spec.audio.path),
                "category_name": "local_music",
                "wave_points": [],
                "music_id": str(uuid.uuid4()),
                "app_id": 0,
                "source_platform": 0,
                "category_id": "local",
                "check_flag": 1,
            }
        )

    # Build Video Track + Speeds + Extra Material Refs
    video_segments: list[dict[str, Any]] = []
    for seg in spec.segments:
        speed_id = _uid()
        placeholder_id = _uid()
        canvas_id = _uid()
        anim_id = _uid()
        scm_id = _uid()
        color_id = _uid()
        loud_id = _uid()
        vocal_id = _uid()

        is_curve = (not is_instant) and len(seg.speed_curve) > 2
        materials["speeds"].append(
            {
                "id": speed_id,
                "type": "speed",
                "mode": 1 if is_curve else 0,
                "speed": 1.0,
                "curve_speed": (
                    {
                        "id": _uid(),
                        "type": "curve_speed",
                        "name": "BeatCut Velocity",
                        "speed_points": [{"x": float(p.x), "y": float(p.y)} for p in seg.speed_curve],
                    }
                    if is_curve
                    else None
                ),
            }
        )
        materials["placeholder_infos"].append(
            {
                "id": placeholder_id, "type": "placeholder_info", "meta_type": "none",
                "res_path": "", "res_text": "", "error_path": "", "error_text": "",
            }
        )
        materials["canvases"].append(
            {
                "id": canvas_id, "type": "canvas_blur" if seg.effects.crop_9_16 else "canvas_color",
                "color": "", "blur": 0.45 if seg.effects.crop_9_16 else 0.0,
                "image": "", "album_image": "", "image_id": "", "image_name": "",
                "source_platform": 0, "team_id": "",
            }
        )
        materials["material_animations"].append(
            {"id": anim_id, "type": "sticker_animation", "animations": [], "multi_language_current": "none"}
        )
        materials["sound_channel_mappings"].append(
            {"id": scm_id, "type": "", "audio_channel_mapping": 0, "is_config_open": False}
        )
        materials["material_colors"].append(
            {
                "id": color_id, "is_color_clip": False, "is_gradient": False,
                "solid_color": "", "gradient_colors": [], "gradient_percents": [],
                "gradient_angle": 90.0, "width": 0, "height": 0,
            }
        )
        materials["loudnesses"].append(
            {"id": loud_id, "enable": False, "time_range": None, "file_id": "", "target_loudness": 0.0, "loudness_param": None}
        )
        materials["vocal_separations"].append(
            {
                "id": vocal_id, "type": "vocal_separation", "choice": 0, "removed_sounds": [],
                "time_range": None, "production_path": "", "final_algorithm": "", "enter_from": "",
            }
        )

        impact_offset_us = max(0, seg.target_impact_us - seg.target_start_us)
        common_kfs = (
            []
            if is_instant
            else _build_impact_keyframes(
                impact_offset_us=impact_offset_us,
                seg_dur_us=seg.target_duration_us,
                zoom_punch=seg.effects.zoom_punch,
                zoom_peak=seg.effects.zoom_peak,
                shake=seg.effects.shake,
                shake_px=seg.effects.shake_px,
            )
        )

        # Compute scale for 9:16 crop if source is landscape
        base_scale = 1.0
        if seg.effects.crop_9_16 and spec.video.width > 0 and spec.video.height > 0:
            src_ratio = spec.video.width / spec.video.height
            target_ratio = 9.0 / 16.0
            if src_ratio > target_ratio:
                base_scale = round((src_ratio / target_ratio), 4)

        video_segments.append(
            {
                "id": _uid(),
                "source_timerange": {"start": seg.source_start_us, "duration": seg.source_duration_us},
                "target_timerange": {"start": seg.target_start_us, "duration": seg.target_duration_us},
                "render_timerange": {"start": 0, "duration": 0},
                "desc": f"{seg.beat_kind} ({seg.segment_id})",
                "state": 0,
                "speed": 1.0,
                "is_loop": False,
                "is_tone_modify": False,
                "reverse": False,
                "intensifies_audio": False,
                "cartoon": False,
                "volume": float(spec.game_volume if is_instant else 0.25),
                "last_nonzero_volume": float(spec.game_volume if is_instant else 0.25),
                "clip": {
                    "scale": {"x": base_scale, "y": base_scale},
                    "rotation": 0.0,
                    "rotation3d": [],
                    "transform": {"x": 0.0, "y": 0.0},
                    "flip": {"vertical": False, "horizontal": False},
                    "alpha": 1.0,
                },
                "uniform_scale": {"on": True, "value": 1.0},
                "material_id": video_mat_id,
                "extra_material_refs": [
                    speed_id, placeholder_id, canvas_id, anim_id,
                    scm_id, color_id, loud_id, vocal_id,
                ],
                "render_index": 0,
                "keyframe_refs": [],
                "enable_lut": True,
                "enable_adjust": True,
                "enable_hsl": False,
                "visible": True,
                "group_id": "",
                "enable_color_curves": True,
                "enable_hsl_curves": True,
                "track_render_index": 0,
                "enable_color_wheels": True,
                "track_attribute": 0,
                "is_placeholder": False,
                "template_id": "",
                "enable_smart_color_adjust": False,
                "template_scene": "default",
                "common_keyframes": common_kfs,
            }
        )

    audio_segments: list[dict[str, Any]] = []
    if has_music:
        # Build Audio Track + Beat Markers
        a_speed_id = _uid()
        a_placeholder_id = _uid()
        a_fade_id = _uid()
        a_beats_id = _uid()
        a_timemarks_id = _uid()
        a_scm_id = _uid()
        a_vocal_id = _uid()

        materials["speeds"].append({"id": a_speed_id, "type": "speed", "mode": 0, "speed": 1.0, "curve_speed": None})
        materials["placeholder_infos"].append(
            {
                "id": a_placeholder_id, "type": "placeholder_info", "meta_type": "none",
                "res_path": "", "res_text": "", "error_path": "", "error_text": "",
            }
        )
        fade_in_us = 250_000 if (is_instant and spec.audio_offset_sec > 0.1) else 0
        fade_out_us = 1_500_000 if is_instant else 300_000
        materials["audio_fades"].append(
            {"id": a_fade_id, "type": "audio_fade", "fade_type": 0, "fade_in_duration": fade_in_us, "fade_out_duration": fade_out_us}
        )
        materials["beats"].append(
            {
                "id": a_beats_id,
                "type": "beats",
                "enable_ai_beats": not is_instant,
                "gear": 1,
                "gear_count": 2,
                "mode": 1,
                "user_beats": [] if is_instant else [b.timestamp_us for b in spec.beats if b.kind in ("MEGA_DROP", "MAIN_BEAT")],
                "user_delete_ai_beats": {
                    "melody_0": [], "beat_0": [], "beat_1": [], "beat_2": [], "beat_3": [], "beat_4": [],
                },
                "ai_beats": {
                    "melody_url": "", "melody_path": "", "beats_url": "", "beats_path": "",
                    "melody_percents": [0.0, 0.6, 0.6], "beat_speed_infos": [],
                },
            }
        )
        mark_items = (
            []
            if is_instant
            else [
                {
                    "id": _uid(),
                    "time_range": {"start": b.timestamp_us, "duration": 0},
                    "color": "#ff3b5c" if b.kind == "MEGA_DROP" else "#f5c542",
                    "title": f"{b.kind} #{idx + 1}",
                }
                for idx, b in enumerate(spec.beats)
                if b.kind in ("MEGA_DROP", "MAIN_BEAT")
            ]
        )
        materials["time_marks"].append({"id": a_timemarks_id, "mark_items": mark_items})
        materials["sound_channel_mappings"].append(
            {"id": a_scm_id, "type": "", "audio_channel_mapping": 0, "is_config_open": False}
        )
        materials["vocal_separations"].append(
            {
                "id": a_vocal_id, "type": "vocal_separation", "choice": 0, "removed_sounds": [],
                "time_range": None, "production_path": "", "final_algorithm": "", "enter_from": "",
            }
        )

        audio_start_us = sec_to_us(spec.audio_offset_sec)
        audio_segments = [
            {
                "id": _uid(),
                "source_timerange": {"start": audio_start_us, "duration": max(1, spec.total_duration_us)},
                "target_timerange": {"start": 0, "duration": max(1, spec.total_duration_us)},
                "render_timerange": {"start": 0, "duration": 0},
                "desc": "",
                "state": 0,
                "speed": 1.0,
                "is_loop": False,
                "is_tone_modify": False,
                "reverse": False,
                "intensifies_audio": False,
                "cartoon": False,
                "volume": float(spec.music_volume if is_instant else 1.0),
                "last_nonzero_volume": float(spec.music_volume if is_instant else 1.0),
                "clip": None,
                "uniform_scale": None,
                "material_id": audio_mat_id,
                "extra_material_refs": [
                    a_timemarks_id, a_speed_id, a_placeholder_id,
                    a_fade_id, a_beats_id, a_scm_id, a_vocal_id,
                ],
                "render_index": 0,
                "keyframe_refs": [],
                "enable_lut": False,
                "enable_adjust": False,
                "enable_hsl": False,
                "visible": True,
                "group_id": "",
                "enable_color_curves": True,
                "enable_hsl_curves": True,
                "track_render_index": 1,
                "enable_color_wheels": True,
                "track_attribute": 0,
                "is_placeholder": False,
                "template_id": "",
                "enable_smart_color_adjust": False,
                "template_scene": "default",
                "common_keyframes": [],
            }
        ]

    dc["tracks"] = [
        {"id": _uid(), "type": "video", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": video_segments},
    ]
    if audio_segments:
        dc["tracks"].append(
            {"id": _uid(), "type": "audio", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": audio_segments}
        )

    cover_path = draft_dir / "draft_cover.jpg"
    cover_t = spec.segments[0].source_impact_sec if spec.segments else 0.0
    _generate_cover_jpg(spec.video.path, cover_t, cover_path)

    draft_content_path = draft_dir / "draft_content.json"
    atomic_write_json(draft_content_path, dc)

    # Calculate total size of referenced source files
    mat_size = 0
    for p_str in (spec.video.path, spec.audio.path):
        try:
            mat_size += Path(p_str).stat().st_size
        except OSError:
            pass

    draft_fold_fwd = _capcut_path_str(draft_dir)
    root_win = str(root_dir.resolve())

    meta_info = {
        "cloud_draft_cover": False,
        "cloud_draft_sync": False,
        "cloud_package_completed_time": "",
        "draft_cloud_capcut_purchase_info": "",
        "draft_cloud_last_action_download": False,
        "draft_cloud_package_type": "",
        "draft_cloud_purchase_info": "",
        "draft_cloud_template_id": "",
        "draft_cloud_tutorial_info": "",
        "draft_cloud_videocut_purchase_info": "",
        "draft_cover": "draft_cover.jpg",
        "draft_deeplink_url": "",
        "draft_enterprise_info": {
            "draft_enterprise_extra": "", "draft_enterprise_id": "",
            "draft_enterprise_name": "", "enterprise_material": [],
        },
        "draft_fold_path": draft_fold_fwd,
        "draft_has_unfinished_aigc_video_effect": False,
        "draft_id": draft_id,
        "draft_is_ae_produce": False,
        "draft_is_ai_packaging_used": False,
        "draft_is_ai_shorts": False,
        "draft_is_ai_translate": False,
        "draft_is_article_video_draft": False,
        "draft_is_cloud_temp_draft": False,
        "draft_is_from_deeplink": "false",
        "draft_is_infinite_canvas_draft": False,
        "draft_is_invisible": False,
        "draft_is_pippit_draft": False,
        "draft_is_web_article_video": False,
        "draft_materials": [
            {
                "type": 0,
                "value": [
                    {
                        "create_time": int(time.time()),
                        "duration": video_dur_us,
                        "extra_info": Path(spec.video.path).name,
                        "file_Path": _capcut_path_str(spec.video.path),
                        "height": spec.video.height or 1080,
                        "id": str(uuid.uuid4()),
                        "import_time": int(time.time()),
                        "import_time_ms": int(time.time() * 1000),
                        "metetype": "video",
                        "roughcut_time_range": {"duration": -1, "start": -1},
                        "sub_time_range": {"duration": -1, "start": -1},
                        "type": 0,
                        "width": spec.video.width or 1920,
                    }
                ],
            }
        ],
        "draft_materials_copied_info": [],
        "draft_name": draft_name,
        "draft_need_rename_folder": False,
        "draft_new_version": "",
        "draft_removable_storage_device": "",
        "draft_root_path": root_win,
        "draft_segment_extra_info": [],
        "draft_timeline_materials_size_": mat_size,
        "draft_type": "",
        "draft_web_article_video_enter_from": "",
        "pippit_avatar_url": "",
        "pippit_extra_info": "",
        "pippit_id": "",
        "pippit_user_name": "",
        "tm_draft_cloud_completed": "",
        "tm_draft_cloud_entry_id": -1,
        "tm_draft_cloud_modified": 0,
        "tm_draft_cloud_parent_entry_id": -1,
        "tm_draft_cloud_space_id": -1,
        "tm_draft_cloud_user_id": -1,
        "tm_draft_create": now_us,
        "tm_draft_modified": now_us,
        "tm_draft_removed": 0,
        "tm_duration": spec.total_duration_us,
    }
    atomic_write_json(draft_dir / "draft_meta_info.json", meta_info)

    # Write essential CapCut PC sidecar config files
    atomic_write_json(
        draft_dir / "draft_agency_config.json",
        {
            "is_auto_agency_enabled": False,
            "is_auto_agency_popup": False,
            "is_single_agency_mode": False,
            "marterials": None,
            "use_converter": False,
            "video_resolution": 720,
        },
        indent=None,
    )
    atomic_write_json(
        draft_dir / "performance_opt_info.json",
        {"manual_cancle_precombine_segs": None, "need_auto_precombine_segs": None},
        indent=None,
    )
    atomic_write_json(
        draft_dir / "timeline_layout.json",
        {"dockItems": [{"dockIndex": 0, "ratio": 1, "timelineIds": [_uid()], "timelineNames": ["Timeline 01"]}], "layoutOrientation": 1},
        indent=None,
    )
    atomic_write_bytes(
        draft_dir / "draft_settings",
        (
            "[General]\n"
            f"draft_create_time={int(time.time())}\n"
            "timeline_use_auto_beats=true\n"
            f"draft_last_edit_time={int(time.time())}\n"
            "real_edit_seconds=1\n"
            "real_edit_keys=1\n"
            "cloud_last_modify_platform=windows\n"
        ).encode("utf-8"),
    )

    # MANDATORY AUTO-BACKUP of root_meta_info.json before touching it
    root_meta_path = root_dir / "root_meta_info.json"
    backup_path = backup_file_with_timestamp(root_meta_path)
    if root_meta_path.is_file():
        root_meta = json.loads(root_meta_path.read_text(encoding="utf-8"))
    else:
        root_meta = {"all_draft_store": [], "draft_ids": 0, "root_path": root_win}

    new_entry = {
        "cloud_draft_cover": False,
        "cloud_draft_sync": False,
        "draft_cloud_last_action_download": False,
        "draft_cloud_purchase_info": "",
        "draft_cloud_template_id": "",
        "draft_cloud_tutorial_info": "",
        "draft_cloud_videocut_purchase_info": "",
        "draft_cover": f"{draft_fold_fwd}\\draft_cover.jpg",
        "draft_fold_path": draft_fold_fwd,
        "draft_id": draft_id,
        "draft_is_ai_shorts": False,
        "draft_is_cloud_temp_draft": False,
        "draft_is_infinite_canvas_draft": False,
        "draft_is_invisible": False,
        "draft_is_pippit_draft": False,
        "draft_is_web_article_video": False,
        "draft_json_file": f"{draft_fold_fwd}\\draft_content.json",
        "draft_name": draft_name,
        "draft_new_version": "",
        "draft_root_path": root_win,
        "draft_timeline_materials_size": mat_size,
        "draft_type": "",
        "draft_web_article_video_enter_from": "",
        "pippit_avatar_url": "",
        "pippit_extra_info": "",
        "pippit_id": "",
        "pippit_user_name": "",
        "streaming_edit_draft_ready": True,
        "tm_draft_cloud_completed": "",
        "tm_draft_cloud_entry_id": -1,
        "tm_draft_cloud_modified": 0,
        "tm_draft_cloud_parent_entry_id": -1,
        "tm_draft_cloud_space_id": -1,
        "tm_draft_cloud_user_id": -1,
        "tm_draft_create": now_us,
        "tm_draft_modified": now_us,
        "tm_draft_removed": 0,
        "tm_duration": spec.total_duration_us,
    }

    store = list(root_meta.get("all_draft_store") or [])
    store.insert(0, new_entry)
    root_meta["all_draft_store"] = store
    root_meta["draft_ids"] = int(root_meta.get("draft_ids") or 0) + 1
    root_meta["root_path"] = root_win
    atomic_write_json(root_meta_path, root_meta, indent=None)

    return {
        "draft_id": draft_id,
        "draft_name": draft_name,
        "draft_dir": str(draft_dir),
        "draft_content_path": str(draft_content_path),
        "root_meta_path": str(root_meta_path),
        "backup_path": str(backup_path) if backup_path else None,
    }
