export interface TimeInterval {
  start: number;
  end: number;
  label: string;
}

export type ColorFilterId =
  | "ig_plum_rose_matte"
  | "film_vintage_sharp"
  | "film_cool"
  | "none"
  | "ig_mist_pink"
  | "ig_dark_ff"
  | "ig_vintage_film"
  | "custom_cube";

export type AspectMode = "original" | "9_16_tiktok" | "9_16_blur_bg";

export type QualityPreset = "720p_fast" | "1080p_original";

export type ImpactMode = "none" | "zoom_punch" | "soft_flash";

export interface CutSegment {
  start: number;
  end: number;
  keep: boolean;
  label: "clean" | "banner";
}

export interface PhotoTransform {
  panX: number; // -0.5 .. 0.5
  panY: number; // -0.5 .. 0.5
  zoom: number; // 1.0 .. 2.2
}

export type DualPhotoDurationMode = "auto" | "full" | "15" | "20" | "25" | "30" | "custom";

export type DualPhotoQuality = "1080p60" | "720p30";

export type PulseStrength = "light" | "medium" | "strong";

export type DualMusicStartMode = "auto_drop" | "start_zero";

export type BeatDensity = "0.5x" | "1x" | "2x";

export type TransitionStyle = "double_flash" | "soft_blur" | "none";

export type Photo1MotionStrength = "subtle" | "medium" | "strong";

export interface AiMusicDirection {
  bpm: number;
  bestClipStartSec: number;
  exactDropImpactSec: number;
  drumActiveRanges: [number, number][];
  photo1Pace: "slow" | "medium";
  energyProfile: string;
}

export interface DoubleFlashTransitionState {
  photoMix: number;
  blurAmount: number;
  bloomGain: number;
  darkDip: number;
  rgbSplit: number;
  zoomPulse: number;
}

export interface DualDropCandidate {
  globalDropTime: number;
  musicStartOffset: number;
  dropTime: number;
  leadInSec: number;
  score: number;
  label: string;
}

export interface FullTrackDualAnalysis {
  trackDurationSec: number;
  clipDurationSec: number;
  musicStartOffset: number;
  dropTime: number;
  bpm: number;
  beatTimes: number[];
  photo1KeyTimes: number[];
  photo2BeatTimes: number[];
  motionGridTimes: number[];
  kickTimes: number[];
  allKickTimes: number[];
  allBeatTimes: number[];
  dropCandidates: DualDropCandidate[];
  activeCandidateIndex: number;
  bassFluxEnv?: Float32Array;
  onsetEnv?: Float32Array;
  envFrameDt?: number;
  beatDensity?: BeatDensity;
  workMono?: Float32Array;
  workSampleRate?: number;
  aiDirection?: AiMusicDirection | null;
}

export interface BpmBeatGridResult {
  bpm: number;
  beatPeriodSec: number;
  photo1KeyTimes: number[];
  photo2BeatTimes: number[];
  beatTimes: number[];
}

export interface UserSettings {
  colorFilter: ColorFilterId;
  colorIntensity: number;
  gameVolume: number;
  musicVolume: number;
  loopShortMusic: boolean;
  quality: QualityPreset;
  impactMode: ImpactMode;
  aspectMode: AspectMode;
  dualColorFilter: ColorFilterId;
  dualColorIntensity: number;
  dualDurationMode: DualPhotoDurationMode;
  dualCustomDurationSec: number;
  dualQuality: DualPhotoQuality;
  dualPulseStrength: PulseStrength;
  dualMusicStartMode: DualMusicStartMode;
  dualBeatDensity: BeatDensity;
  dualFlashPercent: number;
  dualPhoto2KeepOriginal: boolean;
  dualPhoto2SmoothTilt: boolean;
  dualVignetteEnabled: boolean;
  dualTransitionStyle: TransitionStyle;
  dualPhoto1Motion: Photo1MotionStrength;
  dualAiEnabled: boolean;
  dualAiApiKey: string;
  dualArchetype: ArchetypeChoice;
  fxLightLeak: boolean;
  fxDust: boolean;
  fxCaption: boolean;
  captionCase: CaptionCaseMode;
}

export interface FavoriteTrackMeta {
  id: string;
  name: string;
  durationSec: number;
  mimeType: string;
  savedAt: number;
}

export interface FavoriteTrackRecord extends FavoriteTrackMeta {
  buffer: ArrayBuffer;
}

export interface BeatChoreography {
  durationSec: number;
  beatTimes: number[];
  photo1KeyTimes?: number[];
  photo2BeatTimes?: number[];
  motionGridTimes?: number[];
  kickTimes?: number[];
  bpm?: number;
  dropTime: number;
}

export interface DualPhotoKeyframe {
  timeSec: number;
  offsetX: number;
  offsetY: number;
  scale: number;
}

export interface DualPhotoTimeline {
  durationSec: number;
  dropTime: number;
  bpm: number;
  pulseStrength: PulseStrength;
  flashIntensity: number;
  photo2KeepOriginalColor: boolean;
  photo2SmoothTilt: boolean;
  vignetteEnabled: boolean;
  transitionStyle: TransitionStyle;
  photo1MotionStrength: Photo1MotionStrength;
  photo1Keyframes: DualPhotoKeyframe[];
  photo1FlashTimes: number[];
  photo2BeatTimes: number[];
  kickTimes: number[];
  recipe?: EditRecipe;
  photoCount?: number;
  stutterTimes?: number[];
  fxToggles?: FxToggles;
  photoSchedule?: { start: number; idx: number }[];
}

export interface DualPhotoFrameState {
  activePhoto: 1 | 2;
  applyPhoto1Filter: boolean;
  photo2Filtered: boolean;
  photoMix: number;
  vignetteEnabled: boolean;
  offsetX: number;
  offsetY: number;
  visualZoom: number;
  scale: number;
  rotationRad: number;
  blurAmount: number;
  blurAngle: number;
  rgbSplit: number;
  bloomGain: number;
  darkDip: number;
  blackFlashAlpha: number;
  fadeAlpha: number;
  timeSec: number;
  bwAmount?: number;
  lightLeak?: number;
  dustSparkle?: number;
  glitchAmount?: number;
  gridMode?: number;
  stutterFlash?: number;
  photoIndexA?: number;
  photoIndexB?: number;
  filterA?: boolean;
}

export interface DemuxedSample {
  data: Uint8Array;
  timestampUs: number;
  durationUs: number;
  isKeyframe: boolean;
}

export interface DemuxedVideoTrack {
  file: File;
  codec: string;
  description?: Uint8Array;
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  hasAudio: boolean;
  samples: DemuxedSample[];
  decodeMode?: "webcodecs" | "html_video";
  decoderTier?: 1 | 2 | 3 | 4;
  preferredHardwareAcceleration?: HardwareAcceleration;
  normalizedFromCodec?: string;
  normalizationNote?: string;
}

export interface MusicScanResult {
  durationSec: number;
  silenceEndSec: number;
  vocalOrBeatInSec: number;
  hypeDropStartSec: number;
  hypeZoneStartSec: number;
  hypeZoneEndSec: number;
  waveformPeaks: number[];
}

export interface AVSyncResult {
  recommendedOffsetMs: number;
  detectedLagMs: number;
  confidence: number;
  reliable: boolean;
  message: string;
}

export interface GopRange {
  startIdx: number;
  endIdx: number;
}

export interface StereoPCM {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
}

export interface MixedAudioPCM {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  durationSec: number;
}

export interface ExportProgress {
  percent: number;
  speedX: number;
  message: string;
}

export interface ExportOptions {
  track: DemuxedVideoTrack;
  keepSegments: TimeInterval[];
  cutTimestamps?: number[];
  impactMode?: ImpactMode;
  panX?: number;
  gameAudio: AudioBuffer | null;
  musicAudio: AudioBuffer | null;
  expectMusicAudio?: boolean;
  musicStartSec: number;
  musicStartMode?: "auto" | "manual";
  respectExactMusicStart?: boolean;
  gameVolume: number;
  musicVolume: number;
  gameAudioOffsetMs: number;
  loopShortMusic?: boolean;
  forceFallbackAudio?: boolean;
  aspectMode: AspectMode;
  quality: QualityPreset;
  colorFilter: ColorFilterId;
  colorIntensity: number; // 0..1
  customLutContent?: string | null;
  signal?: AbortSignal;
  onProgress?: (p: ExportProgress) => void;
}

export interface DualPhotoExportOptions {
  topImage: ImageBitmap;
  bottomImage: ImageBitmap;
  topTransform: PhotoTransform;
  bottomTransform: PhotoTransform;
  musicAudio: AudioBuffer | null;
  expectMusicAudio?: boolean;
  musicStartSec: number;
  musicStartMode?: "auto" | "manual";
  respectExactMusicStart?: boolean;
  musicVolume: number;
  loopShortMusic: boolean;
  forceFallbackAudio?: boolean;
  durationSec: number;
  beatTimes: number[];
  photo1KeyTimes?: number[];
  photo2BeatTimes?: number[];
  motionGridTimes?: number[];
  kickTimes?: number[];
  bpm?: number;
  dropTime: number;
  pulseStrength?: PulseStrength;
  flashIntensity?: number;
  photo2KeepOriginalColor?: boolean;
  photo2SmoothTilt?: boolean;
  vignetteEnabled?: boolean;
  transitionStyle?: TransitionStyle;
  photo1MotionStrength?: Photo1MotionStrength;
  quality: DualPhotoQuality;
  colorFilter: ColorFilterId;
  colorIntensity: number;
  customLutContent?: string | null;
  extraImages?: ImageBitmap[];
  photoCount?: number;
  recipe?: EditRecipe;
  captions?: CaptionCue[];
  stutterTimes?: number[];
  fxToggles?: FxToggles;
  studioProject?: import("./studioTimelineStore").EditProject;
  signal?: AbortSignal;
  onProgress?: (p: ExportProgress) => void;
}

export interface ExportResult {
  blob: Blob;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  audioCodec: string;
  audioEngineLabel?: string;
  audioPacketCount?: number;
  warning?: string;
}

export type ArchetypeId =
  | "chill_intro"
  | "bw_drop_reveal"
  | "stutter_bass"
  | "radial_rgb_drop"
  | "multi_glitch_grid";
export type ArchetypeChoice = "auto" | ArchetypeId;
export type Photo2FilterMode = "original" | "same_as_photo1";
export type CaptionCaseMode = "upper_no_accent" | "keep";

export interface MusicTelemetry {
  bpm: number;
  introDuration: number;
  dropTime: number;
  clipDurationSec: number;
  dropContrastDb: number;
  hasStrongDrop: boolean;
  hasStutterIntro: boolean;
  stutterTimes: number[];
  kickCoverageRatio: number;
  energyTimeline: number[];
  preDropEnergy: number;
  postDropEnergy: number;
}

export interface EditRecipeOverlays {
  lightLeakIntro: boolean;
  filmDust: boolean;
  sparkles: boolean;
  vignette: boolean;
  bwReveal: boolean;
  grid3x3AtDrop: boolean;
  stutterFlash: boolean;
}

export interface EditRecipeMotion {
  photo1DriftAmp: number;
  photo2TiltStartDeg: number;
  photo2TiltEndDeg: number;
  photo2ZoomStart: number;
  photo2ZoomEnd: number;
  midBeatLiftY: number;
  exposurePulseAmp: number;
}

export interface EditRecipe {
  archetypeId: ArchetypeId;
  label: string;
  reasoning: string;
  introStyle: "fade_black" | "light_leak_blur" | "bw_drift" | "stutter_dark" | "blur_focus";
  transitionStyle: TransitionStyle;
  mainMotionStyle: "plus_drift" | "slow_float" | "kick_pulse" | "tilt_zoom" | "grid_cycle";
  photo1Filter: ColorFilterId;
  photo2Filter: Photo2FilterMode;
  exposureEv?: number;
  overlays: EditRecipeOverlays;
  motionParams: EditRecipeMotion;
  captionStyle: "two_line_tilde" | "none";
  source?: "offline" | "deepseek" | "qwen";
}

export interface CaptionCue {
  start: number;
  end: number;
  line1: string;
  line2: string;
}

export interface FxToggles {
  lightLeak: boolean;
  dust: boolean;
  caption: boolean;
}

export interface ExtractedAudioTrackMeta {
  index: number;
  relativeIndex: number;
  codec: string;
  channels: number;
  sampleRate: number;
  startTimeSec: number;
  title: string;
  meanVolumeDb: number;
  maxVolumeDb: number;
  isSilent: boolean;
}

export interface AudioExtractionResult {
  audioBuffer: AudioBuffer;
  tracks: ExtractedAudioTrackMeta[];
  selectedTrackIndex: number | "mix";
  audibleTrackIndices: number[];
  sourceEngine: "pc_ffmpeg" | "mediabunny" | "legacy_web_audio";
  sourceMediaId?: string;
  serverMediaId?: string;
  serverMediaUrl?: string;
  serverMusicScan?: {
    duration_sec?: number;
    silence_end_sec?: number;
    vocal_or_beat_in_sec?: number;
    hype_drop_start_sec?: number;
    hype_zone_start_sec?: number;
    hype_zone_end_sec?: number;
    waveform_peaks?: number[];
  } | null;
}
