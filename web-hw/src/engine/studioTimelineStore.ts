import { buildDualPhotoTimeline, evaluateDualPhotoFrame } from "./keyframeTimeline";
import { SFX_CATALOG, type SfxId } from "./sfxSynth";
import type {
  StudioAudioTrack,
  StudioCaptionBlock,
  StudioEffectBlock,
  StudioEffectType,
  StudioMediaClip,
  StudioMotionKeyframe,
  StudioSfxBlock,
} from "./studioTypes";
import type { TemplateBlueprint } from "./templateLibrary";
import type {
  CaptionCue,
  ColorFilterId,
  DualPhotoFrameState,
  EditRecipe,
  FullTrackDualAnalysis,
  Photo1MotionStrength,
  PulseStrength,
  TransitionStyle,
} from "./types";

export interface EditProject {
  templateId: string;
  templateName: string;
  durationSec: number;
  recipe: EditRecipe;
  vignetteEnabled: boolean;
  photo2KeepOriginalColor: boolean;
  photo2SmoothTilt: boolean;
  transitionStyle: TransitionStyle;
  photo1Motion: Photo1MotionStrength;
  flashIntensity: number;
  pulseStrength: PulseStrength;
  snapEnabled: boolean;
  mediaClips: StudioMediaClip[];
  effectBlocks: StudioEffectBlock[];
  captionBlocks: StudioCaptionBlock[];
  audioTrack: StudioAudioTrack;
  sfxBlocks: StudioSfxBlock[];
}

export type StudioSelection =
  | { track: "media"; id: string }
  | { track: "effect"; id: string }
  | { track: "caption"; id: string }
  | { track: "sfx"; id: string }
  | { track: "audio" };

export interface EvaluatedProjectFrame {
  frameState: DualPhotoFrameState;
  colorFilter: ColorFilterId;
  colorIntensity: number;
  activeClipId: string | null;
  captions: CaptionCue[];
}

const MAX_HISTORY = 50;

function cloneProject(p: EditProject): EditProject {
  return JSON.parse(JSON.stringify(p)) as EditProject;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function easeSmoothCapCut(u: number): number {
  const c = clamp(u, 0, 1);
  return 1 - Math.pow(1 - c, 2.4);
}

const EFFECT_LABELS: Record<StudioEffectType, string> = {
  beat_flash: "Nháy theo nhịp",
  film_burn: "Cháy phim cam",
  film_dust: "Hạt bụi lấp lánh",
  bw_tint: "Đen trắng",
  glitch_wave: "Nhiễu sóng",
  grid_9: "Chia 9 ô",
};

function makeId(prefix: string, idx: number): string {
  return `${prefix}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
}

export function buildProjectFromTemplate(
  blueprint: TemplateBlueprint,
  analysis: FullTrackDualAnalysis,
  recipe: EditRecipe,
  photoCount: number,
  existingCaptions?: CaptionCue[],
  existingAudioMeta?: {
    name?: string;
    waveformPeaks?: number[];
    volume?: number;
    loopShortMusic?: boolean;
  }
): EditProject {
  const dur = Math.max(1.5, round3(analysis.clipDurationSec || 20));
  const dropTime = clamp(round3(analysis.dropTime || dur * 0.35), 0.3, Math.max(0.35, dur - 0.3));
  const safePhotos = Math.max(1, Math.min(5, Math.round(photoCount || 2)));

  // Build media clips
  const mediaClips: StudioMediaClip[] = [];
  const cuts: { start: number; end: number; photoIndex: number; trans: TransitionStyle }[] = [];

  if (blueprint.rapidCutBeats && safePhotos >= 2) {
    const postKicks = (analysis.kickTimes ?? []).filter((t) => t > dropTime + 0.25 && t < dur - 0.35);
    const points: number[] = [0, dropTime];
    const step = Math.max(2, blueprint.rapidCutBeats);
    for (let i = step; i < postKicks.length; i += step) {
      points.push(round3(postKicks[i]));
    }
    let idx = 0;
    for (let i = 0; i < points.length; i++) {
      const s = points[i];
      const e = i + 1 < points.length ? points[i + 1] : dur;
      if (e - s < 0.2) continue;
      cuts.push({
        start: s,
        end: e,
        photoIndex: i === 0 ? 0 : ((idx % Math.max(1, safePhotos - 1)) + 1) % safePhotos,
        trans: i === 0 ? "none" : blueprint.transitionStyle,
      });
      if (i > 0) idx++;
    }
  } else {
    cuts.push({ start: 0, end: dropTime, photoIndex: 0, trans: "none" });
    if (safePhotos <= 2) {
      cuts.push({
        start: dropTime,
        end: dur,
        photoIndex: safePhotos >= 2 ? 1 : 0,
        trans: blueprint.transitionStyle,
      });
    } else {
      const remaining = dur - dropTime;
      const sliceCount = Math.min(safePhotos - 1, Math.max(1, Math.floor(remaining / 2.2)));
      const sliceDur = remaining / sliceCount;
      for (let i = 0; i < sliceCount; i++) {
        const s = i === 0 ? dropTime : round3(dropTime + i * sliceDur);
        const e = i === sliceCount - 1 ? dur : round3(dropTime + (i + 1) * sliceDur);
        cuts.push({
          start: s,
          end: e,
          photoIndex: Math.min(safePhotos - 1, i + 1),
          trans: i === 0 ? blueprint.transitionStyle : "soft_blur",
        });
      }
    }
  }

  cuts.forEach((c, i) => {
    const colorFilter =
      i > 0 && blueprint.photo2KeepOriginalColor ? "none" : blueprint.colorFilter;
    const colorIntensity =
      i > 0 && blueprint.photo2KeepOriginalColor ? 0 : blueprint.colorIntensity;
    mediaClips.push({
      id: `clip_${i + 1}`,
      photoIndex: c.photoIndex,
      label: `Ảnh ${c.photoIndex + 1}`,
      startSec: round3(c.start),
      endSec: round3(c.end),
      transitionIn: c.trans,
      colorFilter,
      colorIntensity,
      opacity: 1,
      keyframes: [],
    });
  });

  // Build effect blocks matching the blueprint
  const effectBlocks: StudioEffectBlock[] = [];
  if (blueprint.fxFlags.filmBurn) {
    effectBlocks.push({
      id: "fx_film_burn",
      type: "film_burn",
      label: EFFECT_LABELS.film_burn,
      startSec: 0,
      endSec: round3(Math.min(dur, Math.max(1.2, dropTime * 0.85))),
      strength: 0.78,
      beatFlashAmount: blueprint.flashIntensity,
    });
  }
  if (blueprint.fxFlags.bwIntro) {
    effectBlocks.push({
      id: "fx_bw_intro",
      type: "bw_tint",
      label: EFFECT_LABELS.bw_tint,
      startSec: 0,
      endSec: round3(Math.max(0.4, dropTime - 0.02)),
      strength: 1.0,
      beatFlashAmount: blueprint.flashIntensity,
    });
  }
  if (blueprint.fxFlags.filmDust) {
    effectBlocks.push({
      id: "fx_film_dust",
      type: "film_dust",
      label: EFFECT_LABELS.film_dust,
      startSec: 0,
      endSec: round3(dropTime),
      strength: 0.72,
      beatFlashAmount: blueprint.flashIntensity,
    });
  }
  if (blueprint.fxFlags.beatFlash) {
    effectBlocks.push({
      id: "fx_beat_flash",
      type: "beat_flash",
      label: EFFECT_LABELS.beat_flash,
      startSec: round3(Math.min(dur - 0.5, dropTime)),
      endSec: dur,
      strength: clamp(blueprint.flashIntensity / 1.4, 0.25, 1),
      beatFlashAmount: blueprint.flashIntensity,
    });
  }
  if (blueprint.fxFlags.grid9) {
    effectBlocks.push({
      id: "fx_grid9",
      type: "grid_9",
      label: EFFECT_LABELS.grid_9,
      startSec: round3(Math.max(0, dropTime - 0.04)),
      endSec: round3(Math.min(dur, dropTime + 1.85)),
      strength: 0.9,
      beatFlashAmount: blueprint.flashIntensity,
    });
  }
  if (blueprint.fxFlags.glitchBurst) {
    effectBlocks.push({
      id: "fx_glitch",
      type: "glitch_wave",
      label: EFFECT_LABELS.glitch_wave,
      startSec: round3(Math.max(0, dropTime - 0.35)),
      endSec: round3(Math.min(dur, dropTime + 0.45)),
      strength: 0.75,
      beatFlashAmount: blueprint.flashIntensity,
    });
  }

  // Caption blocks
  const captionBlocks: StudioCaptionBlock[] = (existingCaptions ?? []).map((c, idx) => ({
    id: `cap_${idx + 1}`,
    startSec: round3(clamp(c.start, 0, dur)),
    endSec: round3(clamp(c.end, 0.1, dur)),
    line1: c.line1,
    line2: c.line2,
    fontSizeScale: 1.0,
    yPercent: 78,
    style: blueprint.captionStyle,
  }));

  // SFX blocks anchored to Cao trào
  const sfxBlocks: StudioSfxBlock[] = [];
  if (blueprint.dropSfxId) {
    const sfxMeta = SFX_CATALOG.find((s) => s.id === blueprint.dropSfxId) ?? SFX_CATALOG[0];
    const isRiser = blueprint.dropSfxId === "riser";
    const startSec = isRiser
      ? round3(Math.max(0, dropTime - sfxMeta.durationSec + 0.05))
      : round3(Math.max(0, dropTime - 0.04));
    sfxBlocks.push({
      id: "sfx_drop_main",
      sfxId: blueprint.dropSfxId,
      label: sfxMeta.name,
      startSec,
      durationSec: sfxMeta.durationSec,
      volume: clamp(blueprint.dropSfxVolume, 0.1, 1.2),
    });
  }

  const audioTrack: StudioAudioTrack = {
    name: existingAudioMeta?.name ?? "Nhạc đang chọn",
    durationSec: dur,
    musicStartOffset: round3(analysis.musicStartOffset || 0),
    dropTime,
    bpm: Math.round(analysis.bpm || 124),
    kickTimes: [...(analysis.kickTimes ?? [])],
    motionGridTimes: [...(analysis.motionGridTimes ?? analysis.photo1KeyTimes ?? [])],
    waveformPeaks: existingAudioMeta?.waveformPeaks ? [...existingAudioMeta.waveformPeaks] : [],
    volume: existingAudioMeta?.volume ?? 0.9,
    loopShortMusic: existingAudioMeta?.loopShortMusic ?? true,
  };

  return {
    templateId: blueprint.id,
    templateName: blueprint.name,
    durationSec: dur,
    recipe,
    vignetteEnabled: blueprint.vignetteEnabled,
    photo2KeepOriginalColor: blueprint.photo2KeepOriginalColor,
    photo2SmoothTilt: blueprint.photo2SmoothTilt,
    transitionStyle: blueprint.transitionStyle,
    photo1Motion: blueprint.photo1Motion,
    flashIntensity: blueprint.flashIntensity,
    pulseStrength: blueprint.pulseStrength,
    snapEnabled: true,
    mediaClips,
    effectBlocks,
    captionBlocks,
    audioTrack,
    sfxBlocks,
  };
}

function interpolateClipKeyframes(
  keyframes: StudioMotionKeyframe[],
  tSec: number
): Partial<{
  zoom: number;
  panX: number;
  panY: number;
  rotationRad: number;
  opacity: number;
}> | null {
  if (!keyframes || keyframes.length === 0) return null;
  const sorted = [...keyframes].sort((a, b) => a.timeSec - b.timeSec);
  if (sorted.length === 1 || tSec <= sorted[0].timeSec) {
    const k = sorted[0];
    return {
      zoom: k.zoom,
      panX: k.panX,
      panY: k.panY,
      rotationRad: (k.rotationDeg * Math.PI) / 180,
      opacity: k.opacity,
    };
  }
  const last = sorted[sorted.length - 1];
  if (tSec >= last.timeSec) {
    return {
      zoom: last.zoom,
      panX: last.panX,
      panY: last.panY,
      rotationRad: (last.rotationDeg * Math.PI) / 180,
      opacity: last.opacity,
    };
  }
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (tSec >= a.timeSec && tSec <= b.timeSec) {
      const span = Math.max(1e-4, b.timeSec - a.timeSec);
      const rawU = clamp((tSec - a.timeSec) / span, 0, 1);
      const u = a.easing === "linear" ? rawU : easeSmoothCapCut(rawU);
      const lerpVal = (x: number, y: number) => x + (y - x) * u;
      return {
        zoom: lerpVal(a.zoom, b.zoom),
        panX: lerpVal(a.panX, b.panX),
        panY: lerpVal(a.panY, b.panY),
        rotationRad: (lerpVal(a.rotationDeg, b.rotationDeg) * Math.PI) / 180,
        opacity: lerpVal(a.opacity, b.opacity),
      };
    }
  }
  return null;
}

export function evaluateProjectAt(project: EditProject, tSec: number): EvaluatedProjectFrame {
  const dur = Math.max(1.0, project.durationSec);
  const t = clamp(tSec, 0, dur);
  const dropTime = project.audioTrack.dropTime;

  const baseTimeline = buildDualPhotoTimeline({
    durationSec: dur,
    dropTime,
    beatTimes: project.audioTrack.motionGridTimes.length > 0
      ? project.audioTrack.motionGridTimes
      : project.audioTrack.kickTimes,
    motionGridTimes: project.audioTrack.motionGridTimes,
    kickTimes: project.audioTrack.kickTimes,
    bpm: project.audioTrack.bpm,
    pulseStrength: project.pulseStrength,
    flashIntensity: project.flashIntensity,
    photo2KeepOriginalColor: project.photo2KeepOriginalColor,
    photo2SmoothTilt: project.photo2SmoothTilt,
    vignetteEnabled: project.vignetteEnabled,
    transitionStyle: project.transitionStyle,
    photo1MotionStrength: project.photo1Motion,
    recipe: project.recipe,
    photoCount: Math.max(1, project.mediaClips.length),
  });

  const frameState = evaluateDualPhotoFrame(baseTimeline, t);
  frameState.vignetteEnabled = project.vignetteEnabled;

  // Locate active media clip at time t
  let activeClipIdx = project.mediaClips.findIndex((c) => t >= c.startSec && t < c.endSec);
  if (activeClipIdx < 0 && project.mediaClips.length > 0) {
    activeClipIdx = t >= project.mediaClips[project.mediaClips.length - 1].startSec
      ? project.mediaClips.length - 1
      : 0;
  }
  const activeClip = activeClipIdx >= 0 ? project.mediaClips[activeClipIdx] : null;
  const nextClip = activeClipIdx >= 0 && activeClipIdx + 1 < project.mediaClips.length
    ? project.mediaClips[activeClipIdx + 1]
    : null;

  if (activeClip) {
    frameState.photoIndexA = activeClip.photoIndex;
    frameState.photoIndexB = nextClip ? nextClip.photoIndex : activeClip.photoIndex;
    frameState.activePhoto = activeClipIdx === 0 ? 1 : 2;
    frameState.filterA = activeClip.colorFilter !== "none" && activeClip.colorIntensity > 0.01;
    frameState.applyPhoto1Filter = frameState.filterA;
    frameState.photo2Filtered = Boolean(frameState.filterA);
    if (nextClip) {
      // Smooth short crossfade near clip boundary if not handled at drop
      const distToEnd = activeClip.endSec - t;
      if (Math.abs(activeClip.endSec - dropTime) > 0.15) {
        frameState.photoMix = distToEnd <= 0.03 ? clamp((0.03 - distToEnd) / 0.03, 0, 1) : 0;
      }
    } else {
      frameState.photoMix = 0;
    }

    // Apply clip opacity + user keyframe motion overrides
    frameState.fadeAlpha = clamp(frameState.fadeAlpha * clamp(activeClip.opacity, 0, 1), 0, 1);
    const kfVal = interpolateClipKeyframes(activeClip.keyframes, t);
    if (kfVal) {
      frameState.scale = clamp(kfVal.zoom ?? frameState.scale, 0.85, 2.5);
      frameState.visualZoom = frameState.scale;
      frameState.offsetX = clamp((kfVal.panX ?? 0) + frameState.offsetX * 0.25, -0.45, 0.45);
      frameState.offsetY = clamp((kfVal.panY ?? 0) + frameState.offsetY * 0.25, -0.45, 0.45);
      frameState.rotationRad = kfVal.rotationRad ?? frameState.rotationRad;
      frameState.fadeAlpha = clamp(frameState.fadeAlpha * clamp(kfVal.opacity ?? 1, 0, 1), 0, 1);
    }
  }

  // Apply active effect blocks
  let hasBeatFlashBlock = false;
  let blockFlashGain = project.flashIntensity;
  let filmBurn = 0;
  let filmDust = 0;
  let bwAmount = 0;
  let glitchAmount = 0;
  let gridMode = 0;

  for (const fx of project.effectBlocks) {
    if (t < fx.startSec || t > fx.endSec) continue;
    const str = clamp(fx.strength, 0, 1);
    if (fx.type === "beat_flash") {
      hasBeatFlashBlock = true;
      blockFlashGain = Math.max(0.1, fx.beatFlashAmount);
    } else if (fx.type === "film_burn") {
      const span = Math.max(0.2, fx.endSec - fx.startSec);
      const u = clamp((t - fx.startSec) / span, 0, 1);
      filmBurn = Math.max(filmBurn, str * Math.sin(Math.PI * Math.pow(u, 0.7)) * 0.85);
    } else if (fx.type === "film_dust") {
      filmDust = Math.max(filmDust, str * 0.75);
    } else if (fx.type === "bw_tint") {
      bwAmount = Math.max(bwAmount, str);
    } else if (fx.type === "glitch_wave") {
      glitchAmount = Math.max(glitchAmount, str * 0.8);
    } else if (fx.type === "grid_9") {
      gridMode = Math.max(gridMode, str);
    }
  }

  if (!hasBeatFlashBlock && project.effectBlocks.some((b) => b.type === "beat_flash")) {
    frameState.blackFlashAlpha = 0;
  } else if (hasBeatFlashBlock) {
    const scale = clamp(blockFlashGain / Math.max(0.15, project.flashIntensity || 1), 0.1, 2.0);
    frameState.blackFlashAlpha = clamp(frameState.blackFlashAlpha * scale, 0, 0.75);
  }
  frameState.lightLeak = Math.max(frameState.lightLeak ?? 0, filmBurn);
  frameState.dustSparkle = Math.max(frameState.dustSparkle ?? 0, filmDust);
  frameState.bwAmount = Math.max(frameState.bwAmount ?? 0, bwAmount);
  frameState.glitchAmount = Math.max(frameState.glitchAmount ?? 0, glitchAmount);
  frameState.gridMode = gridMode > 0.1 ? 1 : (frameState.gridMode ?? 0);

  const captions: CaptionCue[] = project.captionBlocks.map((b) => ({
    start: b.startSec,
    end: b.endSec,
    line1: b.line1,
    line2: b.line2,
  }));

  return {
    frameState,
    colorFilter: activeClip?.colorFilter ?? "none",
    colorIntensity: activeClip?.colorIntensity ?? 0,
    activeClipId: activeClip?.id ?? null,
    captions,
  };
}

export class StudioTimelineStore {
  private project: EditProject;
  private selection: StudioSelection | null = null;
  private playheadSec = 0;
  private zoomPxPerSec = 52;
  private undoStack: EditProject[] = [];
  private redoStack: EditProject[] = [];
  private listeners = new Set<() => void>();

  constructor(initialProject: EditProject) {
    this.project = cloneProject(initialProject);
    if (this.project.mediaClips.length > 0) {
      this.selection = { track: "media", id: this.project.mediaClips[0].id };
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push(cloneProject(this.project));
    if (this.undoStack.length > MAX_HISTORY) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  getProject(): EditProject {
    return this.project;
  }

  getSelection(): StudioSelection | null {
    return this.selection;
  }

  setSelection(sel: StudioSelection | null): void {
    this.selection = sel;
    this.emit();
  }

  getPlayheadSec(): number {
    return this.playheadSec;
  }

  setPlayheadSec(tSec: number, notify = true): void {
    const next = clamp(round3(tSec), 0, this.project.durationSec);
    if (Math.abs(next - this.playheadSec) < 1e-4) return;
    this.playheadSec = next;
    if (notify) this.emit();
  }

  getZoomPxPerSec(): number {
    return this.zoomPxPerSec;
  }

  setZoomPxPerSec(px: number): void {
    this.zoomPxPerSec = clamp(Math.round(px), 24, 160);
    this.emit();
  }

  setProject(next: EditProject, resetHistory = false): void {
    if (!resetHistory) {
      this.pushUndoSnapshot();
    } else {
      this.undoStack = [];
      this.redoStack = [];
    }
    this.project = cloneProject(next);
    if (this.project.mediaClips.length > 0) {
      this.selection = { track: "media", id: this.project.mediaClips[0].id };
    } else {
      this.selection = null;
    }
    this.playheadSec = clamp(this.playheadSec, 0, this.project.durationSec);
    this.emit();
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push(cloneProject(this.project));
    this.project = prev;
    this.emit();
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(cloneProject(this.project));
    this.project = next;
    this.emit();
    return true;
  }

  toggleSnap(): boolean {
    this.pushUndoSnapshot();
    this.project.snapEnabled = !this.project.snapEnabled;
    this.emit();
    return this.project.snapEnabled;
  }

  snapTime(tSec: number, thresholdSec = 0.14): number {
    const clamped = clamp(round3(tSec), 0, this.project.durationSec);
    if (!this.project.snapEnabled) return clamped;
    const targets = [
      0,
      this.project.durationSec,
      this.project.audioTrack.dropTime,
      ...this.project.audioTrack.kickTimes,
    ];
    let best = clamped;
    let bestDist = thresholdSec;
    for (const anchor of targets) {
      const d = Math.abs(clamped - anchor);
      if (d <= bestDist) {
        bestDist = d;
        best = round3(anchor);
      }
    }
    return best;
  }

  splitClipAt(tSec: number, clipId?: string): boolean {
    const t = this.snapTime(tSec, 0.08);
    const targetIdx = clipId
      ? this.project.mediaClips.findIndex((c) => c.id === clipId)
      : this.project.mediaClips.findIndex((c) => t > c.startSec + 0.18 && t < c.endSec - 0.18);
    if (targetIdx < 0) return false;
    const target = this.project.mediaClips[targetIdx];
    if (t <= target.startSec + 0.18 || t >= target.endSec - 0.18) return false;

    this.pushUndoSnapshot();
    const firstPart: StudioMediaClip = {
      ...cloneProject({ ...this.project, mediaClips: [target] }).mediaClips[0],
      endSec: t,
      keyframes: target.keyframes.filter((k) => k.timeSec <= t),
    };
    const secondPart: StudioMediaClip = {
      ...cloneProject({ ...this.project, mediaClips: [target] }).mediaClips[0],
      id: makeId("clip", this.project.mediaClips.length + 1),
      startSec: t,
      transitionIn: "soft_blur",
      keyframes: target.keyframes.filter((k) => k.timeSec >= t),
    };
    this.project.mediaClips.splice(targetIdx, 1, firstPart, secondPart);
    this.selection = { track: "media", id: secondPart.id };
    this.emit();
    return true;
  }

  deleteSelected(): boolean {
    const sel = this.selection;
    if (!sel) return false;
    if (sel.track === "media") {
      if (this.project.mediaClips.length <= 1) return false;
      this.pushUndoSnapshot();
      this.project.mediaClips = this.project.mediaClips.filter((c) => c.id !== sel.id);
      this.selection = { track: "media", id: this.project.mediaClips[0].id };
      this.emit();
      return true;
    }
    if (sel.track === "effect") {
      this.pushUndoSnapshot();
      this.project.effectBlocks = this.project.effectBlocks.filter((b) => b.id !== sel.id);
      this.selection = null;
      this.emit();
      return true;
    }
    if (sel.track === "caption") {
      this.pushUndoSnapshot();
      this.project.captionBlocks = this.project.captionBlocks.filter((b) => b.id !== sel.id);
      this.selection = null;
      this.emit();
      return true;
    }
    if (sel.track === "sfx") {
      this.pushUndoSnapshot();
      this.project.sfxBlocks = this.project.sfxBlocks.filter((b) => b.id !== sel.id);
      this.selection = null;
      this.emit();
      return true;
    }
    return false;
  }

  updateClip(clipId: string, patch: Partial<StudioMediaClip>, recordUndo = true): void {
    const idx = this.project.mediaClips.findIndex((c) => c.id === clipId);
    if (idx < 0) return;
    if (recordUndo) this.pushUndoSnapshot();
    this.project.mediaClips[idx] = { ...this.project.mediaClips[idx], ...patch };
    this.emit();
  }

  moveOrTrimBlock(
    track: "media" | "effect" | "caption" | "sfx",
    id: string,
    newStart: number,
    newEnd: number,
    recordUndo = true
  ): void {
    const dur = this.project.durationSec;
    const s = clamp(this.snapTime(newStart), 0, Math.max(0, dur - 0.15));
    const e = clamp(this.snapTime(newEnd), s + 0.15, dur);
    if (recordUndo) this.pushUndoSnapshot();
    if (track === "media") {
      const item = this.project.mediaClips.find((x) => x.id === id);
      if (item) {
        item.startSec = round3(s);
        item.endSec = round3(e);
      }
    } else if (track === "effect") {
      const item = this.project.effectBlocks.find((x) => x.id === id);
      if (item) {
        item.startSec = round3(s);
        item.endSec = round3(e);
      }
    } else if (track === "caption") {
      const item = this.project.captionBlocks.find((x) => x.id === id);
      if (item) {
        item.startSec = round3(s);
        item.endSec = round3(e);
      }
    } else if (track === "sfx") {
      const item = this.project.sfxBlocks.find((x) => x.id === id);
      if (item) {
        item.startSec = round3(clamp(s, 0, Math.max(0, dur - 0.1)));
      }
    }
    this.emit();
  }

  toggleMotionKeyframe(
    clipId: string,
    tSec: number,
    values?: Partial<Omit<StudioMotionKeyframe, "timeSec">>
  ): boolean {
    const clip = this.project.mediaClips.find((c) => c.id === clipId);
    if (!clip) return false;
    const t = round3(clamp(tSec, clip.startSec, clip.endSec));
    this.pushUndoSnapshot();
    const existingIdx = clip.keyframes.findIndex((k) => Math.abs(k.timeSec - t) <= 0.08);
    if (existingIdx >= 0 && !values) {
      clip.keyframes.splice(existingIdx, 1);
      this.emit();
      return false;
    }
    const base: StudioMotionKeyframe = {
      timeSec: t,
      zoom: values?.zoom ?? 1.12,
      panX: values?.panX ?? 0,
      panY: values?.panY ?? 0,
      rotationDeg: values?.rotationDeg ?? 0,
      opacity: values?.opacity ?? clip.opacity,
      easing: values?.easing ?? "smooth",
    };
    if (existingIdx >= 0) {
      clip.keyframes[existingIdx] = { ...clip.keyframes[existingIdx], ...base };
    } else {
      clip.keyframes.push(base);
      clip.keyframes.sort((a, b) => a.timeSec - b.timeSec);
    }
    this.emit();
    return true;
  }

  setKeyframeEasing(clipId: string, tSec: number, easing: "smooth" | "linear"): void {
    const clip = this.project.mediaClips.find((c) => c.id === clipId);
    if (!clip) return;
    this.pushUndoSnapshot();
    const near = clip.keyframes.find((k) => Math.abs(k.timeSec - tSec) <= 0.12);
    if (near) {
      near.easing = easing;
    } else {
      clip.keyframes.forEach((k) => {
        k.easing = easing;
      });
    }
    this.emit();
  }

  toggleKickAt(tSec: number): boolean {
    const t = round3(clamp(tSec, 0.1, this.project.durationSec - 0.1));
    this.pushUndoSnapshot();
    const idx = this.project.audioTrack.kickTimes.findIndex((k) => Math.abs(k - t) <= 0.11);
    if (idx >= 0) {
      this.project.audioTrack.kickTimes.splice(idx, 1);
      this.emit();
      return false;
    }
    this.project.audioTrack.kickTimes.push(t);
    this.project.audioTrack.kickTimes.sort((a, b) => a - b);
    this.emit();
    return true;
  }

  setDropTime(tSec: number): void {
    const nextDrop = round3(clamp(tSec, 0.3, Math.max(0.4, this.project.durationSec - 0.3)));
    this.pushUndoSnapshot();
    this.project.audioTrack.dropTime = nextDrop;
    if (this.project.mediaClips.length >= 2) {
      this.project.mediaClips[0].endSec = nextDrop;
      this.project.mediaClips[1].startSec = nextDrop;
    }
    this.emit();
  }

  addEffectBlock(type: StudioEffectType, startSec: number): StudioEffectBlock {
    this.pushUndoSnapshot();
    const s = round3(clamp(this.snapTime(startSec), 0, Math.max(0, this.project.durationSec - 0.6)));
    const e = round3(Math.min(this.project.durationSec, s + 2.4));
    const block: StudioEffectBlock = {
      id: makeId("fx", this.project.effectBlocks.length + 1),
      type,
      label: EFFECT_LABELS[type],
      startSec: s,
      endSec: e,
      strength: 0.78,
      beatFlashAmount: this.project.flashIntensity,
    };
    this.project.effectBlocks.push(block);
    this.selection = { track: "effect", id: block.id };
    this.emit();
    return block;
  }

  updateEffectBlock(id: string, patch: Partial<StudioEffectBlock>, recordUndo = true): void {
    const item = this.project.effectBlocks.find((b) => b.id === id);
    if (!item) return;
    if (recordUndo) this.pushUndoSnapshot();
    Object.assign(item, patch);
    this.emit();
  }

  addCaptionBlock(startSec: number, line1 = "Dòng chữ trên", line2 = "~ dòng cảm xúc ~"): StudioCaptionBlock {
    this.pushUndoSnapshot();
    const s = round3(clamp(this.snapTime(startSec), 0, Math.max(0, this.project.durationSec - 0.6)));
    const e = round3(Math.min(this.project.durationSec, s + 2.5));
    const block: StudioCaptionBlock = {
      id: makeId("cap", this.project.captionBlocks.length + 1),
      startSec: s,
      endSec: e,
      line1,
      line2,
      fontSizeScale: 1.0,
      yPercent: 78,
      style: "classic",
    };
    this.project.captionBlocks.push(block);
    this.selection = { track: "caption", id: block.id };
    this.emit();
    return block;
  }

  updateCaptionBlock(id: string, patch: Partial<StudioCaptionBlock>, recordUndo = true): void {
    const item = this.project.captionBlocks.find((b) => b.id === id);
    if (!item) return;
    if (recordUndo) this.pushUndoSnapshot();
    Object.assign(item, patch);
    this.emit();
  }

  addSfxBlock(sfxId: SfxId, startSec: number): StudioSfxBlock {
    this.pushUndoSnapshot();
    const meta = SFX_CATALOG.find((x) => x.id === sfxId) ?? SFX_CATALOG[0];
    const s = round3(clamp(this.snapTime(startSec), 0, Math.max(0, this.project.durationSec - 0.15)));
    const block: StudioSfxBlock = {
      id: makeId("sfx", this.project.sfxBlocks.length + 1),
      sfxId: meta.id,
      label: meta.name,
      startSec: s,
      durationSec: meta.durationSec,
      volume: 0.78,
    };
    this.project.sfxBlocks.push(block);
    this.selection = { track: "sfx", id: block.id };
    this.emit();
    return block;
  }

  updateSfxBlock(id: string, patch: Partial<StudioSfxBlock>, recordUndo = true): void {
    const item = this.project.sfxBlocks.find((b) => b.id === id);
    if (!item) return;
    if (recordUndo) this.pushUndoSnapshot();
    if (patch.sfxId) {
      const meta = SFX_CATALOG.find((x) => x.id === patch.sfxId);
      if (meta) {
        item.label = meta.name;
        item.durationSec = meta.durationSec;
      }
    }
    Object.assign(item, patch);
    this.emit();
  }
}
