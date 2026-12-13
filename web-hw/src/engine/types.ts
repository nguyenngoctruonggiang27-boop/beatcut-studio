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

export type DualPhotoDurationMode = "15" | "20" | "full";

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
  musicStartSec: number;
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
  musicStartSec: number;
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
