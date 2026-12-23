"""Strictly linear 1.0x FFmpeg renderer with fast input seeking, RAM-blended single-stream LUT, CFR, strict duration clamp, watchdog & instant cancel."""

from __future__ import annotations

import hashlib
import json
import math
import subprocess
import threading
import uuid
from pathlib import Path
from typing import Any, Callable

from assembler.color_filters import build_color_filter_chain
from assembler.encoder import select_video_encoder
from assembler.lut_generator import (
    LUTS_DIR,
    PLUM_ROSE_FILENAME,
    bake_blended_lut_cube,
    ensure_builtin_luts,
)
from bootstrap.ffmpeg_utils import (
    FFmpegCancelledError,
    _windows_creationflags,
    find_ffmpeg,
    find_ffprobe,
    get_safe_ffmpeg_threads,
    probe_media,
    run_ffmpeg,
    run_ffmpeg_monitored,
)
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir, safe_delete_temp
from core.models import TimeInterval, TimelineSpec
from detector.banner_cutter import validate_keep_segments

CFR_CACHE_DIR = PROJECT_ROOT / "temp_work" / "cfr_cache"
TEMP_WORK_DIR = PROJECT_ROOT / "temp_work"


def resolve_target_fps(src_fps: float) -> int:
    """Use 30fps for <=36fps sources and 60fps for >=50fps sources to avoid pointless frame duplication."""
    if src_fps <= 0.0:
        return 30
    if src_fps <= 36.0:
        return 30
    if src_fps >= 50.0:
        return 60
    return max(24, int(round(src_fps)))


def ensure_cfr_intermediate(
    video_path: str | Path,
    *,
    target_fps: int | None = None,
    progress_cb: Callable[[float, str], None] | None = None,
    cancel_event: threading.Event | None = None,
    job_id: str | None = None,
    watchdog_sec: float = 15.0,
    force_normalize: bool = False,
) -> Path:
    """Skip full-file pre-normalization by default; only normalize when caller explicitly sets force_normalize=True."""
    src = Path(video_path)
    if not force_normalize:
        return src
    probe = probe_media(src)
    fps_out = target_fps or resolve_target_fps(probe.fps)

    ensure_dir(CFR_CACHE_DIR)
    st = src.stat()
    sig = f"{src.resolve()}|{st.st_size}|{st.st_mtime_ns}|{fps_out}".encode("utf-8")
    cache_key = hashlib.sha1(sig).hexdigest()[:16]
    cached_mkv = CFR_CACHE_DIR / f"cfr_{cache_key}.mkv"
    if cached_mkv.is_file() and cached_mkv.stat().st_size > 10_000:
        return cached_mkv

    if progress_cb:
        progress_cb(2.0, "Đang chuẩn bị video nguồn...")

    args: list[str] = [
        "-y",
        "-threads", str(get_safe_ffmpeg_threads()),
        "-i", str(src),
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "22",
        "-fps_mode", "cfr",
        "-r", str(fps_out),
        "-pix_fmt", "yuv420p",
    ]
    if probe.has_audio:
        args.extend(["-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", "-af", "aresample=async=1"])
    else:
        args.append("-an")
    args.append(str(cached_mkv))

    run_ffmpeg_monitored(
        args,
        duration_sec=max(0.5, probe.duration_sec),
        timeout=300,
        watchdog_sec=watchdog_sec,
        cancel_event=cancel_event,
        job_id=job_id,
        output_path=cached_mkv,
    )
    return cached_mkv


def _validate_linear_spec(spec: TimelineSpec) -> None:
    if spec.style_preset != "instant_clean_cut":
        raise ValueError("Linear renderer chỉ dùng cho style_preset='instant_clean_cut'.")
    if not spec.segments:
        raise ValueError("Timeline không có phân đoạn sạch nào để render.")

    intervals: list[TimeInterval] = []
    for idx, seg in enumerate(spec.segments):
        if abs(seg.target_duration_sec - seg.source_duration_sec) > 0.02:
            raise ValueError(
                f"Phát hiện sai lệch tốc độ 1.0x tại segment #{idx}: "
                f"target={seg.target_duration_sec}s != source={seg.source_duration_sec}s"
            )
        if any(abs(pt.y - 1.0) > 1e-4 for pt in seg.speed_curve):
            raise ValueError(f"Segment #{idx} chứa hệ số tốc độ khác 1.0x.")
        intervals.append(
            TimeInterval(
                start=seg.source_start_sec,
                end=seg.source_start_sec + seg.source_duration_sec,
                label="clean",
            )
        )
    validate_keep_segments(intervals, spec.video.duration_sec)


def _is_preview_resolution(resolution: str) -> bool:
    return resolution in ("preview_480p", "preview", "480p")


def _resolve_expected_dims(spec: TimelineSpec, resolution: str) -> tuple[int, int]:
    is_prev = _is_preview_resolution(resolution)
    is_1080 = resolution in ("1080p", "original")
    mode = spec.aspect_mode
    if mode in ("9_16_tiktok", "9_16_blur_bg"):
        if is_prev:
            return (270, 480)
        return (1080, 1920) if is_1080 else (720, 1280)
    if mode in ("16_9_blur", "16_9_crop"):
        if is_prev:
            return (854, 480)
        return (1920, 1080) if is_1080 else (1280, 720)
    sw, sh = int(spec.video.width or 0), int(spec.video.height or 0)
    if sw <= 0 or sh <= 0:
        return (0, 0)
    if is_prev:
        if sw >= sh and sh > 480:
            return (max(2, (int(round(sw * 480 / sh)) // 2) * 2), 480)
        if sh > sw and sw > 480:
            return (480, max(2, (int(round(sh * 480 / sw)) // 2) * 2))
    if resolution == "720p_fast":
        if sw >= sh and sh > 720:
            return (max(2, (int(round(sw * 720 / sh)) // 2) * 2), 720)
        if sh > sw and sw > 720:
            return (720, max(2, (int(round(sh * 720 / sw)) // 2) * 2))
    return (max(2, (sw // 2) * 2), max(2, (sh // 2) * 2))


def _build_segment_scale_filter(spec: TimelineSpec, resolution: str) -> str:
    """Build aspect-preserving scale filter for a single segment stream (no split/concat overhead)."""
    is_prev = _is_preview_resolution(resolution)
    is_1080 = resolution in ("1080p", "original")
    mode = spec.aspect_mode
    pan_frac = max(0.0, min(1.0, 0.5 + 0.5 * float(spec.pan_x)))

    if mode == "original":
        if is_prev:
            return (
                "scale=-2:480:flags=fast_bilinear,"
                "scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1"
            )
        if resolution == "720p_fast":
            return (
                "scale='if(gte(iw,ih),-2,min(720,iw))':'if(gte(iw,ih),min(720,ih),-2)':flags=fast_bilinear,"
                "scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1"
            )
        return "scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos,setsar=1"

    if mode == "16_9_blur":
        w, h = (854, 480) if is_prev else ((1920, 1080) if is_1080 else (1280, 720))
        return (
            f"scale={w}:{h}:force_original_aspect_ratio=decrease:flags=fast_bilinear,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1"
        )

    if mode == "16_9_crop":
        w, h = (854, 480) if is_prev else ((1920, 1080) if is_1080 else (1280, 720))
        return (
            f"scale={w}:{h}:force_original_aspect_ratio=increase:flags=fast_bilinear,"
            f"crop={w}:{h}:x='max(0,min(iw-ow,(iw-ow)*{pan_frac:.3f}))':y='(ih-oh)/2',setsar=1"
        )

    w, h = (270, 480) if is_prev else ((1080, 1920) if is_1080 else (720, 1280))
    if mode == "9_16_tiktok":
        return (
            f"scale={w}:{h}:force_original_aspect_ratio=increase:flags=fast_bilinear,"
            f"crop={w}:{h}:x='max(0,min(iw-ow,(iw-ow)*{pan_frac:.3f}))':y='(ih-oh)/2',setsar=1"
        )
    return (
        f"scale={w}:{h}:force_original_aspect_ratio=decrease:flags=fast_bilinear,"
        f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1"
    )


def _get_h264_encode_args(resolution: str, *, force_software: bool = False) -> tuple[str, list[str]]:
    if _is_preview_resolution(resolution):
        return (
            "libx264",
            [
                "-c:v", "libx264",
                "-preset", "ultrafast",
                "-crf", "28",
                "-pix_fmt", "yuv420p",
            ],
        )
    if force_software:
        return (
            "libx264",
            [
                "-c:v", "libx264",
                "-preset", "superfast",
                "-crf", "21",
                "-pix_fmt", "yuv420p",
            ],
        )
    enc_mode = "production" if resolution in ("1080p", "original") else "draft"
    enc_name, enc_args = select_video_encoder(enc_mode, include_movflags=False)
    if enc_name == "libx264":
        return (
            "libx264",
            [
                "-c:v", "libx264",
                "-preset", "superfast",
                "-crf", "21",
                "-pix_fmt", "yuv420p",
            ],
        )
    return enc_name, enc_args


def build_instant_ffmpeg_command(
    spec: TimelineSpec,
    output_path: str | Path,
    *,
    resolution: str = "720p_fast",
    source_video_override: str | Path | None = None,
    force_software: bool = False,
    lut_filename: str | None = None,
) -> list[str]:
    """Build fast 1.0x CFR FFmpeg command with per-segment fast input seeking, single-stream LUT & strict audio/output `-t` clamp."""
    _validate_linear_spec(spec)
    src_video = str(source_video_override or spec.video.path)
    k = len(spec.segments)
    has_src_audio = bool(spec.video.has_audio)
    has_music = bool(spec.audio and spec.audio.path and Path(spec.audio.path).is_file())
    offset_sec = float(spec.game_audio_offset_ms) / 1000.0
    is_prev = _is_preview_resolution(resolution)
    target_fps = 30 if is_prev else resolve_target_fps(spec.video.fps)
    fps_f = float(target_fps)
    scale_filter = _build_segment_scale_filter(spec, resolution)

    threads_str = str(get_safe_ffmpeg_threads())
    input_args: list[str] = []
    chains: list[str] = []
    concat_inputs: list[str] = []
    exact_total_dur = 0.0
    max_src_dur = max(0.0, spec.video.duration_sec)

    for i, seg in enumerate(spec.segments):
        st = round(seg.source_start_sec * fps_f) / fps_f
        avail = max(1.0 / fps_f, max_src_dur - st)
        raw_dur = min(seg.source_duration_sec, avail)
        n_frames = max(1, int(math.floor(raw_dur * fps_f + 1e-6)))
        exact_dur = n_frames / fps_f
        exact_total_dur += exact_dur

        # Compute fast input seek bounds accommodating audio offset safely
        if offset_sec < 0.0:
            shift = abs(offset_sec)
            seek_start = st
            seek_end = min(max_src_dur, st + exact_dur + shift)
            v_trim_start = 0.0
        elif offset_sec > 0.0 and st >= offset_sec:
            seek_start = st - offset_sec
            seek_end = min(max_src_dur, st + exact_dur)
            v_trim_start = offset_sec
        else:
            seek_start = st
            seek_end = min(max_src_dur, st + exact_dur)
            v_trim_start = 0.0

        input_args.extend(["-ss", f"{seek_start:.6f}", "-to", f"{seek_end:.6f}", "-i", src_video])

        imp_clause = ""
        if i > 0 and spec.impact_mode != "none":
            k_imp = max(2, int(round(0.15 * fps_f)))
            if spec.impact_mode == "soft_flash":
                imp_clause = f",eq=brightness='0.16*pow(max(0,1-n/{k_imp}),2.5)':enable='lt(n,{k_imp})'"
            elif spec.impact_mode == "zoom_punch":
                ew, eh = _resolve_expected_dims(spec, resolution)
                if ew > 0 and eh > 0:
                    imp_clause = (
                        f",scale=w='trunc(iw*(1+0.07*if(lt(n,{k_imp}),pow(1-n/{k_imp},3),0))/2)*2'"
                        f":h='trunc(ih*(1+0.07*if(lt(n,{k_imp}),pow(1-n/{k_imp},3),0))/2)*2':eval=frame,"
                        f"crop=w={ew}:h={eh}:x='(iw-ow)/2':y='(ih-oh)/2',setsar=1"
                    )

        if v_trim_start > 1e-4:
            chains.append(
                f"[{i}:v]trim=start={v_trim_start:.6f}:duration={exact_dur + 0.05:.6f},"
                f"setpts=PTS-STARTPTS,fps={target_fps},trim=end_frame={n_frames},setpts=PTS-STARTPTS,"
                f"{scale_filter}{imp_clause}[vo{i}]"
            )
        else:
            chains.append(
                f"[{i}:v]setpts=PTS-STARTPTS,fps={target_fps},trim=end_frame={n_frames},setpts=PTS-STARTPTS,"
                f"{scale_filter}{imp_clause}[vo{i}]"
            )
        concat_inputs.append(f"[vo{i}]")

        if has_src_audio:
            if offset_sec < 0.0:
                shift = abs(offset_sec)
                chains.append(
                    f"[{i}:a]atrim=start={shift:.6f}:duration={exact_dur:.6f},asetpts=PTS-STARTPTS,"
                    f"aresample=48000:async=1,apad=whole_dur={exact_dur:.6f},"
                    f"atrim=0:{exact_dur:.6f},asetpts=PTS-STARTPTS[ao{i}]"
                )
            elif offset_sec > 0.0:
                if st >= offset_sec:
                    chains.append(
                        f"[{i}:a]atrim=start=0:duration={exact_dur:.6f},asetpts=PTS-STARTPTS,"
                        f"aresample=48000:async=1,apad=whole_dur={exact_dur:.6f},"
                        f"atrim=0:{exact_dur:.6f},asetpts=PTS-STARTPTS[ao{i}]"
                    )
                else:
                    lead_ms = int(round((offset_sec - st) * 1000.0))
                    a_dur = max(0.01, exact_dur - (offset_sec - st))
                    chains.append(
                        f"[{i}:a]atrim=start=0:duration={a_dur:.6f},asetpts=PTS-STARTPTS,"
                        f"adelay={lead_ms}:all=1,aresample=48000:async=1,"
                        f"apad=whole_dur={exact_dur:.6f},atrim=0:{exact_dur:.6f},asetpts=PTS-STARTPTS[ao{i}]"
                    )
            else:
                chains.append(
                    f"[{i}:a]asetpts=PTS-STARTPTS,aresample=48000:async=1,"
                    f"apad=whole_dur={exact_dur:.6f},atrim=0:{exact_dur:.6f},asetpts=PTS-STARTPTS[ao{i}]"
                )
            concat_inputs.append(f"[ao{i}]")

    total_dur = max(0.1, exact_total_dur)

    color_chain = build_color_filter_chain(
        spec.color_filter,
        spec.color_intensity,
        lut_filename=lut_filename,
        fast_single_stream=True,
    )
    v_label = "[vconcat]" if color_chain else "[vout]"
    if has_src_audio:
        chains.append(f"{''.join(concat_inputs)}concat=n={k}:v=1:a=1{v_label}[agame]")
    else:
        chains.append(f"{''.join(concat_inputs)}concat=n={k}:v=1:a=0{v_label}")

    if color_chain:
        chains.append(f"[vconcat]{color_chain}[vout]")

    has_output_audio = has_src_audio or has_music
    if has_music:
        music_idx = k
        m_start = max(0.0, float(spec.audio_offset_sec))
        audio_dur = float(spec.audio.duration_sec or 0.0)
        if audio_dur > 1.0:
            m_start = min(m_start, max(0.0, audio_dur - 1.0))
        rem_audio = max(0.0, audio_dur - m_start)
        if audio_dur > 0.2 and rem_audio < (total_dur - 0.1):
            input_args.extend(["-stream_loop", "-1"])
        # Sample-accurate cut directly via atrim=start=<m_start>:duration=<total_dur> (never atrim=0!)
        input_args.extend(["-i", spec.audio.path])

        fade_in_clause = "afade=t=in:st=0:d=0.25," if m_start > 0.1 else ""
        fade_dur = min(1.5, max(0.2, total_dur * 0.25))
        fade_st = max(0.0, total_dur - fade_dur)
        chains.append(
            f"[{music_idx}:a]aresample=48000,atrim=start={m_start:.6f}:duration={total_dur:.6f},asetpts=PTS-STARTPTS,"
            f"{fade_in_clause}afade=t=out:st={fade_st:.3f}:d={fade_dur:.3f},"
            f"volume={spec.music_volume:.3f}[amusic]"
        )
        if has_src_audio:
            chains.append(
                f"[agame]volume={spec.game_volume:.3f}[ag_vol];"
                f"[ag_vol][amusic]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]"
            )
        else:
            chains.append("[amusic]anull[aout]")
    elif has_src_audio:
        chains.append(f"[agame]volume={spec.game_volume:.3f}[aout]")

    _, enc_args = _get_h264_encode_args(resolution, force_software=force_software)
    args: list[str] = [
        "-y",
        "-threads", threads_str,
        *input_args,
        "-filter_complex", ";".join(chains),
        "-map", "[vout]",
    ]
    if has_output_audio:
        args.extend(["-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"])
    else:
        args.append("-an")

    args.extend(
        [
            "-t", f"{total_dur:.6f}",
            "-r", str(target_fps),
            "-fps_mode", "cfr",
            *enc_args,
            "-video_track_timescale", str(target_fps * 1000),
            "-movflags", "+faststart",
            str(output_path),
        ]
    )
    return args


def _escape_concat_path(path: Path) -> str:
    return str(path.resolve()).replace("\\", "/").replace("'", "'\\''")


def _can_use_smart_cut(
    spec: TimelineSpec,
    *,
    resolution: str,
    custom_lut_path: str | Path | None = None,
) -> bool:
    """Return True when keep_segments can be stream-copied directly with zero color/crop/impact re-encode."""
    color_off = spec.color_filter == "none" or float(spec.color_intensity) <= 0.01
    no_custom_lut = not (custom_lut_path and Path(custom_lut_path).is_file())
    sw = int(spec.video.width or 0)
    sh = int(spec.video.height or 0)
    needs_720p_downscale = resolution == "720p_fast" and sw > 0 and sh > 0 and min(sw, sh) > 720
    return (
        color_off
        and spec.aspect_mode == "original"
        and spec.impact_mode == "none"
        and no_custom_lut
        and not _is_preview_resolution(resolution)
        and not needs_720p_downscale
        and int(spec.game_audio_offset_ms or 0) == 0
    )


def _probe_keyframes_and_stream(src_path: Path) -> tuple[list[float], dict[str, Any]] | None:
    """Read H.264 stream metadata and keyframe PTS list via ffprobe."""
    ffprobe_bin = find_ffprobe()
    meta_res = subprocess.run(
        [
            ffprobe_bin,
            "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=codec_name,pix_fmt,width,height,r_frame_rate,avg_frame_rate",
            "-of", "json",
            str(src_path),
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        shell=False,
        creationflags=_windows_creationflags(),
        timeout=15,
    )
    if meta_res.returncode != 0:
        return None
    streams = json.loads(meta_res.stdout.decode("utf-8", errors="replace")).get("streams") or []
    if not streams:
        return None
    v_stream = streams[0]
    codec = str(v_stream.get("codec_name") or "").lower()
    pfmt = str(v_stream.get("pix_fmt") or "").lower()
    if codec not in ("h264", "avc1"):
        return None
    if pfmt and pfmt not in ("yuv420p", "yuvj420p"):
        return None

    kf_res = subprocess.run(
        [
            ffprobe_bin,
            "-v", "error",
            "-select_streams", "v:0",
            "-skip_frame", "nokey",
            "-show_entries", "frame=pts_time",
            "-of", "csv=p=0",
            str(src_path),
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        shell=False,
        creationflags=_windows_creationflags(),
        timeout=25,
    )
    if kf_res.returncode != 0:
        return None

    kfs: list[float] = []
    for raw_line in kf_res.stdout.decode("utf-8", errors="replace").splitlines():
        token = raw_line.strip().rstrip(",").strip()
        if not token or token.upper() == "N/A":
            continue
        try:
            kfs.append(float(token))
        except ValueError:
            continue
    if not kfs:
        return None

    kfs.sort()
    dedup_kfs: list[float] = []
    for kf in kfs:
        if not dedup_kfs or (kf - dedup_kfs[-1]) > 1e-4:
            dedup_kfs.append(kf)
    return dedup_kfs, v_stream


def _render_smart_cut_mp4(
    spec: TimelineSpec,
    out_file: Path,
    *,
    job_dir: Path,
    progress_cb: Callable[[float, str], None] | None = None,
    telemetry_cb: Callable[[dict[str, Any]], None] | None = None,
    job_id: str | None = None,
    cancel_event: threading.Event | None = None,
    watchdog_sec: float = 15.0,
) -> Path:
    """Smart Cut: stream-copy keyframe-aligned bodies (-c:v copy) and re-encode only tiny non-aligned heads."""
    _validate_linear_spec(spec)
    src_path = Path(spec.video.path)
    kf_info = _probe_keyframes_and_stream(src_path)
    if kf_info is None:
        raise RuntimeError("Nguồn video không tương thích Smart Cut (không đọc được keyframe H.264).")
    keyframes, v_stream = kf_info
    width = max(2, (int(v_stream.get("width") or spec.video.width or 0) // 2) * 2)
    height = max(2, (int(v_stream.get("height") or spec.video.height or 0) // 2) * 2)
    pix_fmt = str(v_stream.get("pix_fmt") or "yuv420p")
    target_fps = resolve_target_fps(spec.video.fps)
    total_keep_dur = sum(float(s.target_duration_sec) for s in spec.segments) or float(spec.total_duration_sec)

    if progress_cb:
        progress_cb(5.0, "Đang cắt thông minh siêu tốc (Smart Cut)...")

    def _encode_head_ts(st_sec: float, dur_sec: float, dst_ts: Path) -> None:
        run_ffmpeg(
            [
                "-y",
                "-threads", str(get_safe_ffmpeg_threads()),
                "-ss", f"{max(0.0, st_sec):.6f}",
                "-i", str(src_path),
                "-t", f"{max(0.04, dur_sec):.6f}",
                "-map", "0:v:0",
                "-an",
                "-vf", f"scale={width}:{height}:flags=fast_bilinear,setsar=1",
                "-r", str(target_fps),
                "-fps_mode", "cfr",
                "-c:v", "libx264",
                "-preset", "superfast",
                "-crf", "20",
                "-pix_fmt", pix_fmt,
                "-f", "mpegts",
                str(dst_ts),
            ],
            timeout=120,
        )

    def _copy_body_ts(kf_sec: float, dur_sec: float, dst_ts: Path) -> None:
        # Offset +2ms past exact keyframe PTS so FFmpeg never snaps back to the preceding GOP.
        seek_ss = kf_sec + 0.002 if kf_sec > 0.002 else 0.0
        run_ffmpeg(
            [
                "-y",
                "-ss", f"{seek_ss:.6f}",
                "-i", str(src_path),
                "-t", f"{max(0.04, dur_sec):.6f}",
                "-map", "0:v:0",
                "-c:v", "copy",
                "-an",
                "-bsf:v", "h264_mp4toannexb",
                "-f", "mpegts",
                str(dst_ts),
            ],
            timeout=120,
        )

    part_files: list[Path] = []
    n_segs = len(spec.segments)
    for idx, seg in enumerate(spec.segments):
        if cancel_event is not None and cancel_event.is_set():
            raise FFmpegCancelledError("Đã hủy quá trình xử lý.")
        start = max(0.0, float(seg.source_start_sec))
        end = min(float(spec.video.duration_sec), start + float(seg.source_duration_sec))
        if end <= start + 0.02:
            continue

        near_kf = min((kf for kf in keyframes if abs(kf - start) <= 0.08), key=lambda kf: abs(kf - start), default=None)
        if near_kf is not None:
            body_ts = job_dir / f"sc_{idx:03d}_body.ts"
            _copy_body_ts(near_kf, end - near_kf, body_ts)
            part_files.append(body_ts)
        else:
            next_kf = next((kf for kf in keyframes if kf > start + 0.08), None)
            if next_kf is not None and next_kf < end - 0.15:
                head_ts = job_dir / f"sc_{idx:03d}_head.ts"
                body_ts = job_dir / f"sc_{idx:03d}_body.ts"
                _encode_head_ts(start, next_kf - start, head_ts)
                _copy_body_ts(next_kf, end - next_kf, body_ts)
                part_files.extend([head_ts, body_ts])
            else:
                head_ts = job_dir / f"sc_{idx:03d}_full.ts"
                _encode_head_ts(start, end - start, head_ts)
                part_files.append(head_ts)

        if progress_cb:
            pct = 10.0 + ((idx + 1) / max(1, n_segs)) * 55.0
            progress_cb(pct, f"Đang cắt nhanh đoạn {idx + 1}/{n_segs} (Smart Cut)...")

    if not part_files:
        raise RuntimeError("Smart Cut không tạo được phân đoạn video nào.")

    concat_list = job_dir / "sc_concat.txt"
    concat_list.write_text("\n".join(f"file '{_escape_concat_path(p)}'" for p in part_files), encoding="utf-8")

    has_src_audio = bool(spec.video.has_audio)
    if has_src_audio:
        try:
            if not probe_media(src_path).has_audio:
                has_src_audio = False
        except Exception:
            pass
    has_music = bool(spec.audio and spec.audio.path and Path(spec.audio.path).is_file())
    has_output_audio = has_src_audio or has_music

    mux_inputs: list[str] = ["-f", "concat", "-safe", "0", "-i", str(concat_list)]
    filter_chains: list[str] = []
    next_input_idx = 1

    if has_src_audio:
        a_labels: list[str] = []
        a_idx = 0
        for seg in spec.segments:
            st = max(0.0, float(seg.source_start_sec))
            end = min(float(spec.video.duration_sec), st + float(seg.source_duration_sec))
            if end <= st + 0.02:
                continue
            dur = max(0.02, end - st)
            mux_inputs.extend(["-vn", "-ss", f"{st:.6f}", "-t", f"{dur:.6f}", "-i", str(src_path)])
            filter_chains.append(
                f"[{next_input_idx}:a]asetpts=PTS-STARTPTS,aresample=48000:async=1,"
                f"apad=whole_dur={dur:.6f},atrim=0:{dur:.6f},asetpts=PTS-STARTPTS[ao{a_idx}]"
            )
            a_labels.append(f"[ao{a_idx}]")
            a_idx += 1
            next_input_idx += 1
        if a_labels:
            filter_chains.append(f"{''.join(a_labels)}concat=n={len(a_labels)}:v=0:a=1[agame]")
        else:
            has_src_audio = False
            has_output_audio = has_music

    if has_music:
        m_start = max(0.0, float(spec.audio_offset_sec))
        audio_dur = float(spec.audio.duration_sec or 0.0)
        if audio_dur > 1.0:
            m_start = min(m_start, max(0.0, audio_dur - 1.0))
        rem_audio = max(0.0, audio_dur - m_start)
        if audio_dur > 0.2 and rem_audio < (total_keep_dur - 0.1):
            mux_inputs.extend(["-stream_loop", "-1"])
        mux_inputs.extend(["-i", spec.audio.path])
        music_idx = next_input_idx
        fade_in_clause = "afade=t=in:st=0:d=0.25," if m_start > 0.1 else ""
        fade_dur = min(1.5, max(0.2, total_keep_dur * 0.25))
        fade_st = max(0.0, total_keep_dur - fade_dur)
        filter_chains.append(
            f"[{music_idx}:a]aresample=48000,atrim=start={m_start:.6f}:duration={total_keep_dur:.6f},asetpts=PTS-STARTPTS,"
            f"{fade_in_clause}afade=t=out:st={fade_st:.3f}:d={fade_dur:.3f},"
            f"volume={spec.music_volume:.3f}[amusic]"
        )
        if has_src_audio:
            filter_chains.append(
                f"[agame]volume={spec.game_volume:.3f}[ag_vol];"
                f"[ag_vol][amusic]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]"
            )
        else:
            filter_chains.append("[amusic]anull[aout]")
    elif has_src_audio:
        filter_chains.append(f"[agame]volume={spec.game_volume:.3f}[aout]")

    mux_args: list[str] = ["-y", *mux_inputs]
    if filter_chains:
        mux_args.extend(["-filter_complex", ";".join(filter_chains)])
    mux_args.extend(["-map", "0:v:0", "-c:v", "copy"])
    if has_output_audio:
        mux_args.extend(["-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"])
    else:
        mux_args.append("-an")
    mux_args.extend(["-t", f"{total_keep_dur:.4f}", "-movflags", "+faststart", str(out_file)])

    if progress_cb:
        progress_cb(70.0, "Đang nối video & trộn âm thanh (Smart Cut)...")

    def _mux_progress(pct: float, msg: str) -> None:
        if progress_cb:
            scaled = 70.0 + min(29.0, (float(pct) / 100.0) * 29.0)
            progress_cb(scaled, msg)

    run_ffmpeg_monitored(
        mux_args,
        duration_sec=total_keep_dur,
        progress_cb=_mux_progress if progress_cb else None,
        telemetry_cb=telemetry_cb,
        timeout=180.0,
        watchdog_sec=watchdog_sec,
        cwd=job_dir,
        job_id=job_id,
        cancel_event=cancel_event,
        output_path=out_file,
    )

    out_probe = probe_media(out_file)
    if not out_probe.has_video or abs(out_probe.duration_sec - total_keep_dur) > 1.5:
        raise RuntimeError(
            f"Smart Cut output lệch thời lượng ({out_probe.duration_sec:.2f}s vs {total_keep_dur:.2f}s)."
        )
    expect_audio = (has_music and float(spec.music_volume) > 0.001) or (has_src_audio and float(spec.game_volume) > 0.001)
    if expect_audio and not out_probe.has_audio:
        raise RuntimeError("Smart Cut output bị thiếu track âm thanh — chuyển sang Single-Pass FFmpeg.")
    if progress_cb:
        progress_cb(100.0, "Hoàn tất xuất video (Smart Cut)!")
    return out_file


def render_instant_clean_mp4(
    spec: TimelineSpec,
    output_path: str | Path,
    *,
    resolution: str = "720p_fast",
    progress_cb: Callable[[float, str], None] | None = None,
    telemetry_cb: Callable[[dict[str, Any]], None] | None = None,
    job_id: str | None = None,
    cancel_event: threading.Event | None = None,
    watchdog_sec: float = 15.0,
    custom_lut_path: str | Path | None = None,
) -> Path:
    """Execute ultra-fast linear 1.0x render: Smart Cut (-c:v copy) when ungraded/original, else single-pass export."""
    find_ffmpeg()
    out_file = Path(output_path).resolve()
    ensure_dir(out_file.parent)

    job_dir = TEMP_WORK_DIR / f"hl_{uuid.uuid4().hex[:8]}"
    ensure_dir(job_dir)

    try:
        # Never pre-normalize the entire source video; cut keep_segments directly from spec.video.path.
        src_direct = Path(spec.video.path)

        # Branch 1: Smart Cut (-c:v copy, ~2-6s) when no LUT/color/aspect/impact/offset is active
        if _can_use_smart_cut(spec, resolution=resolution, custom_lut_path=custom_lut_path):
            try:
                return _render_smart_cut_mp4(
                    spec,
                    out_file,
                    job_dir=job_dir,
                    progress_cb=progress_cb,
                    telemetry_cb=telemetry_cb,
                    job_id=job_id,
                    cancel_event=cancel_event,
                    watchdog_sec=watchdog_sec,
                )
            except FFmpegCancelledError:
                raise
            except Exception:
                # Gracefully fall back to Branch 2 single-pass fast export on any Smart Cut incompatibility
                safe_delete_temp(out_file)
                if progress_cb:
                    progress_cb(2.0, "Đang chuyển sang chế độ xuất tương thích...")

        # Branch 2: Single-pass fast export directly from source keep_segments
        # Verify actual audio stream existence in source video so FFmpeg won't crash on stale has_audio=True
        if spec.video.has_audio:
            try:
                if not probe_media(src_direct).has_audio:
                    spec = spec.model_copy(update={"video": spec.video.model_copy(update={"has_audio": False})})
            except Exception:
                pass
        # Bake blended .cube in RAM (<15ms) into isolated ASCII job_dir -> zero Windows colon escaping
        lut_filename: str | None = None
        if float(spec.color_intensity) > 0.01:
            src_cube: Path | None = None
            if custom_lut_path and Path(custom_lut_path).is_file():
                src_cube = Path(custom_lut_path)
            elif spec.color_filter == "ig_plum_rose_matte":
                ensure_builtin_luts()
                src_cube = LUTS_DIR / PLUM_ROSE_FILENAME
            if src_cube is not None and src_cube.is_file():
                bake_blended_lut_cube(src_cube, float(spec.color_intensity), job_dir / "blended.cube")
                lut_filename = "blended.cube"

        total_keep_dur = sum(s.target_duration_sec for s in spec.segments) or spec.total_duration_sec
        enc_name, _ = _get_h264_encode_args(resolution)
        args = build_instant_ffmpeg_command(
            spec,
            out_file,
            resolution=resolution,
            source_video_override=src_direct,
            lut_filename=lut_filename,
        )
        if progress_cb:
            progress_cb(0.0, "Đang ghép video... 0%")

        try:
            run_ffmpeg_monitored(
                args,
                duration_sec=total_keep_dur,
                progress_cb=progress_cb,
                telemetry_cb=telemetry_cb,
                timeout=300.0,
                watchdog_sec=watchdog_sec,
                cwd=job_dir,
                job_id=job_id,
                cancel_event=cancel_event,
                output_path=out_file,
            )
        except FFmpegCancelledError:
            raise
        except RuntimeError:
            if enc_name == "libx264":
                raise
            if progress_cb:
                progress_cb(2.0, "Đang thử lại bằng bộ xử lý dự phòng...")
            sw_args = build_instant_ffmpeg_command(
                spec,
                out_file,
                resolution=resolution,
                source_video_override=src_direct,
                force_software=True,
                lut_filename=lut_filename,
            )
            run_ffmpeg_monitored(
                sw_args,
                duration_sec=total_keep_dur,
                progress_cb=progress_cb,
                telemetry_cb=telemetry_cb,
                timeout=300.0,
                watchdog_sec=watchdog_sec,
                cwd=job_dir,
                job_id=job_id,
                cancel_event=cancel_event,
                output_path=out_file,
            )
        has_music = bool(spec.audio and spec.audio.path and Path(spec.audio.path).is_file())
        if has_music and float(spec.music_volume) > 0.001:
            out_probe = probe_media(out_file)
            if not out_probe.has_audio:
                raise RuntimeError("Lỗi xuất video: file MP4 đầu ra không có track âm thanh dù đã nạp nhạc nền.")
        return out_file
    finally:
        safe_delete_temp(job_dir)
