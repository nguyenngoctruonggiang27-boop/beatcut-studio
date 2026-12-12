# BeatCut Studio — Technical Specification (`SPEC.md`)

## 1. Kiến trúc tổng thể & Ràng buộc cứng
- **Tên dự án**: BeatCut Studio (AI Auto-Clipper, Drill Beat-Sync & CapCut PC Injector)
- **Môi trường mục tiêu**: Windows 10/11, CPU-Only (không cần GPU rời), Python 3.10+ (đã kiểm thử Python 3.15.2 trong `.venv`), đường dẫn hỗ trợ khoảng trắng và tiếng Việt Unicode.
- **Đỉnh RAM (RSS)**: `< 500 MB` trong toàn bộ pipeline nhờ streaming FFmpeg stdout pipe theo chunk (`<= 480p @ 10fps` cho Stage-1 detection, window 0.5s @ 60fps cho Stage-2 refinement, segment-by-segment encoding cho Preview MP4).
- **Cấm tuyệt đối `moviepy`**: Toàn bộ decode/probe/render sử dụng `ffmpeg` / `ffprobe` qua `bootstrap/ffmpeg_utils.py` (`ProcessRegistry` chống zombie, `shell=False`, `stdin=DEVNULL`).
- **Độ chính xác đồng bộ**: Chuẩn hóa VFR -> CFR 60fps (`-r 60 -fps_mode cfr -video_track_timescale 60000`), không dùng `-c copy` tại điểm cắt, sai số `Impact-to-Drop <= 16.67 ms` (1 frame @ 60fps).
- **An toàn dữ liệu**: Mọi thao tác xóa file tạm dùng `bootstrap/safe_fs.py::safe_delete_temp` (đưa vào `.beatcut_trash/`). Trước khi ghi `root_meta_info.json` của CapCut PC, bắt buộc backup `root_meta_info.json.<YYYYMMDD_HHMMSS>.bak` và dùng atomic `os.replace`.

## 2. Hợp đồng dữ liệu (`schemas/timeline_spec.json` & `core/models.py`)
Tất cả các module giao tiếp bằng Pydantic models khớp 1:1 với `schemas/timeline_spec.json`:
- `MediaInfo`: `path`, `duration_sec`, `width`, `height`, `fps`, `is_vfr`, `has_audio`, `sample_rate`
- `BeatEvent`: `timestamp_sec`, `timestamp_us`, `strength` (0..1), `kind` (`MEGA_DROP` | `MAIN_BEAT` | `SUB_BEAT`)
- `BeatAnalysisResult`: `audio_path`, `duration_sec`, `bpm`, `downbeats_sec`, `beats`, `waveform_peaks` (2000 điểm 0..1)
- `HighlightEvent`: `id`, `t_impact_sec`, `t_impact_us`, `score` (0..1), `source_kind` (`roi` | `audio` | `fusion` | `action_spike` | `manual`), `enabled`
- `ROIPreset`: `name`, `display_name`, `game`, `roi_norm` (`x, y, w, h` in `0..1`), `template_path`, `match_threshold`, `hsv_ranges`
- `VelocityPoint`: `x` (normalized timeline pos `0..1`), `y` (speed multiplier e.g. `0.5`, `1.35`, `1.0`)
- `TimelineSegment`:
  - `segment_id`, `highlight_id`, `beat_kind`
  - `source_start_sec`, `source_duration_sec`, `source_impact_sec`
  - `target_start_sec`, `target_duration_sec`, `target_impact_sec`
  - `source_start_us`, `source_duration_us`, `source_impact_us` (`int`, `round(sec * 1_000_000)`)
  - `target_start_us`, `target_duration_us`, `target_impact_us` (`int`)
  - `speed_curve: list[VelocityPoint]`, `effects` (`flash`, `zoom_punch`, `shake`, `crop_9_16`, `crosshair_x`, `crosshair_y`)
- `TimelineSpec`:
  - `schema_version`: `"1.0.0"`, `fps`: `60`, `style_preset`: `clean_beat_sync | drill_velocity_pro | hard_bass_shake | tiktok_9_16_autofocus`
  - `video: MediaInfo`, `audio: MediaInfo`, `audio_offset_sec`, `total_duration_sec`, `total_duration_us`
  - `segments`, `beats`, `highlights`

## 3. Hợp đồng 5 Module
1. **`bootstrap/` & `Chay_BeatCut.bat`**:
   - `ensure_ffmpeg.py`: ưu tiên `./bin/ffmpeg.exe` & `./bin/ffprobe.exe`, tự tải gyan.dev/BtbN nếu chưa có.
   - `launcher.py`: tìm port trống trên `127.0.0.1`, chạy FastAPI/Uvicorn, mở Chrome/Edge `--app=http://127.0.0.1:<port>`.
   - `shortcut.py`: tạo `webui/static/icon.ico` & shortcut `.lnk` trên Desktop.
2. **`detector/`**:
   - Stage 1: pipe FFmpeg `<= 480p @ 10fps` + audio RMS/transient envelope + motion/flash delta + ROI `matchTemplate` + HSV burst.
   - Stage 2: refine cửa sổ `±0.25s` quanh mỗi ứng viên ở **60fps** để khóa `t_impact` chính xác từng frame (`<= 16.67ms`).
   - `template_grabber.py`: cắt frame + lưu preset ROI vào `presets/games/<name>.json`.
3. **`beat_engine/`**:
   - Decode mono 22050Hz f32le via FFmpeg pipe -> `librosa.effects.hpss` (lấy `y_percussive`) -> Butterworth bandpass `30–150Hz` (`sosfiltfilt`) -> `onset_strength(hop_length=128)` (có fallback broadband percussive nếu tín hiệu test không có sub-bass) -> tinh chỉnh đỉnh lên mép onset -> phân loại `MEGA_DROP` / `MAIN_BEAT` / `SUB_BEAT` + `waveform_peaks`.
4. **`assembler/`**:
   - `aligner.py`: Khớp `t_impact` vào lưới 60fps của `MEGA_DROP` / `MAIN_BEAT`, tính tích phân giải tích cho speed-ramp `0.5x -> 1.35x -> 1.0x` để `source_impact` ánh xạ vào `target_impact` với sai số 0 frame.
   - `preview_renderer.py`: Render từng segment CFR 60fps bằng FFmpeg -> concat -> mux audio -> gửi tiến độ `%` qua WebSocket.
   - `capcut_injector.py`: Đọc cấu trúc từ draft CapCut hiện có (hoặc schema mặc định CapCut 9.8), backup `root_meta_info.json`, ghi `draft_content.json` + `draft_meta_info.json` + `draft_cover.jpg` với đầy đủ UUID tham chiếu chéo, microsecond `1s = 1_000_000`, `curve_speed`, `common_keyframes` zoom/shake, `time_marks` & `beats`.
5. **`server/`, `watcher/`, `webui/`**:
   - WebSocket `/ws/status` telemetry 1s + auto-shutdown sau 4s mất kết nối (khi Watch Folder tắt và không bật `--no-autoshutdown`).
   - Watch Folder `./drop_zone/` tự động ghép cặp video + nhạc, xử lý và đẩy thẳng sang CapCut + Windows Toast Notification.
   - UI Dark Mode 3 vùng (`#0f1115`), 100% tiếng Việt, Canvas 2D waveform & markers tương tác, công cụ khoanh ROI trực tiếp.
