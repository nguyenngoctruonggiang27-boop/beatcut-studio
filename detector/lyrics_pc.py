"""Subprocess-isolated local Vietnamese/English lyric transcription via faster-whisper."""

from __future__ import annotations

import argparse
import gc
import importlib.util
import inspect
import json
import uuid
from pathlib import Path
from typing import Any

from bootstrap.ffmpeg_utils import run_ffmpeg
from bootstrap.safe_fs import PROJECT_ROOT, atomic_write_json, ensure_dir, safe_delete_temp
from detector.neural_music import SequentialSubprocessRunner


def transcribe_clip_local(
    audio_path: str | Path,
    *,
    start_sec: float = 0.0,
    duration_sec: float = 20.0,
    model_size: str = "base",
    language: str = "vi",
) -> list[dict[str, Any]]:
    """Trim [start_sec, start_sec + duration_sec] via FFmpeg and transcribe on CPU int8."""
    if importlib.util.find_spec("faster_whisper") is None:
        raise RuntimeError(
            "Chưa cài faster-whisper. Chạy: .venv\\Scripts\\pip install faster-whisper (hoặc dán lời / .lrc trực tiếp)."
        )

    src = Path(audio_path)
    if not src.is_file():
        raise FileNotFoundError(f"Không tìm thấy file âm thanh: {src}")

    start_val = max(0.0, float(start_sec))
    dur_val = max(0.5, float(duration_sec))
    chosen_model = "small" if str(model_size).strip().lower() == "small" else "base"

    tmp_dir = ensure_dir(PROJECT_ROOT / "temp_work" / f"lyrics_slice_{uuid.uuid4().hex[:8]}")
    slice_wav = tmp_dir / "clip_16k.wav"

    try:
        run_ffmpeg(
            [
                "-y",
                "-ss",
                f"{start_val:.3f}",
                "-t",
                f"{dur_val:.3f}",
                "-i",
                str(src),
                "-vn",
                "-sn",
                "-dn",
                "-acodec",
                "pcm_s16le",
                "-ar",
                "16000",
                "-ac",
                "1",
                str(slice_wav),
            ],
            timeout=60,
        )

        from faster_whisper import WhisperModel  # type: ignore

        model = WhisperModel(
            chosen_model,
            device="cpu",
            compute_type="int8",
            cpu_threads=4,
        )

        transcribe_kwargs: dict[str, Any] = {
            "vad_filter": True,
            "word_timestamps": True,
            "language": language or "vi",
        }
        try:
            sig = inspect.signature(model.transcribe)
            if "batch_size" in sig.parameters:
                transcribe_kwargs["batch_size"] = 1
        except (TypeError, ValueError):
            pass

        segments_iter, _info = model.transcribe(str(slice_wav), **transcribe_kwargs)
        results: list[dict[str, Any]] = []
        for seg in segments_iter:
            text = str(getattr(seg, "text", "") or "").strip()
            if not text:
                continue
            s_rel = round(float(getattr(seg, "start", 0.0)), 3)
            e_rel = round(float(getattr(seg, "end", s_rel + 0.2)), 3)
            item: dict[str, Any] = {
                "start": s_rel,
                "end": e_rel,
                "globalStart": round(start_val + s_rel, 3),
                "globalEnd": round(start_val + e_rel, 3),
                "text": text,
            }
            raw_words = getattr(seg, "words", None)
            if raw_words:
                item["words"] = [
                    {
                        "start": round(float(getattr(w, "start", s_rel)), 3),
                        "end": round(float(getattr(w, "end", e_rel)), 3),
                        "word": str(getattr(w, "word", "") or "").strip(),
                    }
                    for w in raw_words
                    if str(getattr(w, "word", "") or "").strip()
                ]
            results.append(item)

        del model
        gc.collect()
        return results
    finally:
        if tmp_dir.exists():
            safe_delete_temp(tmp_dir)


def transcribe_clip_subprocess(
    audio_path: str | Path,
    *,
    start_sec: float = 0.0,
    duration_sec: float = 20.0,
    model_size: str = "base",
    language: str = "vi",
) -> dict[str, Any]:
    """Run faster-whisper transcription in a short-lived isolated subprocess so OS reclaims 100% RAM."""
    if importlib.util.find_spec("faster_whisper") is None:
        raise RuntimeError(
            "Chưa cài faster-whisper. Chạy: .venv\\Scripts\\pip install faster-whisper (hoặc dán lời / .lrc trực tiếp)."
        )

    src = Path(audio_path)
    if not src.is_file():
        raise FileNotFoundError(f"Không tìm thấy file âm thanh: {src}")

    chosen_model = "small" if str(model_size).strip().lower() == "small" else "base"
    tmp_dir = ensure_dir(PROJECT_ROOT / "temp_work" / f"lyrics_sub_{uuid.uuid4().hex[:8]}")
    out_json = tmp_dir / "lyrics.json"

    runner = SequentialSubprocessRunner()
    try:
        proc_stats = runner.run(
            "detector.lyrics_pc",
            [
                "--audio",
                str(src),
                "--start",
                f"{max(0.0, float(start_sec)):.3f}",
                "--duration",
                f"{max(0.5, float(duration_sec)):.3f}",
                "--model",
                chosen_model,
                "--language",
                str(language or "vi"),
                "--output",
                str(out_json),
            ],
        )
        payload = json.loads(out_json.read_text(encoding="utf-8"))
        return {
            "segments": payload.get("segments", []),
            "model": chosen_model,
            "startSec": round(max(0.0, float(start_sec)), 3),
            "durationSec": round(max(0.5, float(duration_sec)), 3),
            "stageStats": {
                "elapsed_sec": proc_stats["elapsed_sec"],
                "peak_rss_mb": proc_stats["peak_rss_mb"],
                "parent_rss_delta_mb": proc_stats["parent_rss_delta_mb"],
            },
        }
    finally:
        if tmp_dir.exists():
            safe_delete_temp(tmp_dir)


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="BeatCut Subprocess Whisper Lyrics Extractor")
    parser.add_argument("--audio", required=True)
    parser.add_argument("--start", type=float, default=0.0)
    parser.add_argument("--duration", type=float, default=20.0)
    parser.add_argument("--model", default="base", choices=("base", "small"))
    parser.add_argument("--language", default="vi")
    parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)

    segments = transcribe_clip_local(
        args.audio,
        start_sec=args.start,
        duration_sec=args.duration,
        model_size=args.model,
        language=args.language,
    )
    atomic_write_json(
        args.output,
        {
            "model": args.model,
            "startSec": round(max(0.0, float(args.start)), 3),
            "durationSec": round(max(0.5, float(args.duration)), 3),
            "segments": segments,
        },
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
