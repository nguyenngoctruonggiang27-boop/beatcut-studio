# BeatCut-Engine — Project Map

> **LUẬT BẮT BUỘC CHO MỌI AGENT:** Luôn đọc `PROJECT_MAP.md` trước tiên, chỉ mở đúng file liên quan, cấm đọc toàn bộ file lớn khi chưa tìm đúng hàm (dùng search/grep tìm symbol trước, chỉ đọc đúng đoạn cần thiết).

## 1. Audio / Beat / OBS Ingest
- **Python Beat & Audio**: `beat_engine/analyzer.py`, `beat_engine/music_scanner.py`
- **Python Detectors & OBS**: `detector/obs_audio_ingest.py`, `detector/neural_music.py`, `detector/foote_drop.py`, `detector/av_sync.py`, `detector/signals.py`, `detector/fusion.py`, `detector/lyrics_pc.py`, `detector/banner_cutter.py`, `detector/proxy_stream.py`, `detector/template_grabber.py`
- **Web Audio & Demux**: `web-hw/src/engine/audioEngine.ts`, `aiMusicDirector.ts`, `musicTelemetry.ts`, `beatChoreographer.ts`, `sfxSynth.ts`, `aacUtils.ts`, `nativeAac.ts`, `demuxer.ts`, `videoDecoderFallback.ts`

## 2. WebGL2 / GPU Renderer & Video Assembler
- **WebGL2 Shaders & FX**: `web-hw/src/gpu/colorShader.ts`, `photoMotionShader.ts`, `capcutFxModules.ts`, `captionRenderer.ts`, `cubeParser.ts`
- **Web Export & Color Guard**: `web-hw/src/engine/exporter.ts`, `colorPipelineGuard.ts`
- **Python FFmpeg / LUT / CapCut**: `assembler/linear_renderer.py`, `dual_photo_renderer.py`, `preview_renderer.py`, `encoder.py`, `color_filters.py`, `lut_generator.py`, `aligner.py`, `styles.py`, `capcut_injector.py`, `capcut_schema.py`, `presets/luts/ig_plum_rose_matte.cube`

## 3. Timeline / Templates / AI Director
- **Timeline & State**: `web-hw/src/engine/studioTimelineStore.ts`, `studioTypes.ts`, `keyframeTimeline.ts`, `storage.ts`, `types.ts`
- **Templates & Blueprints**: `web-hw/src/engine/templateLibrary.ts`, `templateGenerator.ts`, `userTemplates.ts`, `referenceBlueprint.json`, `presets/games/` (`freefire_headshot.json`, `lienquan_kill.json`, `zero_setup_auto.json`), `schemas/timeline_spec.json`, `core/models.py`
- **AI Directors & Captions**: `web-hw/src/engine/aiDirector.ts`, `autoDirector.ts`, `deepseekDirector.ts`, `captionEngine.ts`, `bannerDetector.ts`, `scripts/analyze_reference_pack.py`

## 4. UI Mobile & Desktop
- **Mobile / Web-HW PWA (Vite + TS)**: `web-hw/index.html`, `web-hw/src/main.ts`, `web-hw/src/pcBridge.ts`, `web-hw/src/ui/` (`studioEditorUi.ts`, `styles.css`, `sliderDebounce.ts`, `timingSync.ts`), `web-hw/public/` (`manifest.json`, `sw.js`, `sfx/`), `web-hw/vite.config.ts`, `vite.pc.config.ts`
- **Desktop / PC WebUI**: `webui/index.html`, `app.js`, `styles.css`, `timeline.js`, `roi.js`, `manifest.json`, `sw.js`, `webui/static/dual_hw_bridge.js`

## 5. Python Server, Watcher & Bootstrap
- **Server**: `server/app.py`, `server/sessions.py`, `server/tunnel.py`
- **Watcher & Bootstrap**: `watcher/folder_watcher.py`, `bootstrap/launcher.py`, `ensure_ffmpeg.py`, `ffmpeg_utils.py`, `safe_fs.py`, `shortcut.py`
- **Entry & Deploy**: `Chay_BeatCut.bat`, `Dockerfile`, `pyproject.toml`, `requirements.txt`, `SPEC.md`, `README_DEPLOY.md`

## 6. Tests
- **Python (pytest)**: `tests/conftest.py` + 19 suites (`test_api_and_watcher.py`, `test_obs_audio_ingest.py`, `test_audio_offset_sync.py`, `test_sync_accuracy.py`, `test_autosync_and_filters.py`, `test_neural_music.py`, `test_capcut_injector.py`, `test_capcut_integrity.py`, `test_ig_plum_rose_lut.py`, `test_single_pass_color_grading.py`, `test_pc_dual_photo_and_ux.py`, `test_dom_id_integrity.py`, `test_instant_clean_cut.py`, `test_vfr_and_proxy.py`, `test_edge_and_progress.py`, `test_practical_upgrades.py`, `test_pwa_sessions_pin.py`, `test_perf_and_hf_deploy.py`, `test_ram_and_zombies.py`)
- **Web-HW (vitest)**: `web-hw/src/__tests__/` (`aiDirector.test.ts`, `core.test.ts`, `mobileHotfix.test.ts`, `studioTimelineStore.test.ts`, `templateEngine.test.ts`)

## 7. Skills & Ignore
- **Workspace Skills**: `.agents/skills/ui-ux-pro-max/SKILL.md`
- **Ignore Rules**: `.antigravityignore` (bỏ qua media, weights, cache, `temp_work/`, `.beatcut_trash/`, `node_modules/`, `dist/`)
