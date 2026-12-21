"""Pure FFmpeg CFR 60fps Preview MP4 Renderer (no moviepy, no -c copy cuts, low RAM)."""

from __future__ import annotations

import uuid
from pathlib import Path
import threading
from typing import Any, Callable

from assembler.aligner import compute_subparts_for_segment
from assembler.linear_renderer import render_instant_clean_mp4
from assembler.styles import STYLE_PRESETS
from bootstrap.ffmpeg_utils import (
    find_ffmpeg,
    get_safe_ffmpeg_threads,
    run_ffmpeg_monitored,
)
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir, safe_delete_temp
from core.models import TimelineSegment, TimelineSpec

TEMP_WORK_DIR = PROJECT_ROOT / "temp_work"


def _resolution_dims(resolution: str, is_vertical: bool) -> tuple[int, int]:
    if is_vertical:
        return (1080, 1920) if resolution == "1080p" else (720, 1280)
    return (1920, 1080) if resolution == "1080p" else (1280, 720)


def _escape_concat_path(path: Path) -> str:
    return str(path.resolve()).replace("\\", "/").replace("'", "'\\''")


def _render_segment_cfr60(
    video_path: str,
    seg: TimelineSegment,
    out_w: int,
    out_h: int,
    style_id: str,
    out_path: Path,
    *,
    watchdog_sec: float = 15.0,
    cancel_event: threading.Event | None = None,
    job_id: str | None = None,
    telemetry_cb: Callable[[dict[str, Any]], None] | None = None,
) -> None:
    style = STYLE_PRESETS[style_id]  # type: ignore[index]
    parts = compute_subparts_for_segment(seg, style)
    if not parts:
        raise RuntimeError(f"Segment {seg.segment_id} không có sub-parts để render.")

    min_src = min(p.source_start_sec for p in parts)
    max_src = max(p.source_start_sec + p.source_duration_sec for p in parts)
    base_seek = max(0.0, min_src - 1.0) if min_src > 1.0 else 0.0
    read_dur = (max_src - base_seek) + 0.5

    filter_chains: list[str] = []
    if seg.effects.crop_9_16:
        cx = max(0.1, min(0.9, seg.effects.crosshair_x))
        # Crop 9:16 around crosshair if landscape, or blurred backdrop if portrait/square mismatch
        base_chain = (
            f"[0:v]fps=60,split=2[bg_src][fg_src];"
            f"[bg_src]scale={out_w}:{out_h}:force_original_aspect_ratio=increase,"
            f"crop={out_w}:{out_h},boxblur=18:4[bg];"
            f"[fg_src]crop=w='min(iw,ih*9/16)':h=ih:x='max(0,min(iw-ow,iw*{cx:.3f}-ow/2))':y=0,"
            f"scale={out_w}:-2:flags=lanczos[fg];"
            f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[vnorm]"
        )
    else:
        base_chain = (
            f"[0:v]fps=60,"
            f"scale={out_w}:{out_h}:force_original_aspect_ratio=decrease:flags=lanczos,"
            f"pad={out_w}:{out_h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[vnorm]"
        )
    filter_chains.append(base_chain)

    if len(parts) > 1:
        split_labels = "".join(f"[s{i}]" for i in range(len(parts)))
        filter_chains.append(f"[vnorm]split={len(parts)}{split_labels}")
    else:
        filter_chains.append("[vnorm]null[s0]")

    part_labels: list[str] = []
    for i, part in enumerate(parts):
        rel_start = max(0.0, part.source_start_sec - base_seek - 0.004)
        rel_dur = max(0.05, part.source_duration_sec + 0.15)
        ops = [
            f"trim=start={rel_start:.6f}:duration={rel_dur:.6f}",
            f"setpts=(PTS-STARTPTS)/{part.speed:.6f}",
            "fps=60",
            f"trim=end_frame={part.target_frames}",
            "setpts=PTS-STARTPTS",
        ]
        if part.is_impact_part:
            if seg.effects.flash:
                # 3 frames crisp flash right at impact (frames 0, 1, 2)
                ops.append("eq=brightness=0.35:enable='lt(n,3)'")
            if seg.effects.zoom_punch or seg.effects.shake:
                zp = max(0.0, seg.effects.zoom_peak - 1.0) if seg.effects.zoom_punch else 0.0
                spx = seg.effects.shake_px if seg.effects.shake else 0.0
                if zp > 0.0:
                    ops.append(
                        f"scale=w='trunc(iw*(1+{zp:.4f}*max(0,1-n/14))/2)*2':"
                        f"h='trunc(ih*(1+{zp:.4f}*max(0,1-n/14))/2)*2':eval=frame"
                    )
                if spx > 0.0 or zp > 0.0:
                    sx_expr = f"if(lt(n,14),{spx:.2f}*sin(n*2.4),0)" if spx > 0.0 else "0"
                    sy_expr = f"if(lt(n,14),{spx:.2f}*cos(n*3.1),0)" if spx > 0.0 else "0"
                    ops.append(
                        f"crop={out_w}:{out_h}:x='max(0,min(iw-ow,(iw-ow)/2+{sx_expr}))':"
                        f"y='max(0,min(ih-oh,(ih-oh)/2+{sy_expr}))',setsar=1"
                    )
        label = f"[p{i}]"
        part_labels.append(label)
        filter_chains.append(f"[s{i}]{','.join(ops)}{label}")

    if len(part_labels) > 1:
        filter_chains.append(f"{''.join(part_labels)}concat=n={len(part_labels)}:v=1:a=0[vout]")
    else:
        filter_chains.append("[p0]null[vout]")

    filter_complex = ";".join(filter_chains)
    args = ["-y"]
    if base_seek > 0.0:
        args.extend(["-ss", f"{base_seek:.6f}"])
    args.extend(
        [
            "-i",
            video_path,
            "-t",
            f"{read_dur:.6f}",
            "-an",
            "-filter_complex",
            filter_complex,
            "-map",
            "[vout]",
            "-threads",
            str(get_safe_ffmpeg_threads()),
            "-r",
            "60",
            "-fps_mode",
            "cfr",
            "-c:v",
            "libx264",
            "-profile:v",
            "main",
            "-level",
            "4.1",
            "-preset",
            "superfast",
            "-crf",
            "23",
            "-pix_fmt",
            "yuv420p",
            "-video_track_timescale",
            "60000",
            str(out_path),
        ]
    )
    run_ffmpeg_monitored(
        args,
        duration_sec=max(0.1, float(seg.target_duration_sec or read_dur)),
        telemetry_cb=telemetry_cb,
        timeout=180.0,
        watchdog_sec=watchdog_sec,
        job_id=job_id,
        cancel_event=cancel_event,
        output_path=out_path,
    )


def render_preview_mp4(
    spec: TimelineSpec,
    output_path: str | Path,
    *,
    resolution: str = "720p",
    progress_cb: Callable[[float, str], None] | None = None,
    telemetry_cb: Callable[[dict[str, Any]], None] | None = None,
    job_id: str | None = None,
    cancel_event: threading.Event | None = None,
    watchdog_sec: float = 15.0,
    custom_lut_path: str | Path | None = None,
) -> Path:
    """Render TimelineSpec to a CFR MP4 with exact audio sync, watchdog, cancel & low RAM."""
    find_ffmpeg()
    if not spec.segments:
        raise ValueError("Timeline không có phân đoạn nào để render.")

    if spec.style_preset == "instant_clean_cut":
        return render_instant_clean_mp4(
            spec,
            output_path,
            resolution=resolution,
            progress_cb=progress_cb,
            telemetry_cb=telemetry_cb,
            job_id=job_id,
            cancel_event=cancel_event,
            watchdog_sec=watchdog_sec,
            custom_lut_path=custom_lut_path,
        )

    out_file = Path(output_path)
    ensure_dir(out_file.parent)
    job_dir = TEMP_WORK_DIR / f"render_{uuid.uuid4().hex[:8]}"
    ensure_dir(job_dir)

    is_vert = spec.style_preset == "tiktok_9_16_autofocus"
    out_w, out_h = _resolution_dims(resolution, is_vert)

    seg_files: list[Path] = []
    try:
        total_segs = len(spec.segments)

        def _emit_mapped(pct: float, msg: str, *, speed: str = "", eta_sec: int | None = None, cur_sec: float = 0.0) -> None:
            clamped = max(0.0, min(99.0, float(pct)))
            if telemetry_cb is not None:
                telemetry_cb(
                    {
                        "percent": clamped,
                        "speed": speed,
                        "eta_sec": eta_sec,
                        "current_sec": round(cur_sec, 3),
                        "total_sec": round(float(spec.total_duration_sec or 0.0), 3),
                        "stage_text": msg,
                    }
                )
            if progress_cb is not None:
                progress_cb(clamped, msg)

        for idx, seg in enumerate(spec.segments):
            seg_base = 5.0 + (idx / total_segs) * 75.0
            seg_span = 75.0 / total_segs
            seg_msg = f"Đang render phân đoạn {idx + 1}/{total_segs} (60fps CFR)..."
            _emit_mapped(seg_base, seg_msg)

            def _seg_telemetry(info: dict[str, Any], _base: float = seg_base, _span: float = seg_span, _msg: str = seg_msg) -> None:
                raw_pct = max(0.0, min(100.0, float(info.get("percent", 0.0))))
                mapped = min(80.0, _base + (raw_pct / 100.0) * _span)
                _emit_mapped(
                    mapped,
                    _msg,
                    speed=str(info.get("speed") or ""),
                    eta_sec=info.get("eta_sec"),
                    cur_sec=float(info.get("current_sec") or 0.0),
                )

            seg_path = job_dir / f"seg_{idx:04d}.mp4"
            _render_segment_cfr60(
                spec.video.path,
                seg,
                out_w,
                out_h,
                spec.style_preset,
                seg_path,
                watchdog_sec=watchdog_sec,
                cancel_event=cancel_event,
                job_id=job_id,
                telemetry_cb=_seg_telemetry,
            )
            seg_files.append(seg_path)

        concat_list = job_dir / "concat.txt"
        lines = [f"file '{_escape_concat_path(p)}'" for p in seg_files]
        concat_list.write_text("\n".join(lines), encoding="utf-8")

        _emit_mapped(82.0, "Đang ghép video và đồng bộ âm thanh Drill...")

        fade_start = max(0.0, spec.total_duration_sec - 0.25)
        mux_args = [
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(concat_list),
            "-ss",
            f"{spec.audio_offset_sec:.6f}",
            "-t",
            f"{spec.total_duration_sec:.6f}",
            "-i",
            spec.audio.path,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "copy",
            "-af",
            f"afade=t=out:st={fade_start:.3f}:d=0.25",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-movflags",
            "+faststart",
            "-shortest",
            str(out_file),
        ]

        def _mux_telemetry(info: dict[str, Any]) -> None:
            raw_pct = max(0.0, min(100.0, float(info.get("percent", 0.0))))
            mapped = min(99.0, 82.0 + (raw_pct / 100.0) * 17.0)
            _emit_mapped(
                mapped,
                str(info.get("stage_text") or "Đang ghép video và đồng bộ âm thanh Drill..."),
                speed=str(info.get("speed") or ""),
                eta_sec=info.get("eta_sec"),
                cur_sec=float(info.get("current_sec") or 0.0),
            )

        run_ffmpeg_monitored(
            mux_args,
            duration_sec=spec.total_duration_sec,
            telemetry_cb=_mux_telemetry,
            timeout=180.0,
            watchdog_sec=watchdog_sec,
            job_id=job_id,
            cancel_event=cancel_event,
            output_path=out_file,
        )
        if telemetry_cb is not None:
            telemetry_cb(
                {
                    "percent": 100.0,
                    "speed": "",
                    "eta_sec": 0,
                    "current_sec": round(float(spec.total_duration_sec or 0.0), 3),
                    "total_sec": round(float(spec.total_duration_sec or 0.0), 3),
                    "stage_text": f"Đã xuất Preview MP4 hoàn tất: {out_file.name}",
                }
            )
        if progress_cb:
            progress_cb(100.0, f"Đã xuất Preview MP4 hoàn tất: {out_file.name}")
        return out_file
    finally:
        safe_delete_temp(job_dir)
