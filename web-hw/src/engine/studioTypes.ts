import type { SfxId } from "./sfxSynth";
import type { ColorFilterId, TransitionStyle } from "./types";

export interface StudioMotionKeyframe {
  timeSec: number;
  zoom: number; // e.g. 1.0 .. 1.8
  panX: number; // -0.35 .. 0.35
  panY: number; // -0.35 .. 0.35
  rotationDeg: number; // -15 .. 15
  opacity: number; // 0 .. 1
  easing: "smooth" | "linear";
}

export interface StudioMediaClip {
  id: string;
  photoIndex: number; // 0-based photo index
  label: string;
  startSec: number;
  endSec: number;
  transitionIn: TransitionStyle;
  colorFilter: ColorFilterId;
  colorIntensity: number; // 0 .. 1
  opacity: number; // 0 .. 1
  keyframes: StudioMotionKeyframe[];
}

export type StudioEffectType =
  | "beat_flash"
  | "film_burn"
  | "film_dust"
  | "bw_tint"
  | "glitch_wave"
  | "grid_9";

export interface StudioEffectBlock {
  id: string;
  type: StudioEffectType;
  label: string;
  startSec: number;
  endSec: number;
  strength: number; // 0 .. 1
  beatFlashAmount: number; // 0 .. 1.5
}

export interface StudioCaptionBlock {
  id: string;
  startSec: number;
  endSec: number;
  line1: string;
  line2: string;
  fontSizeScale: number; // 0.7 .. 1.5
  yPercent: number; // 15 .. 88 (% from top)
  style: "classic" | "glow" | "minimal";
}

export interface StudioSfxBlock {
  id: string;
  sfxId: SfxId;
  label: string;
  startSec: number;
  durationSec: number;
  volume: number; // 0 .. 1.2
}

export interface StudioAudioTrack {
  name: string;
  durationSec: number;
  musicStartOffset: number;
  dropTime: number;
  bpm: number;
  kickTimes: number[];
  motionGridTimes: number[];
  waveformPeaks: number[];
  volume: number;
  loopShortMusic: boolean;
}
