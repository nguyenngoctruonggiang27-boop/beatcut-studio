"""Strictly linear 1.0x FFmpeg renderer with 2-step cached CFR normalization and exact audio offset."""

from __future__ import annotations

import hashlib
import math
from pathlib import Path
from typing import Callable

from assembler.color_filters import build_color_filter_chain
from assembler.encoder import get_production_h264_args, select_video_encoder
from bootstrap.ffmpeg_utils import (
    find_ffmpeg,
    get_safe_ffmpeg_threads,
    probe_media,
    run_ffmpeg,
)
from bootstrap.safe_fs import PROJECT_ROOT, ensure_dir
from core.models import TimeInterval, TimelineSpec
from detector.banner_cutter import validate_keep_segments

CFR_CACHE_DIR = PROJECT_ROOT / "temp_work" / "cfr_cache"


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
) -> Path:
    """Pre-normalize ONLY when video/audio stream start_time differs abnormally; otherwise single-pass direct cut."""
    src = Path(video_path)
    probe = probe_media(src)
    fps_out = target_fps or resolve_target_fps(probe.fps)
    needs_norm = bool(
        probe.has_audio and abs(probe.video_start_time - probe.audio_start_time) > 0.02
    )
    if not needs_norm:
        return src

    ensure_dir(CFR_CACHE_DIR)
    st = src.stat()
    sig = f"{src.resolve()}|{st.st_size}|{st.st_mtime_ns}|{fps_out}".encode("utf-8")
    cache_key = hashlib.sha1(sig).hexdigest()[:16]
    cached_mkv = CFR_CACHE_DIR / f"cfr_{cache_key}.mkv"
    if cached_mkv.is_file() and cached_mkv.stat().st_size > 10_000:
        return cached_mkv

    if progress_cb:
        progress_cb(3.0, f"Đang chuẩn hóa lệch start_time -> CFR {fps_out}fps (cache)...")

    args: list[str] = [
        "-y",
        "-threads", str(get_safe_ffmpeg_threads()),
        "-i", str(src),
        "-c:v", "libx264",
        "-preset", "superfast",
        "-crf", "20",
        "-fps_mode", "cfr",
        "-r", str(fps_out),
        "-pix_fmt", "yuv420p",
    ]
    if probe.has_audio:
        # Preserve original container start_time/edit-list relationship (NO first_pts=0)
        args.extend(["-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", "-af", "aresample=async=1"])
    else:
        args.append("-an")
    args.append(str(cached_mkv))

    run_ffmpeg(args, timeout=300)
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


def _resolve_expected_dims(spec: TimelineSpec, resolution: str) -> tuple[int, int]:
    is_1080 = resolution in ("1080p", "original")
    mode = spec.aspect_mode
    if mode in ("9_16_tiktok", "9_16_blur_bg"):
        return (1080, 1920) if is_1080 else (720, 1280)
    if mode in ("16_9_blur", "16_9_crop"):
        return (1920, 1080) if is_1080 else (1280, 720)
    sw, sh = int(spec.video.width or 0), int(spec.video.height or 0)
    if sw <= 0 or sh <= 0:
        return (0, 0)
    if resolution == "720p_fast":
        if sw >= sh and sh > 720:
            return (max(2, (int(round(sw * 720 / sh)) // 2) * 2), 720)
        if sh > sw and sw > 720:
            return (720, max(2, (int(round(sh * 720 / sw)) // 2) * 2))
    return (max(2, (sw // 2) * 2), max(2, (sh // 2) * 2))


def _build_aspect_filter(spec: TimelineSpec, resolution: str, target_fps: int = 60) -> str:
    """Build aspect-preserving video normalization filter (never stretches/distorts)."""
    is_1080 = resolution in ("1080p", "original")
    mode = spec.aspect_mode
    pan_frac = max(0.0, min(1.0, 0.5 + 0.5 * float(spec.pan_x)))

    if mode == "original":
        if resolution == "720p_fast":
            return (
                f"[0:v]fps={target_fps},"
                "scale='if(gte(iw,ih),-2,min(720,iw))':'if(gte(iw,ih),min(720,ih),-2)':flags=fast_bilinear,"
                "scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[vnorm]"
            )
        return f"[0:v]fps={target_fps},scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos,setsar=1[vnorm]"

    if mode == "16_9_blur":
        w, h = (1920, 1080) if is_1080 else (1280, 720)
        return (
            f"[0:v]fps={target_fps},split=2[bg_src][fg_src];"
            f"[bg_src]scale={w}:{h}:force_original_aspect_ratio=increase:flags=fast_bilinear,"
            f"crop={w}:{h},boxblur=20:5[bg];"
            f"[fg_src]scale={w}:{h}:force_original_aspect_ratio=decrease:flags=lanczos[fg];"
            f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[vnorm]"
        )

    if mode == "16_9_crop":
        w, h = (1920, 1080) if is_1080 else (1280, 720)
        return (
            f"[0:v]fps={target_fps},"
            f"scale={w}:{h}:force_original_aspect_ratio=increase:flags=lanczos,"
            f"crop={w}:{h}:x='max(0,min(iw-ow,(iw-ow)*{pan_frac:.3f}))':y='(ih-oh)/2',setsar=1[vnorm]"
        )

    w, h = (1080, 1920) if is_1080 else (720, 1280)
    fg_pan = ""
    if abs(float(spec.pan_x)) > 0.01:
        fg_pan = f"crop=w='trunc(iw*0.86/2)*2':h=ih:x='max(0,min(iw-ow,(iw-ow)*{pan_frac:.3f}))':y=0,"
    blur_sigma = "24:6" if mode == "9_16_blur_bg" else "18:4"
    dim_eq = ",eq=brightness=-0.08:saturation=0.90" if mode == "9_16_blur_bg" else ""
    return (
        f"[0:v]fps={target_fps},split=2[bg_src][fg_src];"
        f"[bg_src]scale={w}:{h}:force_original_aspect_ratio=increase:flags=fast_bilinear,"
        f"crop={w}:{h}:x='max(0,min(iw-ow,(iw-ow)*{pan_frac:.3f}))':y='(ih-oh)/2',boxblur={blur_sigma}{dim_eq}[bg];"
        f"[fg_src]{fg_pan}scale={w}:{h}:force_original_aspect_ratio=decrease:flags=lanczos[fg];"
        f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[vnorm]"
    )


def build_instant_ffmpeg_command(
    spec: TimelineSpec,
    output_path: str | Path,
    *,
    resolution: str = "720p_fast",
    source_video_override: str | Path | None = None,
    force_software: bool = False,
) -> list[str]:
    """Build deterministic 1.0x CFR FFmpeg command with adaptive FPS, fast encoder & exact A/V offset."""
    _validate_linear_spec(spec)
    src_video = str(source_video_override or spec.video.path)
    k = len(spec.segments)
    has_src_audio = bool(spec.video.has_audio)
    has_music = bool(spec.audio.path and Path(spec.audio.path).is_file())
    offset_sec = float(spec.game_audio_offset_ms) / 1000.0
    target_fps = resolve_target_fps(spec.video.fps)
    fps_f = float(target_fps)

    chains: list[str] = [_build_aspect_filter(spec, resolution, target_fps=target_fps)]

    if has_src_audio:
        # Respect original stream alignment (NO first_pts=0)
        chains.append("[0:a]aresample=48000:async=1[anorm]")

    if k > 1:
        chains.append(f"[vnorm]split={k}" + "".join(f"[vs{i}]" for i in range(k)))
        if has_src_audio:
            chains.append(f"[anorm]asplit={k}" + "".join(f"[as{i}]" for i in range(k)))
    else:
        chains.append("[vnorm]null[vs0]")
        if has_src_audio:
            chains.append("[anorm]anull[as0]")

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

        v_trim_start = max(0.0, st - 0.004)
        v_trim_end = st + exact_dur + 0.05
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
        chains.append(
            f"[vs{i}]trim=start={v_trim_start:.6f}:end={v_trim_end:.6f},"
            f"setpts=PTS-STARTPTS,trim=end_frame={n_frames},setpts=PTS-STARTPTS{imp_clause}[vo{i}]"
        )
        concat_inputs.append(f"[vo{i}]")

        if has_src_audio:
            if offset_sec < 0.0:
                # Negative offset: game audio was delayed after video -> pull audio window FORWARD
                shift = abs(offset_sec)
                a_start = min(max_src_dur, st + shift)
                a_end = min(max_src_dur, st + exact_dur + shift)
                if a_end <= a_start + 0.005:
                    a_start = max(0.0, max_src_dur - 0.02)
                    a_end = max_src_dur
                chains.append(
                    f"[as{i}]atrim=start={a_start:.6f}:end={a_end:.6f},asetpts=PTS-STARTPTS,"
                    f"apad=whole_dur={exact_dur:.6f},atrim=duration={exact_dur:.6f},asetpts=PTS-STARTPTS[ao{i}]"
                )
            elif offset_sec > 0.0:
                # Positive offset: game audio arrived early -> shift backward or pad leading silence
                if st >= offset_sec:
                    a_start = st - offset_sec
                    a_end = min(max_src_dur, a_start + exact_dur)
                    chains.append(
                        f"[as{i}]atrim=start={a_start:.6f}:end={a_end:.6f},asetpts=PTS-STARTPTS,"
                        f"apad=whole_dur={exact_dur:.6f},atrim=duration={exact_dur:.6f},asetpts=PTS-STARTPTS[ao{i}]"
                    )
                else:
                    lead_ms = int(round((offset_sec - st) * 1000.0))
                    a_end = max(0.01, min(max_src_dur, exact_dur - (offset_sec - st)))
                    chains.append(
                        f"[as{i}]atrim=start=0:end={a_end:.6f},asetpts=PTS-STARTPTS,"
                        f"adelay={lead_ms}:all=1,"
                        f"apad=whole_dur={exact_dur:.6f},atrim=duration={exact_dur:.6f},asetpts=PTS-STARTPTS[ao{i}]"
                    )
            else:
                a_end = min(max_src_dur, st + exact_dur)
                chains.append(
                    f"[as{i}]atrim=start={st:.6f}:end={a_end:.6f},asetpts=PTS-STARTPTS,"
                    f"apad=whole_dur={exact_dur:.6f},atrim=duration={exact_dur:.6f},asetpts=PTS-STARTPTS[ao{i}]"
                )
            concat_inputs.append(f"[ao{i}]")

    color_chain = build_color_filter_chain(spec.color_filter, spec.color_intensity)
    v_label = "[vconcat]" if color_chain else "[vout]"
    if has_src_audio:
        chains.append(f"{''.join(concat_inputs)}concat=n={k}:v=1:a=1{v_label}[agame]")
    else:
        chains.append(f"{''.join(concat_inputs)}concat=n={k}:v=1:a=0{v_label}")

    if color_chain:
        chains.append(f"[vconcat]{color_chain}[vout]")

    total_dur = exact_total_dur
    has_output_audio = has_src_audio or has_music
    if has_music:
        m_start = max(0.0, float(spec.audio_offset_sec))
        m_end = m_start + total_dur
        fade_in_clause = "afade=t=in:st=0:d=0.25," if m_start > 0.1 else ""
        fade_dur = min(1.5, max(0.2, total_dur * 0.25))
        fade_st = max(0.0, total_dur - fade_dur)
        chains.append(
            f"[1:a]aresample=48000,atrim=start={m_start:.6f}:end={m_end:.6f},asetpts=PTS-STARTPTS,"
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

    threads_str = str(get_safe_ffmpeg_threads())
    args: list[str] = ["-y", "-threads", threads_str, "-i", src_video]
    if has_music:
        m_start = max(0.0, float(spec.audio_offset_sec))
        rem_audio = max(0.0, float(spec.audio.duration_sec) - m_start)
        if spec.audio.duration_sec > 0.2 and rem_audio < (total_dur - 0.1):
            args.extend(["-stream_loop", "-1"])
        args.extend(["-i", spec.audio.path])
    args.extend(["-filter_complex", ";".join(chains), "-map", "[vout]"])
    if has_output_audio:
        args.extend(["-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"])
    else:
        args.append("-an")

    enc_mode = "production" if resolution in ("1080p", "original") else "draft"
    _, enc_args = (
        ("libx264", get_production_h264_args(include_movflags=False))
        if force_software
        else select_video_encoder(enc_mode, include_movflags=False)
    )
    args.extend(
        [
            "-r", str(target_fps),
            "-fps_mode", "cfr",
            *enc_args,
            "-video_track_timescale", str(target_fps * 1000),
            "-movflags", "+faststart",
            str(output_path),
        ]
    )
    return args


def render_instant_clean_mp4(
    spec: TimelineSpec,
    output_path: str | Path,
    *,
    resolution: str = "720p_fast",
    progress_cb: Callable[[float, str], None] | None = None,
) -> Path:
    """Execute single-pass/cached linear 1.0x FFmpeg render with automatic HW->CPU fallback."""
    find_ffmpeg()
    out_file = Path(output_path)
    ensure_dir(out_file.parent)

    target_fps = resolve_target_fps(spec.video.fps)
    cfr_src = ensure_cfr_intermediate(
        spec.video.path,
        target_fps=target_fps,
        progress_cb=progress_cb,
    )
    enc_mode = "production" if resolution in ("1080p", "original") else "draft"
    enc_name, _ = select_video_encoder(enc_mode, include_movflags=False)
    args = build_instant_ffmpeg_command(
        spec,
        out_file,
        resolution=resolution,
        source_video_override=cfr_src,
    )
    total_keep_dur = sum(s.target_duration_sec for s in spec.segments) or spec.total_duration_sec
    if progress_cb:
        progress_cb(
            8.0,
            f"Đang render 1.0x ({len(spec.segments)} đoạn sạch, {total_keep_dur:.1f}s @ {target_fps}fps, {enc_name})...",
        )
    try:
        run_ffmpeg(args, duration_sec=total_keep_dur, progress_cb=progress_cb, timeout=300)
    except RuntimeError:
        if enc_name == "libx264":
            raise
        if progress_cb:
            progress_cb(10.0, f"Encoder {enc_name} không tương thích luồng này, tự động fallback libx264 superfast...")
        sw_args = build_instant_ffmpeg_command(
            spec,
            out_file,
            resolution=resolution,
            source_video_override=cfr_src,
            force_software=True,
        )
        run_ffmpeg(sw_args, duration_sec=total_keep_dur, progress_cb=progress_cb, timeout=300)
    if progress_cb:
        progress_cb(100.0, f"Hoàn tất render Preview MP4 ({total_keep_dur:.1f}s).")
    return out_file
