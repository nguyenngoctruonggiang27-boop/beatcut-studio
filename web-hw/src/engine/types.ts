export interface TimeInterval {
  start: number;
  end: number;
  label: string;
}

export type ColorFilterId =
  | "ig_plum_rose_matte"
  | "none"
  | "ig_mist_pink"
  | "ig_dark_ff"
  | "ig_vintage_film"
  | "custom_cube";

export type AspectMode = "original" | "9_16_tiktok";

export type QualityPreset = "720p_fast" | "1080p_original";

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
