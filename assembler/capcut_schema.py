"""CapCut PC International draft schema, Cubic-Out keyframes, UTF-16 captions, template harvest, and integrity validator."""

from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path
from typing import Any

import psutil

from bootstrap.safe_fs import PROJECT_ROOT, atomic_write_json

CAPCUT_CANVAS_W = 1080
CAPCUT_CANVAS_H = 1920
DEFAULT_FREE_CATALOG_PATH = PROJECT_ROOT / "presets" / "capcut_free_catalog.json"

ALLOWED_KEYFRAME_PROPERTIES = frozenset(
    {
        "KFTypePositionX",
        "KFTypePositionY",
        "KFTypeRotation",
        "UNIFORM_SCALE",
        "KFTypeScaleX",
        "KFTypeScaleY",
        "KFTypeAlpha",
        "KFTypeVolume",
    }
)


def _uid() -> str:
    return str(uuid.uuid4()).upper()


def detect_capcut_draft_root(override_root: str | Path | None = None) -> Path:
    """Resolve `%LOCALAPPDATA%\\CapCut\\User Data\\Projects\\com.lveditor.draft`."""
    if override_root is not None:
        return Path(override_root)
    env_override = os.environ.get("BEATCUT_CAPCUT_ROOT")
    if env_override:
        return Path(env_override)
    local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(local_app) / "CapCut" / "User Data" / "Projects" / "com.lveditor.draft"


def detect_capcut_exe() -> Path | None:
    """Locate `CapCut.exe` under `%LOCALAPPDATA%\\CapCut\\Apps\\CapCut.exe`."""
    local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    candidate = Path(local_app) / "CapCut" / "Apps" / "CapCut.exe"
    return candidate if candidate.is_file() else None


def check_draft_json_health(path_or_dir: str | Path) -> dict[str, Any]:
    """Inspect `draft_content.json` safely without modifying it or crashing on JianYing 6.0+ encrypted files."""
    p = Path(path_or_dir)
    if p.is_dir():
        target = p / "draft_content.json"
    elif p.is_file() or p.suffix.lower() == ".json":
        target = p
    else:
        target = p / "draft_content.json"

    if not target.is_file():
        return {
            "status": "missing",
            "encrypted": False,
            "detail": f"Không tìm thấy {target.name}.",
            "path": str(target),
        }

    try:
        raw = target.read_bytes()
    except OSError as exc:
        return {
            "status": "corrupted",
            "encrypted": False,
            "detail": f"Không thể đọc file: {exc}",
            "path": str(target),
        }

    if raw.startswith(b"\xef\xbb\xbf"):
        raw = raw[3:]
    stripped = raw.lstrip()

    if not stripped or stripped[:1] != b"{":
        return {
            "status": "encrypted",
            "encrypted": True,
            "detail": "File bị mã hóa (JianYing 6.0+ hoặc nhị phân) — bỏ qua an toàn.",
            "path": str(target),
        }

    try:
        parsed = json.loads(stripped.decode("utf-8"))
    except Exception as exc:
        return {
            "status": "corrupted",
            "encrypted": False,
            "detail": f"JSON lỗi cú pháp hoặc không hợp lệ: {exc}",
            "path": str(target),
        }

    if not isinstance(parsed, dict):
        return {
            "status": "corrupted",
            "encrypted": False,
            "detail": "Cấu trúc gốc draft_content.json không phải JSON object.",
            "path": str(target),
        }

    return {
        "status": "ok",
        "encrypted": False,
        "data": parsed,
        "path": str(target),
    }


def _is_capcut_process_running() -> bool:
    try:
        for proc in psutil.process_iter(["name"]):
            try:
                name = (proc.info.get("name") or "").strip().lower()
                if name == "capcut.exe":
                    return True
            except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                continue
    except Exception:
        return False
    return False


def detect_capcut_environment(override_root: str | Path | None = None) -> dict[str, Any]:
    """Detect CapCut PC draft directory, running process status, `draft_info.json` usage, and subfolder health."""
    root_dir = detect_capcut_draft_root(override_root)
    capcut_running = _is_capcut_process_running()
    warning = (
        "CapCut PC (CapCut.exe) đang chạy — nên đóng hoặc mở lại CapCut sau khi xuất để tránh cơ chế autosave ghi đè nháp."
        if capcut_running
        else ""
    )
    exe = detect_capcut_exe()
    uses_draft_info = False
    draft_folders: list[dict[str, Any]] = []

    if root_dir.is_dir():
        try:
            entries = sorted(root_dir.iterdir(), key=lambda e: e.name.lower())
        except OSError:
            entries = []
        for entry in entries:
            if not entry.is_dir() or entry.name.startswith("."):
                continue
            has_draft_info = (entry / "draft_info.json").is_file()
            if has_draft_info:
                uses_draft_info = True
            health = check_draft_json_health(entry)
            health_summary: dict[str, Any] = {
                "status": health["status"],
                "encrypted": health["encrypted"],
            }
            if "detail" in health:
                health_summary["detail"] = health["detail"]
            draft_folders.append(
                {
                    "name": entry.name,
                    "path": str(entry),
                    "has_draft_info": has_draft_info,
                    "health": health_summary,
                }
            )

    return {
        "root": str(root_dir),
        "root_exists": root_dir.is_dir(),
        "exe_path": str(exe) if exe else None,
        "capcut_running": capcut_running,
        "warning": warning,
        "uses_draft_info": uses_draft_info,
        "draft_folders": draft_folders,
    }


def _is_free_material(item: Any) -> bool:
    return isinstance(item, dict) and not bool(item.get("is_vip", False)) and not bool(item.get("is_business", False))


def _pick_semantic_slot(items: list[dict[str, Any]], keywords: tuple[str, ...]) -> dict[str, Any] | None:
    for kw in keywords:
        kw_low = kw.lower()
        for item in items:
            name_low = str(item.get("name") or "").lower()
            if kw_low in name_low:
                return dict(item)
    return dict(items[0]) if items else None


def inspect_local_capcut_template(
    template_draft_path: str | Path,
    *,
    catalog_out_path: str | Path | None = None,
) -> dict[str, Any]:
    """Harvest free (non-VIP) effects, transitions, and text conventions from a local CapCut draft."""
    health = check_draft_json_health(template_draft_path)
    if health["status"] != "ok":
        return {
            "status": health["status"],
            "encrypted": health["encrypted"],
            "detail": health.get("detail", ""),
            "catalog": {},
        }

    dc: dict[str, Any] = health["data"]
    materials = dc.get("materials") if isinstance(dc.get("materials"), dict) else {}

    free_effects: list[dict[str, Any]] = []
    seen_eff_keys: set[tuple[str, str, str]] = set()
    for bucket, default_type in (("video_effects", "video_effect"), ("effects", "effect")):
        raw_list = materials.get(bucket)
        if not isinstance(raw_list, list):
            continue
        for item in raw_list:
            if not _is_free_material(item):
                continue
            eff_id = str(item.get("effect_id") or "")
            res_id = str(item.get("resource_id") or eff_id)
            name = str(item.get("name") or "")
            dedup_key = (eff_id, res_id, name)
            if dedup_key in seen_eff_keys:
                continue
            seen_eff_keys.add(dedup_key)
            free_effects.append(
                {
                    "effect_id": eff_id,
                    "resource_id": res_id,
                    "name": name,
                    "md5": str(item.get("md5") or ""),
                    "adjust_params": list(item.get("adjust_params") or []) if isinstance(item.get("adjust_params"), list) else [],
                    "type": str(item.get("type") or default_type),
                    "path": str(item.get("path") or ""),
                    "category_id": str(item.get("category_id") or ""),
                    "category_name": str(item.get("category_name") or ""),
                    "source_platform": item.get("source_platform", 1),
                    "is_vip": False,
                }
            )

    free_transitions: list[dict[str, Any]] = []
    raw_transitions = materials.get("transitions")
    if isinstance(raw_transitions, list):
        for item in raw_transitions:
            if not _is_free_material(item):
                continue
            free_transitions.append(
                {
                    "effect_id": str(item.get("effect_id") or ""),
                    "resource_id": str(item.get("resource_id") or item.get("effect_id") or ""),
                    "name": str(item.get("name") or ""),
                    "md5": str(item.get("md5") or ""),
                    "duration": int(item.get("duration") or 500_000),
                    "path": str(item.get("path") or ""),
                    "is_overlap": bool(item.get("is_overlap", True)),
                    "category_id": str(item.get("category_id") or ""),
                    "category_name": str(item.get("category_name") or ""),
                    "source_platform": item.get("source_platform", 1),
                    "is_vip": False,
                }
            )

    exposure_slot = _pick_semantic_slot(
        free_effects,
        ("exposure", "phơi sáng", "vignette", "viền mờ", "flash", "brightness", "fade"),
    )
    light_leak_slot = _pick_semantic_slot(
        free_effects,
        ("light leak", "leak", "cháy phim", "warm", "film", "burn", "flare", "retro"),
    )
    double_flash_slot = _pick_semantic_slot(
        free_transitions,
        ("double flash", "nháy đúp", "flash", "nháy", "blink", "glitch", "mix", "dissolve"),
    )

    sample_transform_y = -0.44
    raw_texts = materials.get("texts")
    sample_text_present = isinstance(raw_texts, list) and len(raw_texts) > 0
    if sample_text_present:
        for track in dc.get("tracks") or []:
            if isinstance(track, dict) and track.get("type") == "text":
                for seg in track.get("segments") or []:
                    clip = seg.get("clip") if isinstance(seg, dict) else None
                    xform = clip.get("transform") if isinstance(clip, dict) else None
                    if isinstance(xform, dict) and isinstance(xform.get("y"), (int, float)):
                        y_val = float(xform["y"])
                        if -1.0 <= y_val <= 1.0:
                            sample_transform_y = round(y_val, 5)
                            break
                break

    catalog: dict[str, Any] = {
        "schema_version": 1,
        "source_draft": str(Path(template_draft_path)),
        "harvested_at": int(time.time()),
        "text_offset_mode": "utf16",
        "sample_transform_y": sample_transform_y,
        "free_effects": free_effects,
        "free_transitions": free_transitions,
        "slots": {
            "exposure_effect": exposure_slot,
            "double_flash_transition": double_flash_slot,
            "light_leak_effect": light_leak_slot,
        },
    }

    out_p = Path(catalog_out_path) if catalog_out_path is not None else DEFAULT_FREE_CATALOG_PATH
    try:
        atomic_write_json(out_p, catalog)
    except OSError:
        pass

    return {
        "status": "ok",
        "encrypted": False,
        "catalog": catalog,
        "catalog_path": str(out_p),
        "free_effects_count": len(free_effects),
        "free_transitions_count": len(free_transitions),
    }


def load_capcut_free_catalog(catalog_path: str | Path | None = None) -> dict[str, Any]:
    """Load harvested free catalog and defensively strip any `is_vip == True` or `is_business == True` items."""
    target = Path(catalog_path) if catalog_path is not None else DEFAULT_FREE_CATALOG_PATH
    if not target.is_file():
        return {}
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if not isinstance(raw, dict):
        return {}

    raw["free_effects"] = [item for item in (raw.get("free_effects") or []) if _is_free_material(item)]
    raw["free_transitions"] = [item for item in (raw.get("free_transitions") or []) if _is_free_material(item)]

    slots = raw.get("slots")
    if isinstance(slots, dict):
        cleaned_slots: dict[str, Any] = {}
        for k, v in slots.items():
            cleaned_slots[k] = v if _is_free_material(v) else None
        raw["slots"] = cleaned_slots
    return raw


def px_to_capcut_x(px: float, canvas_w: int = CAPCUT_CANVAS_W) -> float:
    """Convert pixel X delta on canvas to CapCut half-width normalized coordinate."""
    return round(float(px) / (float(canvas_w) / 2.0), 5)


def px_to_capcut_y(px: float, canvas_h: int = CAPCUT_CANVAS_H) -> float:
    """Convert pixel Y delta on canvas to CapCut half-height normalized coordinate."""
    return round(float(px) / (float(canvas_h) / 2.0), 5)


def sec_to_us_exact(sec: float) -> int:
    """Convert seconds to non-negative integer microseconds."""
    return max(0, int(round(float(sec) * 1_000_000)))


def build_common_keyframes(
    tracks_spec: dict[str, list[dict[str, Any]]],
    *,
    seg_duration_us: int | None = None,
) -> list[dict[str, Any]]:
    """Build CapCut `common_keyframes` with exact Bezier Cubic-Out (`Ra chậm dần`) curves."""
    if not tracks_spec:
        return []

    props = set(tracks_spec.keys())
    unknown = props - ALLOWED_KEYFRAME_PROPERTIES
    if unknown:
        raise ValueError(f"Unsupported CapCut keyframe property_type(s): {sorted(unknown)}")

    if "UNIFORM_SCALE" in props and ("KFTypeScaleX" in props or "KFTypeScaleY" in props):
        raise ValueError("Cannot declare UNIFORM_SCALE simultaneously with KFTypeScaleX or KFTypeScaleY.")

    max_us = max(0, int(seg_duration_us)) if seg_duration_us is not None else None
    result: list[dict[str, Any]] = []

    for prop, raw_points in tracks_spec.items():
        if not raw_points:
            continue

        normalized: list[tuple[int, float, str]] = []
        for idx, spec in enumerate(raw_points):
            if "time_offset" in spec:
                t_us = int(spec["time_offset"])
            elif "time_offset_us" in spec:
                t_us = int(spec["time_offset_us"])
            elif "time_us" in spec:
                t_us = int(spec["time_us"])
            elif "time_sec" in spec:
                t_us = sec_to_us_exact(float(spec["time_sec"]))
            else:
                raise ValueError(f"Keyframe point {idx} for {prop} missing time_offset/time_us/time_sec.")

            t_us = max(0, t_us)
            if max_us is not None:
                t_us = min(max_us, t_us)

            if "value" in spec:
                val = float(spec["value"])
            elif "values" in spec and spec["values"]:
                val = float(spec["values"][0])
            else:
                raise ValueError(f"Keyframe point {idx} for {prop} missing value.")

            easing = str(spec.get("easing") or "linear").strip().lower()
            normalized.append((t_us, val, easing))

        normalized.sort(key=lambda item: item[0])

        pts: list[dict[str, Any]] = [
            {
                "id": _uid(),
                "curveType": "Line",
                "time_offset": t_us,
                "left_control": {"x": 0.0, "y": 0.0},
                "right_control": {"x": 0.0, "y": 0.0},
                "values": [float(val)],
                "string_value": "",
                "graphID": "",
            }
            for t_us, val, _ in normalized
        ]

        for i in range(len(pts) - 1):
            if normalized[i][2] == "cubic_out":
                from_val = pts[i]["values"][0]
                to_val = pts[i + 1]["values"][0]
                delta = float(to_val) - float(from_val)
                pts[i]["curveType"] = "Bezier"
                pts[i]["right_control"] = {"x": 0.33, "y": round(0.94 * delta, 6)}
                pts[i + 1]["left_control"] = {"x": -0.33, "y": 0.0}

        result.append(
            {
                "id": _uid(),
                "material_id": "",
                "property_type": prop,
                "keyframe_list": pts,
            }
        )

    return result


def utf16_len(text: str) -> int:
    """Return length of string in UTF-16 code units (used by CapCut `styles[].range`)."""
    return len(text.encode("utf-16-le")) // 2


def _default_windows_font_path() -> str:
    for cand in (r"C:/Windows/Fonts/segoeui.ttf", r"C:/Windows/Fonts/arial.ttf", r"C:/Windows/Fonts/times.ttf"):
        if Path(cand).is_file():
            return cand
    return "C:/Windows/Fonts/arial.ttf"


def build_text_materials(
    captions: list[dict[str, Any]],
    *,
    clip_duration_sec: float = 20.0,
    transform_y: float = -0.44,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Build CapCut `materials.texts[]` and `text` track segments with exact UTF-16 `styles[].range`."""
    text_materials: list[dict[str, Any]] = []
    text_segments: list[dict[str, Any]] = []
    clip_dur_us = sec_to_us_exact(max(0.1, float(clip_duration_sec)))
    font_path = _default_windows_font_path()
    prev_end_us = 0

    for cap in captions or []:
        if not isinstance(cap, dict):
            continue
        l1 = str(cap.get("line1") or cap.get("text") or "").strip()
        l2_raw = str(cap.get("line2") or "").strip()
        if not l1 and not l2_raw:
            continue

        if l2_raw:
            if l2_raw.startswith("~") and l2_raw.endswith("~"):
                l2 = l2_raw
            else:
                l2 = f"~ {l2_raw} ~"
            full_text = f"{l1}\n{l2}" if l1 else l2
        else:
            l2 = ""
            full_text = l1

        start_raw = cap.get("start", cap.get("start_sec", 0.0))
        end_raw = cap.get("end", cap.get("end_sec", clip_duration_sec))
        start_us = max(prev_end_us, min(clip_dur_us, sec_to_us_exact(float(start_raw))))
        end_us = max(0, min(clip_dur_us, sec_to_us_exact(float(end_raw))))
        if end_us <= start_us:
            continue
        dur_us = end_us - start_us
        prev_end_us = end_us

        font_size = float(cap.get("font_size") or 5.0)
        u1 = utf16_len(l1)
        u2 = utf16_len(l2)

        def _make_style(rng_start: int, rng_end: int, size_val: float) -> dict[str, Any]:
            return {
                "fill": {"content": {"render_type": "solid", "solid": {"color": [1.0, 1.0, 1.0]}}},
                "font": {"path": font_path, "id": ""},
                "strokes": [
                    {
                        "content": {"render_type": "solid", "solid": {"color": [0.0, 0.0, 0.0]}},
                        "width": 0.06,
                        "mode": 0,
                    }
                ],
                "size": size_val,
                "bold": True,
                "useLetterColor": True,
                "range": [rng_start, rng_end],
            }

        if l1 and l2:
            styles = [
                _make_style(0, u1, font_size),
                _make_style(u1 + 1, u1 + 1 + u2, round(font_size * 0.88, 2)),
            ]
        else:
            styles = [_make_style(0, utf16_len(full_text), font_size)]

        content_json = json.dumps({"text": full_text, "styles": styles}, ensure_ascii=False)
        mat_id = _uid()

        text_materials.append(
            {
                "id": mat_id,
                "name": "",
                "type": "text",
                "content": content_json,
                "base_content": "",
                "words": {"start_time": [], "end_time": [], "text": []},
                "current_words": {"start_time": [], "end_time": [], "text": []},
                "global_alpha": 1.0,
                "layer_weight": 1,
                "letter_spacing": 0.0,
                "line_spacing": 0.02,
                "has_shadow": False,
                "shadow_color": "",
                "shadow_alpha": 0.9,
                "shadow_smoothing": 0.45,
                "shadow_distance": 5.0,
                "shadow_angle": -45.0,
                "border_alpha": 1.0,
                "border_color": "#000000",
                "border_width": 0.08,
                "border_mode": 0,
                "text_color": "#ffffff",
                "text_alpha": 1.0,
                "font_name": "",
                "font_title": "none",
                "font_size": font_size,
                "font_path": font_path,
                "font_id": "",
                "font_resource_id": "",
                "initial_scale": 1.0,
                "font_url": "",
                "typesetting": 0,
                "alignment": 1,
                "text_alignment": 1,
                "line_feed": 1,
                "use_effect_default_color": True,
                "is_rich_text": False,
                "check_flag": 15,
                "text_size": 30,
                "is_vip": False,
                "is_business": False,
                "line_max_width": 0.82,
                "multi_language_current": "none",
                "adjust_params": [],
            }
        )

        text_segments.append(
            {
                "id": _uid(),
                "source_timerange": None,
                "target_timerange": {"start": start_us, "duration": dur_us},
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
                "clip": {
                    "scale": {"x": 1.0, "y": 1.0},
                    "rotation": 0.0,
                    "rotation3d": [],
                    "transform": {"x": 0.0, "y": float(transform_y)},
                    "flip": {"vertical": False, "horizontal": False},
                    "alpha": 1.0,
                },
                "uniform_scale": {"on": True, "value": 1.0},
                "material_id": mat_id,
                "extra_material_refs": [],
                "render_index": 14000,
                "keyframe_refs": [],
                "enable_lut": False,
                "enable_adjust": False,
                "enable_hsl": False,
                "visible": True,
                "group_id": "",
                "enable_color_curves": True,
                "enable_hsl_curves": True,
                "track_render_index": 2,
                "enable_color_wheels": True,
                "track_attribute": 0,
                "is_placeholder": False,
                "template_id": "",
                "enable_smart_color_adjust": False,
                "template_scene": "default",
                "common_keyframes": [],
            }
        )

    return text_materials, text_segments


def validate_capcut_draft_integrity(
    draft_content: dict[str, Any],
    *,
    check_files_exist: bool = True,
) -> dict[str, Any]:
    """Cross-check CapCut `draft_content.json` for zero-VIP, UUID integrity, timeline bounds, and media files."""
    errors: list[str] = []
    warnings: list[str] = []

    if not isinstance(draft_content, dict):
        return {"valid": False, "errors": ["draft_content phải là JSON object."], "warnings": warnings}

    materials = draft_content.get("materials")
    tracks = draft_content.get("tracks")
    duration = draft_content.get("duration")

    if not isinstance(materials, dict):
        errors.append("Thiếu hoặc sai định dạng top-level `materials`.")
        materials = {}
    if not isinstance(tracks, list):
        errors.append("Thiếu hoặc sai định dạng top-level `tracks`.")
        tracks = []
    if not isinstance(duration, (int, float)) or isinstance(duration, bool) or int(duration) <= 0:
        errors.append(f"Top-level `duration` phải > 0 (hiện tại: {duration!r}).")

    mat_ids: set[str] = set()
    for bucket, items in materials.items():
        if not isinstance(items, list):
            continue
        for idx, item in enumerate(items):
            if not isinstance(item, dict):
                continue
            item_id = item.get("id")
            if isinstance(item_id, str) and item_id:
                mat_ids.add(item_id)
            if item.get("is_vip") is True:
                errors.append(f"Phát hiện material có is_vip=True tại materials.{bucket}[{idx}] (id={item_id!r}).")
            if item.get("is_business") is True:
                warnings.append(f"Material tại materials.{bucket}[{idx}] có is_business=True.")

    for idx, txt_item in enumerate(materials.get("texts") or []):
        if not isinstance(txt_item, dict):
            continue
        raw_content = txt_item.get("content")
        if not isinstance(raw_content, str):
            errors.append(f"materials.texts[{idx}].content không phải chuỗi JSON.")
            continue
        try:
            parsed_content = json.loads(raw_content)
        except Exception as exc:
            errors.append(f"materials.texts[{idx}].content không parse được JSON: {exc}")
            continue
        txt_str = parsed_content.get("text", "")
        u_len = utf16_len(txt_str) if isinstance(txt_str, str) else 0
        for s_idx, st in enumerate(parsed_content.get("styles") or []):
            rng = st.get("range") if isinstance(st, dict) else None
            if not isinstance(rng, list) or len(rng) != 2 or rng[0] < 0 or rng[1] < rng[0] or rng[1] > u_len:
                errors.append(
                    f"materials.texts[{idx}].styles[{s_idx}].range={rng!r} vượt ngoài độ dài UTF-16 ({u_len})."
                )

    if check_files_exist:
        for bucket in ("videos", "audios"):
            for idx, item in enumerate(materials.get(bucket) or []):
                if not isinstance(item, dict):
                    continue
                p_str = str(item.get("path") or "")
                if not p_str or not Path(p_str).is_file():
                    errors.append(f"File media không tồn tại trên đĩa tại materials.{bucket}[{idx}]: {p_str!r}")

    main_video_checked = False
    for t_idx, track in enumerate(tracks):
        if not isinstance(track, dict):
            errors.append(f"tracks[{t_idx}] không phải object.")
            continue
        segments = track.get("segments")
        if not isinstance(segments, list):
            errors.append(f"tracks[{t_idx}].segments không phải list.")
            continue

        is_main_track = (t_idx == 0) or (track.get("type") == "video" and not main_video_checked)
        if track.get("type") == "video" and not main_video_checked:
            main_video_checked = True

        main_intervals: list[tuple[int, int, int]] = []
        for s_idx, seg in enumerate(segments):
            if not isinstance(seg, dict):
                errors.append(f"tracks[{t_idx}].segments[{s_idx}] không phải object.")
                continue

            mat_id = seg.get("material_id")
            if not mat_id or mat_id not in mat_ids:
                errors.append(f"tracks[{t_idx}].segments[{s_idx}].material_id={mat_id!r} không tồn tại trong materials.*.")

            for ref_id in seg.get("extra_material_refs") or []:
                if ref_id not in mat_ids:
                    errors.append(f"tracks[{t_idx}].segments[{s_idx}] có extra_material_ref mồ côi: {ref_id!r}.")

            tr = seg.get("target_timerange")
            if not isinstance(tr, dict):
                errors.append(f"tracks[{t_idx}].segments[{s_idx}] thiếu target_timerange.")
                continue
            seg_start = tr.get("start")
            seg_dur = tr.get("duration")
            if not isinstance(seg_start, int) or seg_start < 0:
                errors.append(f"tracks[{t_idx}].segments[{s_idx}].target_timerange.start không hợp lệ: {seg_start!r}.")
                continue
            if not isinstance(seg_dur, int) or seg_dur <= 0:
                errors.append(f"tracks[{t_idx}].segments[{s_idx}].target_timerange.duration phải > 0: {seg_dur!r}.")
                continue

            if is_main_track:
                main_intervals.append((seg_start, seg_start + seg_dur, s_idx))

            kfs = seg.get("common_keyframes") or []
            props_seen: set[str] = set()
            for kf_idx, kf in enumerate(kfs):
                if not isinstance(kf, dict):
                    continue
                prop = str(kf.get("property_type") or "")
                props_seen.add(prop)
                for pt_idx, pt in enumerate(kf.get("keyframe_list") or []):
                    to = pt.get("time_offset") if isinstance(pt, dict) else None
                    if not isinstance(to, int) or to < 0 or to > seg_dur:
                        errors.append(
                            f"tracks[{t_idx}].segments[{s_idx}].common_keyframes[{kf_idx}][{pt_idx}] "
                            f"time_offset={to!r} nằm ngoài [0, {seg_dur}]."
                        )

            if "UNIFORM_SCALE" in props_seen and ("KFTypeScaleX" in props_seen or "KFTypeScaleY" in props_seen):
                errors.append(
                    f"tracks[{t_idx}].segments[{s_idx}] khai báo đồng thời UNIFORM_SCALE và KFTypeScaleX/KFTypeScaleY."
                )

        if is_main_track and len(main_intervals) > 1:
            main_intervals.sort(key=lambda it: it[0])
            for i in range(1, len(main_intervals)):
                prev_start, prev_end, prev_idx = main_intervals[i - 1]
                cur_start, _, cur_idx = main_intervals[i]
                if cur_start < prev_end:
                    errors.append(
                        f"Track chính (tracks[{t_idx}]) có segment chồng thời gian: "
                        f"seg[{prev_idx}] kết thúc tại {prev_end} > seg[{cur_idx}] bắt đầu tại {cur_start}."
                    )

    return {
        "valid": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
    }
