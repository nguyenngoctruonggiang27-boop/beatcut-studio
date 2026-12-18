"""Zero-Crash CapCut PC Draft Injector (Template Cloning, Cubic-Out Keyframes, Zero-VIP Effects, UTF-16 Captions)."""

from __future__ import annotations

import json
import shutil
import subprocess
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from PIL import Image

from assembler.capcut_schema import (
    CAPCUT_CANVAS_H,
    CAPCUT_CANVAS_W,
    build_common_keyframes,
    build_text_materials,
    check_draft_json_health,
    detect_capcut_draft_root,
    detect_capcut_environment,
    detect_capcut_exe,
    load_capcut_free_catalog,
    px_to_capcut_x,
    px_to_capcut_y,
    sec_to_us_exact,
    validate_capcut_draft_integrity,
)
from bootstrap.ffmpeg_utils import run_ffmpeg
from bootstrap.safe_fs import atomic_write_bytes, atomic_write_json, backup_file_with_timestamp, ensure_dir
from core.models import TimelineSpec, sec_to_us

CAPCUT_TEMPLATE_VERSION = 360000
CAPCUT_TEMPLATE_NEW_VERSION = "193.0.0"


def _uid() -> str:
    return str(uuid.uuid4()).upper()


def _capcut_path_str(p: str | Path) -> str:
    return str(Path(p).resolve()).replace("\\", "/")


def open_capcut_pc() -> bool:
    exe = detect_capcut_exe()
    if exe is None:
        return False
    subprocess.Popen([str(exe)], stdin=subprocess.DEVNULL, shell=False)
    return True


def _allocate_unique_draft_dir(root_dir: Path, raw_name: str, default_name: str) -> Path:
    safe_folder_name = "".join(c for c in raw_name.strip() if c not in '<>:"/\\|?*').strip() or default_name
    draft_dir = root_dir / safe_folder_name
    if draft_dir.exists():
        ts_tag = datetime.now().strftime("%Y%m%d_%H%M%S")
        draft_dir = root_dir / f"{safe_folder_name}_{ts_tag}"
        counter = 1
        while draft_dir.exists():
            draft_dir = root_dir / f"{safe_folder_name}_{ts_tag}_{counter}"
            counter += 1
    ensure_dir(draft_dir)
    return draft_dir


def _find_template_draft_dir(capcut_root: Path) -> Path | None:
    if not capcut_root.is_dir():
        return None
    candidates: list[tuple[float, Path]] = []
    for entry in capcut_root.iterdir():
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        dc = entry / "draft_content.json"
        dm = entry / "draft_meta_info.json"
        if dc.is_file() and dm.is_file():
            health = check_draft_json_health(entry)
            if health["status"] == "ok":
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
        health = check_draft_json_health(template_dir)
        if health["status"] == "ok":
            dc = health["data"]
            if isinstance(dc, dict) and isinstance(dc.get("materials"), dict) and isinstance(dc.get("tracks"), list):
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


def _register_video_aux_refs(
    materials: dict[str, list[Any]],
    *,
    blur_canvas: bool = False,
) -> list[str]:
    speed_id = _uid()
    placeholder_id = _uid()
    canvas_id = _uid()
    anim_id = _uid()
    scm_id = _uid()
    color_id = _uid()
    loud_id = _uid()
    vocal_id = _uid()

    materials["speeds"].append(
        {"id": speed_id, "type": "speed", "mode": 0, "speed": 1.0, "curve_speed": None}
    )
    materials["placeholder_infos"].append(
        {
            "id": placeholder_id,
            "type": "placeholder_info",
            "meta_type": "none",
            "res_path": "",
            "res_text": "",
            "error_path": "",
            "error_text": "",
        }
    )
    materials["canvases"].append(
        {
            "id": canvas_id,
            "type": "canvas_blur" if blur_canvas else "canvas_color",
            "color": "",
            "blur": 0.45 if blur_canvas else 0.0,
            "image": "",
            "album_image": "",
            "image_id": "",
            "image_name": "",
            "source_platform": 0,
            "team_id": "",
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
            "id": color_id,
            "is_color_clip": False,
            "is_gradient": False,
            "solid_color": "",
            "gradient_colors": [],
            "gradient_percents": [],
            "gradient_angle": 90.0,
            "width": 0,
            "height": 0,
        }
    )
    materials["loudnesses"].append(
        {
            "id": loud_id,
            "enable": False,
            "time_range": None,
            "file_id": "",
            "target_loudness": 0.0,
            "loudness_param": None,
        }
    )
    materials["vocal_separations"].append(
        {
            "id": vocal_id,
            "type": "vocal_separation",
            "choice": 0,
            "removed_sounds": [],
            "time_range": None,
            "production_path": "",
            "final_algorithm": "",
            "enter_from": "",
        }
    )
    return [speed_id, placeholder_id, canvas_id, anim_id, scm_id, color_id, loud_id, vocal_id]


def _make_photo_material(
    path: Path,
    width: int,
    height: int,
    *,
    mat_id: str | None = None,
) -> dict[str, Any]:
    return {
        "id": mat_id or _uid(),
        "unique_id": uuid.uuid4().hex,
        "type": "photo",
        "duration": 10_800_000_000,
        "path": _capcut_path_str(path),
        "media_path": "",
        "local_id": "",
        "has_audio": False,
        "reverse_path": "",
        "intensifies_path": "",
        "reverse_intensifies_path": "",
        "intensifies_audio_path": "",
        "cartoon_path": "",
        "width": int(width),
        "height": int(height),
        "category_id": "",
        "category_name": "local",
        "material_id": "",
        "material_name": path.name,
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
        "is_vip": False,
    }


def _make_audio_track_segment(
    materials: dict[str, list[Any]],
    audio_path: Path,
    *,
    audio_dur_us: int,
    source_start_us: int,
    source_dur_us: int,
    target_dur_us: int,
    fade_in_us: int,
    fade_out_us: int,
    volume: float = 1.0,
    enable_ai_beats: bool = False,
    user_beats: list[int] | None = None,
    mark_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    audio_mat_id = _uid()
    materials["audios"].append(
        {
            "id": audio_mat_id,
            "unique_id": uuid.uuid4().hex,
            "type": "music",
            "name": audio_path.stem,
            "duration": audio_dur_us,
            "path": _capcut_path_str(audio_path),
            "category_name": "local_music",
            "wave_points": [],
            "music_id": str(uuid.uuid4()),
            "app_id": 0,
            "source_platform": 0,
            "category_id": "local",
            "check_flag": 1,
            "is_vip": False,
        }
    )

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
    materials["audio_fades"].append(
        {
            "id": a_fade_id,
            "type": "audio_fade",
            "fade_type": 0,
            "fade_in_duration": int(fade_in_us),
            "fade_out_duration": int(fade_out_us),
        }
    )
    materials["beats"].append(
        {
            "id": a_beats_id,
            "type": "beats",
            "enable_ai_beats": enable_ai_beats,
            "gear": 1,
            "gear_count": 2,
            "mode": 1,
            "user_beats": list(user_beats or []),
            "user_delete_ai_beats": {
                "melody_0": [], "beat_0": [], "beat_1": [], "beat_2": [], "beat_3": [], "beat_4": [],
            },
            "ai_beats": {
                "melody_url": "", "melody_path": "", "beats_url": "", "beats_path": "",
                "melody_percents": [0.0, 0.6, 0.6], "beat_speed_infos": [],
            },
        }
    )
    materials["time_marks"].append({"id": a_timemarks_id, "mark_items": list(mark_items or [])})
    materials["sound_channel_mappings"].append(
        {"id": a_scm_id, "type": "", "audio_channel_mapping": 0, "is_config_open": False}
    )
    materials["vocal_separations"].append(
        {
            "id": a_vocal_id, "type": "vocal_separation", "choice": 0, "removed_sounds": [],
            "time_range": None, "production_path": "", "final_algorithm": "", "enter_from": "",
        }
    )

    return {
        "id": _uid(),
        "source_timerange": {"start": int(source_start_us), "duration": max(1, int(source_dur_us))},
        "target_timerange": {"start": 0, "duration": max(1, int(target_dur_us))},
        "render_timerange": {"start": 0, "duration": 0},
        "desc": "",
        "state": 0,
        "speed": 1.0,
        "is_loop": False,
        "is_tone_modify": False,
        "reverse": False,
        "intensifies_audio": False,
        "cartoon": False,
        "volume": float(volume),
        "last_nonzero_volume": float(volume),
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
        img = Image.new("RGB", (640, 360), (15, 17, 21))
        img.save(out_path, format="JPEG", quality=85)


def _generate_photo_cover_jpg(photo_path: Path, out_path: Path) -> None:
    try:
        with Image.open(photo_path) as im:
            rgb = im.convert("RGB")
            rgb.thumbnail((640, 1138))
            rgb.save(out_path, format="JPEG", quality=88)
    except Exception:
        img = Image.new("RGB", (540, 960), (15, 17, 21))
        img.save(out_path, format="JPEG", quality=85)


def _write_sidecars_and_register_root(
    *,
    root_dir: Path,
    draft_dir: Path,
    draft_id: str,
    draft_name: str,
    dc: dict[str, Any],
    total_duration_us: int,
    draft_materials: list[dict[str, Any]],
    mat_size: int,
    uses_draft_info: bool,
) -> dict[str, Any]:
    now_us = int(time.time() * 1_000_000)
    draft_content_path = draft_dir / "draft_content.json"
    atomic_write_json(draft_content_path, dc)
    if uses_draft_info:
        atomic_write_json(draft_dir / "draft_info.json", dc)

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
        "draft_materials": draft_materials,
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
        "tm_duration": total_duration_us,
    }
    atomic_write_json(draft_dir / "draft_meta_info.json", meta_info)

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
        "tm_duration": total_duration_us,
    }

    store = list(root_meta.get("all_draft_store") or [])
    store.insert(0, new_entry)
    root_meta["all_draft_store"] = store
    root_meta["draft_ids"] = int(root_meta.get("draft_ids") or 0) + 1
    root_meta["root_path"] = root_win
    atomic_write_json(root_meta_path, root_meta, indent=None)

    return {
        "draft_content_path": draft_content_path,
        "root_meta_path": root_meta_path,
        "backup_path": backup_path,
    }


def inject_capcut_draft(
    spec: TimelineSpec,
    *,
    capcut_root: str | Path | None = None,
    project_name: str | None = None,
) -> dict[str, Any]:
    """Build a complete, zero-crash CapCut PC draft project and register it safely."""
    env = detect_capcut_environment(capcut_root)
    root_dir = Path(env["root"])
    ensure_dir(root_dir)
    template_dir = _find_template_draft_dir(root_dir)

    raw_name = project_name or spec.project_name or "BeatCut_Highlight"
    draft_dir = _allocate_unique_draft_dir(root_dir, raw_name, "BeatCut_Highlight")
    draft_name = draft_dir.name
    draft_id = _uid()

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
            "is_vip": False,
        }
    )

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
        fade_in_us = 250_000 if (is_instant and spec.audio_offset_sec > 0.1) else 0
        fade_out_us = 1_500_000 if is_instant else 300_000
        user_beats = [] if is_instant else [b.timestamp_us for b in spec.beats if b.kind in ("MEGA_DROP", "MAIN_BEAT")]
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
        audio_segments = [
            _make_audio_track_segment(
                materials,
                Path(spec.audio.path),
                audio_dur_us=audio_dur_us,
                source_start_us=sec_to_us(spec.audio_offset_sec),
                source_dur_us=max(1, spec.total_duration_us),
                target_dur_us=max(1, spec.total_duration_us),
                fade_in_us=fade_in_us,
                fade_out_us=fade_out_us,
                volume=float(spec.music_volume if is_instant else 1.0),
                enable_ai_beats=not is_instant,
                user_beats=user_beats,
                mark_items=mark_items,
            )
        ]

    dc["tracks"] = [
        {"id": _uid(), "type": "video", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": video_segments},
    ]
    if audio_segments:
        dc["tracks"].append(
            {"id": _uid(), "type": "audio", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": audio_segments}
        )

    validation = validate_capcut_draft_integrity(dc, check_files_exist=True)
    if not validation["valid"]:
        raise RuntimeError("CapCut draft integrity validation failed: " + "; ".join(validation["errors"]))

    cover_path = draft_dir / "draft_cover.jpg"
    cover_t = spec.segments[0].source_impact_sec if spec.segments else 0.0
    _generate_cover_jpg(spec.video.path, cover_t, cover_path)

    mat_size = 0
    for p_str in (spec.video.path, spec.audio.path):
        try:
            mat_size += Path(p_str).stat().st_size
        except OSError:
            pass

    draft_materials = [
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
    ]

    reg = _write_sidecars_and_register_root(
        root_dir=root_dir,
        draft_dir=draft_dir,
        draft_id=draft_id,
        draft_name=draft_name,
        dc=dc,
        total_duration_us=spec.total_duration_us,
        draft_materials=draft_materials,
        mat_size=mat_size,
        uses_draft_info=env["uses_draft_info"],
    )

    return {
        "draft_id": draft_id,
        "draft_name": draft_name,
        "draft_dir": str(draft_dir),
        "draft_content_path": str(reg["draft_content_path"]),
        "root_meta_path": str(reg["root_meta_path"]),
        "backup_path": str(reg["backup_path"]) if reg["backup_path"] else None,
        "capcut_running": env["capcut_running"],
        "warning": env["warning"],
        "validation": validation,
    }


def _copy_and_probe_photo(src: Path, dest_dir: Path, idx: int) -> tuple[Path, int, int]:
    suffix = src.suffix if src.suffix else ".jpg"
    dest = dest_dir / f"photo_{idx:02d}{suffix}"
    shutil.copy2(src, dest)
    w, h = CAPCUT_CANVAS_W, CAPCUT_CANVAS_H
    try:
        with Image.open(dest) as im:
            w, h = im.size
    except Exception:
        pass
    return dest, max(1, int(w)), max(1, int(h))


def _trim_audio_for_capcut(
    audio_path: Path,
    materials_dir: Path,
    music_start_offset: float,
    clip_duration_sec: float,
) -> Path:
    out_wav = materials_dir / "music_trimmed.wav"
    m_start = max(0.0, float(music_start_offset))
    dur = max(0.5, float(clip_duration_sec))
    fade_in = min(0.08, dur * 0.1)
    fade_out = min(0.50, dur * 0.25)
    fade_out_st = max(0.0, dur - fade_out)

    try:
        run_ffmpeg(
            [
                "-y",
                "-ss",
                f"{m_start:.4f}",
                "-t",
                f"{dur:.4f}",
                "-i",
                str(audio_path),
                "-vn",
                "-af",
                f"afade=t=in:st=0:d={fade_in:.3f},afade=t=out:st={fade_out_st:.3f}:d={fade_out:.3f}",
                "-ar",
                "48000",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                str(out_wav),
            ],
            timeout=45,
        )
        if out_wav.is_file() and out_wav.stat().st_size > 0:
            return out_wav
    except Exception:
        pass

    fallback = materials_dir / f"music_trimmed{audio_path.suffix or '.wav'}"
    shutil.copy2(audio_path, fallback)
    return fallback


def _build_kick_lift_points(
    seg_start_us: int,
    seg_dur_us: int,
    kick_times_sec: list[float],
    lift_px: float = 5.0,
) -> list[dict[str, Any]]:
    lift_y = px_to_capcut_y(lift_px, CAPCUT_CANVAS_H)
    seg_end_us = seg_start_us + seg_dur_us
    rel_kicks = sorted(
        {
            sec_to_us_exact(k) - seg_start_us
            for k in kick_times_sec
            if seg_start_us <= sec_to_us_exact(k) < seg_end_us
        }
    )
    if not rel_kicks:
        return []

    points_by_t: dict[int, tuple[float, str]] = {0: (0.0, "linear")}
    for i, ka in enumerate(rel_kicks):
        kb = rel_kicks[i + 1] if i + 1 < len(rel_kicks) else min(seg_dur_us, ka + 360_000)
        if kb - ka < 40_000:
            continue
        peak_t = ka + min(100_000, (kb - ka) // 2)
        end_t = min(seg_dur_us, kb - 1_000) if i + 1 < len(rel_kicks) else min(seg_dur_us, kb)
        if peak_t <= ka or end_t <= peak_t:
            continue
        points_by_t[ka] = (0.0, "cubic_out")
        points_by_t[peak_t] = (lift_y, "cubic_out")
        if end_t not in points_by_t:
            points_by_t[end_t] = (0.0, "linear")

    if len(points_by_t) <= 1:
        return []
    return [
        {"time_offset": t, "value": val, "easing": easing}
        for t, (val, easing) in sorted(points_by_t.items())
    ]


def _make_effect_material_and_segment(
    slot: dict[str, Any],
    start_us: int,
    dur_us: int,
    *,
    render_index: int = 11000,
) -> tuple[dict[str, Any], dict[str, Any]]:
    mat_id = _uid()
    eff_id = str(slot.get("effect_id") or "")
    res_id = str(slot.get("resource_id") or eff_id)
    eff_mat = {
        "id": mat_id,
        "effect_id": eff_id,
        "resource_id": res_id,
        "name": str(slot.get("name") or "Free Effect"),
        "md5": str(slot.get("md5") or ""),
        "type": str(slot.get("type") or "video_effect"),
        "sub_type": 0,
        "bind_segment_id": "",
        "transparent_params": "",
        "path": str(slot.get("path") or ""),
        "value": 1.0,
        "category_id": str(slot.get("category_id") or "100000"),
        "category_name": str(slot.get("category_name") or "effects2"),
        "platform": "all",
        "apply_target_type": 2,
        "source_platform": slot.get("source_platform", 1),
        "version": "",
        "item_effect_type": 0,
        "adjust_params": list(slot.get("adjust_params") or []),
        "time_range": None,
        "formula_id": "",
        "apply_time_range": None,
        "render_index": 0,
        "track_render_index": 0,
        "common_keyframes": [],
        "request_id": "",
        "is_vip": False,
        "is_business": False,
    }
    eff_seg = {
        "id": _uid(),
        "source_timerange": None,
        "target_timerange": {"start": int(start_us), "duration": int(dur_us)},
        "render_timerange": {"start": 0, "duration": 0},
        "desc": "",
        "state": 0,
        "speed": 1.0,
        "is_loop": False,
        "is_tone_modify": False,
        "reverse": False,
        "intensifies_audio": False,
        "cartoon": False,
        "volume": 1.0,
        "last_nonzero_volume": 1.0,
        "clip": None,
        "uniform_scale": None,
        "material_id": mat_id,
        "extra_material_refs": [],
        "render_index": render_index,
        "keyframe_refs": [],
        "enable_lut": False,
        "enable_adjust": False,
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
        "common_keyframes": [],
    }
    return eff_mat, eff_seg


def inject_dual_photo_capcut_draft(
    photo_paths: list[str | Path],
    audio_path: str | Path | None = None,
    music_start_offset: float = 0.0,
    clip_duration_sec: float = 20.0,
    drop_time: float = 6.0,
    kick_times: list[float] | None = None,
    recipe: dict[str, Any] | None = None,
    captions: list[dict[str, Any]] | None = None,
    capcut_root: str | Path | None = None,
    project_name: str = "BeatCut_2Anh",
    catalog_path: str | Path | None = None,
) -> dict[str, Any]:
    """Build a 1080x1920 @ 60fps CapCut PC draft for Dual-Photo mode (Cubic-Out, Zero-VIP, UTF-16 captions)."""
    valid_sources = [Path(p) for p in (photo_paths or []) if p and Path(p).is_file()]
    if not valid_sources:
        raise FileNotFoundError("Cần ít nhất 1 file ảnh hợp lệ để xuất nháp CapCut 2 Ảnh.")

    clip_dur = max(1.0, float(clip_duration_sec))
    clip_dur_us = sec_to_us_exact(clip_dur)
    drop_sec = max(0.3, min(clip_dur - 0.3, float(drop_time)))
    drop_us = sec_to_us_exact(drop_sec)

    env = detect_capcut_environment(capcut_root)
    root_dir = Path(env["root"])
    ensure_dir(root_dir)
    template_dir = _find_template_draft_dir(root_dir)

    draft_dir = _allocate_unique_draft_dir(root_dir, project_name, "BeatCut_2Anh")
    draft_name = draft_dir.name
    draft_id = _uid()
    materials_dir = draft_dir / "materials"
    ensure_dir(materials_dir)

    copied_photos: list[tuple[Path, int, int]] = [
        _copy_and_probe_photo(src, materials_dir, idx + 1)
        for idx, src in enumerate(valid_sources)
    ]
    if len(copied_photos) == 1:
        copied_photos.append(copied_photos[0])

    trimmed_audio: Path | None = None
    if audio_path and Path(audio_path).is_file():
        trimmed_audio = _trim_audio_for_capcut(
            Path(audio_path),
            materials_dir,
            music_start_offset,
            clip_dur,
        )

    catalog = load_capcut_free_catalog(catalog_path)
    slots = catalog.get("slots") if isinstance(catalog.get("slots"), dict) else {}
    exposure_slot = slots.get("exposure_effect")
    transition_slot = slots.get("double_flash_transition")
    light_leak_slot = slots.get("light_leak_effect")

    if kick_times is None:
        normalized_kicks: list[float] = []
        t_cur = drop_sec
        while t_cur < clip_dur - 0.15:
            normalized_kicks.append(round(t_cur, 4))
            t_cur += 0.5
    else:
        normalized_kicks = sorted({round(float(k), 4) for k in kick_times if 0.0 <= float(k) <= clip_dur})

    dc = _load_base_draft_content(template_dir)
    dc["id"] = draft_id
    dc["name"] = draft_name
    dc["fps"] = 60.0
    dc["duration"] = clip_dur_us
    dc["create_time"] = int(time.time())
    dc["update_time"] = int(time.time())
    dc["canvas_config"] = {"ratio": "9:16", "width": CAPCUT_CANVAS_W, "height": CAPCUT_CANVAS_H, "background": None}

    materials = dc["materials"]
    for key in _default_materials_dict():
        materials.setdefault(key, [])

    photo_mat_ids: list[str] = []
    draft_mat_entries: list[dict[str, Any]] = []
    for p_path, pw, ph in copied_photos:
        mat_id = _uid()
        photo_mat_ids.append(mat_id)
        materials["videos"].append(_make_photo_material(p_path, pw, ph, mat_id=mat_id))
        draft_mat_entries.append(
            {
                "create_time": int(time.time()),
                "duration": 10_800_000_000,
                "extra_info": p_path.name,
                "file_Path": _capcut_path_str(p_path),
                "height": ph,
                "id": str(uuid.uuid4()),
                "import_time": int(time.time()),
                "import_time_ms": int(time.time() * 1000),
                "metetype": "photo",
                "roughcut_time_range": {"duration": -1, "start": -1},
                "sub_time_range": {"duration": -1, "start": -1},
                "type": 0,
                "width": pw,
            }
        )

    main_video_segments: list[dict[str, Any]] = []
    effect_count = 0

    # --- Photo 1 (0 -> drop_time) ---
    safe_base = 1.07
    p1_refs = _register_video_aux_refs(materials, blur_canvas=False)
    if isinstance(transition_slot, dict) and not transition_slot.get("is_vip"):
        trans_id = _uid()
        materials["transitions"].append(
            {
                "id": trans_id,
                "type": "transition",
                "name": str(transition_slot.get("name") or "Free Transition"),
                "effect_id": str(transition_slot.get("effect_id") or ""),
                "resource_id": str(transition_slot.get("resource_id") or transition_slot.get("effect_id") or ""),
                "third_resource_id": str(transition_slot.get("resource_id") or transition_slot.get("effect_id") or ""),
                "source_platform": transition_slot.get("source_platform", 1),
                "path": str(transition_slot.get("path") or ""),
                "duration": int(transition_slot.get("duration") or 500_000),
                "is_overlap": bool(transition_slot.get("is_overlap", True)),
                "platform": "all",
                "category_id": str(transition_slot.get("category_id") or "100000"),
                "category_name": str(transition_slot.get("category_name") or "effects2"),
                "request_id": "",
                "is_ai_transition": False,
                "video_path": "",
                "task_id": "",
                "is_vip": False,
                "is_business": False,
            }
        )
        p1_refs.append(trans_id)
        effect_count += 1

    drift_px_x = float((recipe or {}).get("photo1DriftPxX", 14.0))
    drift_px_y = float((recipe or {}).get("photo1DriftPxY", 14.0))
    dx = px_to_capcut_x(drift_px_x, CAPCUT_CANVAS_W)
    dy = px_to_capcut_y(drift_px_y, CAPCUT_CANVAS_H)
    t1_p1 = drop_us // 3
    t2_p1 = (2 * drop_us) // 3
    p1_kfs = build_common_keyframes(
        {
            "UNIFORM_SCALE": [
                {"time_offset": 0, "value": safe_base, "easing": "linear"},
                {"time_offset": drop_us, "value": safe_base, "easing": "linear"},
            ],
            "KFTypePositionX": [
                {"time_offset": 0, "value": 0.0, "easing": "cubic_out"},
                {"time_offset": t1_p1, "value": dx, "easing": "cubic_out"},
                {"time_offset": t2_p1, "value": round(-dx * 0.6, 5), "easing": "cubic_out"},
                {"time_offset": drop_us, "value": 0.0, "easing": "linear"},
            ],
            "KFTypePositionY": [
                {"time_offset": 0, "value": 0.0, "easing": "cubic_out"},
                {"time_offset": t1_p1, "value": round(-dy * 0.5, 5), "easing": "cubic_out"},
                {"time_offset": t2_p1, "value": dy, "easing": "cubic_out"},
                {"time_offset": drop_us, "value": 0.0, "easing": "linear"},
            ],
        },
        seg_duration_us=drop_us,
    )

    main_video_segments.append(
        {
            "id": _uid(),
            "source_timerange": {"start": 0, "duration": drop_us},
            "target_timerange": {"start": 0, "duration": drop_us},
            "render_timerange": {"start": 0, "duration": 0},
            "desc": "Photo 1 (Intro)",
            "state": 0,
            "speed": 1.0,
            "is_loop": False,
            "is_tone_modify": False,
            "reverse": False,
            "intensifies_audio": False,
            "cartoon": False,
            "volume": 1.0,
            "last_nonzero_volume": 1.0,
            "clip": {
                "scale": {"x": safe_base, "y": safe_base},
                "rotation": 0.0,
                "rotation3d": [],
                "transform": {"x": 0.0, "y": 0.0},
                "flip": {"vertical": False, "horizontal": False},
                "alpha": 1.0,
            },
            "uniform_scale": {"on": True, "value": safe_base},
            "material_id": photo_mat_ids[0],
            "extra_material_refs": p1_refs,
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
            "common_keyframes": p1_kfs,
        }
    )

    # --- Photo 2+ (drop_time -> clip_duration_sec) ---
    tail_ids = photo_mat_ids[1:]
    tail_count = len(tail_ids)
    tail_total_us = clip_dur_us - drop_us
    seg_span_us = tail_total_us // tail_count

    for idx_t, mat_id in enumerate(tail_ids):
        seg_start_us = drop_us + idx_t * seg_span_us
        seg_end_us = clip_dur_us if idx_t == tail_count - 1 else (seg_start_us + seg_span_us)
        seg_dur_us = seg_end_us - seg_start_us
        half_us = seg_dur_us // 2

        kf_spec: dict[str, list[dict[str, Any]]] = {
            "UNIFORM_SCALE": [
                {"time_offset": 0, "value": round(1.10 * safe_base, 6), "easing": "cubic_out"},
                {"time_offset": half_us, "value": round(1.05 * safe_base, 6), "easing": "cubic_out"},
                {"time_offset": seg_dur_us, "value": round(1.00 * safe_base, 6), "easing": "linear"},
            ],
            "KFTypeRotation": [
                {"time_offset": 0, "value": 2.0, "easing": "cubic_out"},
                {"time_offset": half_us, "value": 0.0, "easing": "cubic_out"},
                {"time_offset": seg_dur_us, "value": -2.0, "easing": "linear"},
            ],
        }
        kick_lift_pts = _build_kick_lift_points(seg_start_us, seg_dur_us, normalized_kicks, lift_px=5.0)
        if kick_lift_pts:
            kf_spec["KFTypePositionY"] = kick_lift_pts

        seg_kfs = build_common_keyframes(kf_spec, seg_duration_us=seg_dur_us)
        seg_refs = _register_video_aux_refs(materials, blur_canvas=False)
        main_video_segments.append(
            {
                "id": _uid(),
                "source_timerange": {"start": 0, "duration": seg_dur_us},
                "target_timerange": {"start": seg_start_us, "duration": seg_dur_us},
                "render_timerange": {"start": 0, "duration": 0},
                "desc": f"Photo {idx_t + 2} (Drop)",
                "state": 0,
                "speed": 1.0,
                "is_loop": False,
                "is_tone_modify": False,
                "reverse": False,
                "intensifies_audio": False,
                "cartoon": False,
                "volume": 1.0,
                "last_nonzero_volume": 1.0,
                "clip": {
                    "scale": {"x": round(1.10 * safe_base, 6), "y": round(1.10 * safe_base, 6)},
                    "rotation": 2.0,
                    "rotation3d": [],
                    "transform": {"x": 0.0, "y": 0.0},
                    "flip": {"vertical": False, "horizontal": False},
                    "alpha": 1.0,
                },
                "uniform_scale": {"on": True, "value": round(1.10 * safe_base, 6)},
                "material_id": mat_id,
                "extra_material_refs": seg_refs,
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
                "common_keyframes": seg_kfs,
            }
        )

    dc["tracks"] = [
        {"id": _uid(), "type": "video", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": main_video_segments},
    ]

    # --- Zero-VIP Kick Overlay / Exposure Track ---
    kick_intervals: list[tuple[int, int]] = []
    if len(normalized_kicks) >= 2:
        for i in range(len(normalized_kicks) - 1):
            ka_us = sec_to_us_exact(normalized_kicks[i])
            kb_us = sec_to_us_exact(normalized_kicks[i + 1])
            if kb_us > ka_us:
                kick_intervals.append((ka_us, kb_us))
    elif len(normalized_kicks) == 1:
        ka_us = sec_to_us_exact(normalized_kicks[0])
        kb_us = min(clip_dur_us, ka_us + 500_000)
        if kb_us > ka_us:
            kick_intervals.append((ka_us, kb_us))

    overlay_count = 0
    if kick_intervals:
        if isinstance(exposure_slot, dict) and not exposure_slot.get("is_vip"):
            eff_segments: list[dict[str, Any]] = []
            for ka_us, kb_us in kick_intervals:
                eff_mat, eff_seg = _make_effect_material_and_segment(exposure_slot, ka_us, kb_us - ka_us, render_index=11000)
                materials["video_effects"].append(eff_mat)
                eff_segments.append(eff_seg)
                effect_count += 1
            dc["tracks"].append(
                {"id": _uid(), "type": "effect", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": eff_segments}
            )
        else:
            black_png = materials_dir / "black_flash_overlay.png"
            Image.new("RGBA", (CAPCUT_CANVAS_W, CAPCUT_CANVAS_H), (0, 0, 0, 255)).save(black_png, format="PNG")
            black_mat_id = _uid()
            materials["videos"].append(_make_photo_material(black_png, CAPCUT_CANVAS_W, CAPCUT_CANVAS_H, mat_id=black_mat_id))

            overlay_segments: list[dict[str, Any]] = []
            for ka_us, kb_us in kick_intervals:
                ov_dur_us = kb_us - ka_us
                ov_refs = _register_video_aux_refs(materials, blur_canvas=False)
                ov_kfs = build_common_keyframes(
                    {
                        "KFTypeAlpha": [
                            {"time_offset": 0, "value": 0.24, "easing": "cubic_out"},
                            {"time_offset": ov_dur_us, "value": 0.0, "easing": "linear"},
                        ]
                    },
                    seg_duration_us=ov_dur_us,
                )
                overlay_segments.append(
                    {
                        "id": _uid(),
                        "source_timerange": {"start": 0, "duration": ov_dur_us},
                        "target_timerange": {"start": ka_us, "duration": ov_dur_us},
                        "render_timerange": {"start": 0, "duration": 0},
                        "desc": "Black Flash Exposure Overlay",
                        "state": 0,
                        "speed": 1.0,
                        "is_loop": False,
                        "is_tone_modify": False,
                        "reverse": False,
                        "intensifies_audio": False,
                        "cartoon": False,
                        "volume": 1.0,
                        "last_nonzero_volume": 1.0,
                        "clip": {
                            "scale": {"x": 1.0, "y": 1.0},
                            "rotation": 0.0,
                            "rotation3d": [],
                            "transform": {"x": 0.0, "y": 0.0},
                            "flip": {"vertical": False, "horizontal": False},
                            "alpha": 0.24,
                        },
                        "uniform_scale": {"on": True, "value": 1.0},
                        "material_id": black_mat_id,
                        "extra_material_refs": ov_refs,
                        "render_index": 1,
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
                        "common_keyframes": ov_kfs,
                    }
                )
                overlay_count += 1

            dc["tracks"].append(
                {"id": _uid(), "type": "video", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": overlay_segments}
            )

    if isinstance(light_leak_slot, dict) and not light_leak_slot.get("is_vip") and drop_us > 0:
        leak_mat, leak_seg = _make_effect_material_and_segment(light_leak_slot, 0, drop_us, render_index=11002)
        materials["video_effects"].append(leak_mat)
        dc["tracks"].append(
            {"id": _uid(), "type": "effect", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": [leak_seg]}
        )
        effect_count += 1

    # --- Audio Track ---
    if trimmed_audio is not None and trimmed_audio.is_file():
        kick_us_list = [sec_to_us_exact(k) for k in normalized_kicks]
        mark_items = [
            {
                "id": _uid(),
                "time_range": {"start": drop_us, "duration": 0},
                "color": "#ff3b5c",
                "title": "DROP",
            }
        ]
        for idx_k, k_us in enumerate(kick_us_list):
            mark_items.append(
                {
                    "id": _uid(),
                    "time_range": {"start": k_us, "duration": 0},
                    "color": "#f5c542",
                    "title": f"KICK #{idx_k + 1}",
                }
            )
        audio_seg = _make_audio_track_segment(
            materials,
            trimmed_audio,
            audio_dur_us=clip_dur_us,
            source_start_us=0,
            source_dur_us=clip_dur_us,
            target_dur_us=clip_dur_us,
            fade_in_us=80_000,
            fade_out_us=500_000,
            volume=1.0,
            enable_ai_beats=True,
            user_beats=kick_us_list,
            mark_items=mark_items,
        )
        dc["tracks"].append(
            {"id": _uid(), "type": "audio", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": [audio_seg]}
        )

    # --- Text Track ---
    text_segments: list[dict[str, Any]] = []
    if captions:
        transform_y = float(catalog.get("sample_transform_y", -0.44)) if isinstance(catalog, dict) else -0.44
        text_mats, text_segments = build_text_materials(
            captions,
            clip_duration_sec=clip_dur,
            transform_y=transform_y,
        )
        if text_mats and text_segments:
            materials["texts"].extend(text_mats)
            dc["tracks"].append(
                {"id": _uid(), "type": "text", "attribute": 0, "flag": 0, "is_default_name": True, "name": "", "segments": text_segments}
            )

    validation = validate_capcut_draft_integrity(dc, check_files_exist=True)
    if not validation["valid"]:
        raise RuntimeError("CapCut dual-photo draft integrity validation failed: " + "; ".join(validation["errors"]))

    _generate_photo_cover_jpg(copied_photos[0][0], draft_dir / "draft_cover.jpg")

    mat_size = 0
    for item_p in [p for p, _, _ in copied_photos] + ([trimmed_audio] if trimmed_audio else []):
        try:
            mat_size += Path(item_p).stat().st_size
        except OSError:
            pass

    reg = _write_sidecars_and_register_root(
        root_dir=root_dir,
        draft_dir=draft_dir,
        draft_id=draft_id,
        draft_name=draft_name,
        dc=dc,
        total_duration_us=clip_dur_us,
        draft_materials=[{"type": 0, "value": draft_mat_entries}],
        mat_size=mat_size,
        uses_draft_info=env["uses_draft_info"],
    )

    keyframe_count = sum(
        len(kf.get("keyframe_list") or [])
        for track in dc["tracks"]
        for seg in track.get("segments") or []
        for kf in seg.get("common_keyframes") or []
    )

    return {
        "draft_id": draft_id,
        "draft_name": draft_name,
        "draft_dir": str(draft_dir),
        "draft_content_path": str(reg["draft_content_path"]),
        "root_meta_path": str(reg["root_meta_path"]),
        "backup_path": str(reg["backup_path"]) if reg["backup_path"] else None,
        "capcut_running": env["capcut_running"],
        "warning": env["warning"],
        "stats": {
            "keyframe_count": keyframe_count,
            "effect_count": effect_count,
            "overlay_count": overlay_count,
            "caption_count": len(text_segments),
            "free_only": True,
        },
        "validation": validation,
    }
