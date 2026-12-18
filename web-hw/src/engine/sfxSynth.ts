export type SfxId = "whoosh" | "boom" | "flash" | "riser" | "glitch";

export interface SfxCatalogEntry {
  id: SfxId;
  name: string;
  description: string;
  durationSec: number;
  url: string;
}

export interface SfxAudioCue {
  sfxId: SfxId;
  startSec: number;
  volume: number;
}

export const SFX_CATALOG: SfxCatalogEntry[] = [
  {
    id: "whoosh",
    name: "Vút gió",
    description: "Âm thanh lướt gió mượt khi chuyển cảnh",
    durationSec: 0.45,
    url: "/sfx/whoosh.wav",
  },
  {
    id: "boom",
    name: "Nổ trầm",
    description: "Tiếng trầm mạnh đánh đúng cao trào",
    durationSec: 0.65,
    url: "/sfx/boom.wav",
  },
  {
    id: "flash",
    name: "Chớp sáng",
    description: "Tiếng nháy sáng giòn pha chuyển cảnh",
    durationSec: 0.30,
    url: "/sfx/flash.wav",
  },
  {
    id: "riser",
    name: "Tăng nhịp",
    description: "Âm dâng cao dần trước đoạn bùng nổ",
    durationSec: 0.85,
    url: "/sfx/riser.wav",
  },
  {
    id: "glitch",
    name: "Nhiễu điện",
    description: "Âm nhiễu điện tử ngắn cực bắt tai",
    durationSec: 0.38,
    url: "/sfx/glitch.wav",
  },
];

function deterministicNoise(index: number, seed: number): number {
  const x = Math.sin((index + 1) * 12.9898 + seed * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2.0 - 1.0;
}

function clampSample(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-0.95, Math.min(0.95, v));
}

export function synthesizeSfxPcm(
  sfxId: SfxId,
  sampleRate = 48000
): { left: Float32Array; right: Float32Array; sampleRate: number } {
  const sr = Math.max(8000, Math.round(sampleRate));
  const entry = SFX_CATALOG.find((item) => item.id === sfxId) ?? SFX_CATALOG[0];
  const length = Math.max(256, Math.round(entry.durationSec * sr));
  const left = new Float32Array(length);
  const right = new Float32Array(length);

  let lpL = 0;
  let lpR = 0;
  let hpPrev = 0;
  let phase = 0;

  for (let i = 0; i < length; i++) {
    const u = i / Math.max(1, length - 1);
    const t = i / sr;
    let sL = 0;
    let sR = 0;

    if (sfxId === "whoosh") {
      // Swept band-limited noise peaking around 45% progress
      const env = Math.sin(Math.PI * Math.pow(u, 0.85)) * Math.exp(-Math.abs(u - 0.42) * 1.9);
      const nL = deterministicNoise(i, 1.3);
      const nR = deterministicNoise(i, 7.9);
      const cutoff = 0.04 + 0.24 * Math.sin(Math.PI * u);
      lpL += cutoff * (nL - lpL);
      lpR += cutoff * (nR - lpR);
      const toneFreq = 180 + 520 * Math.sin(Math.PI * u);
      phase += (2 * Math.PI * toneFreq) / sr;
      const airTone = Math.sin(phase) * 0.16;
      sL = (lpL * 0.92 + airTone) * env * 0.82;
      sR = (lpR * 0.92 + airTone * 0.9) * env * 0.82;
    } else if (sfxId === "boom") {
      // Punchy pitch-drop sub bass 135Hz -> 36Hz + transient thump
      const freq = 36 + 99 * Math.exp(-t * 14.0);
      phase += (2 * Math.PI * freq) / sr;
      const subEnv = Math.min(1, t / 0.008) * Math.exp(-t * 5.2);
      const punch = Math.sin(phase) * 0.85 + Math.sin(phase * 2.0) * 0.18;
      const clickEnv = Math.exp(-t * 65.0);
      const click = deterministicNoise(i, 3.1) * clickEnv * 0.35;
      sL = (punch * subEnv + click) * 0.88;
      sR = (punch * subEnv + click * 0.85) * 0.88;
    } else if (sfxId === "flash") {
      // Crisp bright shimmer + fast camera flash transient
      const env = Math.min(1, t / 0.004) * Math.exp(-t * 11.5);
      const f1 = 1320 + 660 * Math.exp(-t * 12);
      const shimmer =
        Math.sin(2 * Math.PI * f1 * t) * 0.38 +
        Math.sin(2 * Math.PI * (f1 * 1.5) * t) * 0.25 +
        Math.sin(2 * Math.PI * 2840 * t) * 0.16;
      const n = deterministicNoise(i, 11.4);
      const hp = n - hpPrev;
      hpPrev = n * 0.65;
      sL = (shimmer + hp * 0.32) * env * 0.72;
      sR = (shimmer * 0.94 - hp * 0.28) * env * 0.72;
    } else if (sfxId === "riser") {
      // Smooth exponential tension build peaking just before end
      const env = Math.pow(u, 1.8) * (u > 0.94 ? (1 - u) / 0.06 : 1);
      const freq = 140 + 1360 * Math.pow(u, 2.2);
      phase += (2 * Math.PI * freq) / sr;
      const n = deterministicNoise(i, 5.7);
      lpL += (0.05 + 0.35 * u) * (n - lpL);
      const sweep = Math.sin(phase) * 0.45 + Math.sin(phase * 1.5) * 0.22;
      sL = (sweep + lpL * 0.55) * env * 0.72;
      sR = (sweep * 0.96 + lpL * 0.58) * env * 0.72;
    } else {
      // glitch: stepped quantized FM burst with hard stereo micro-chops
      const gate = Math.floor(t * 28) % 2 === 0 ? 1.0 : 0.32;
      const env = Math.min(1, t / 0.005) * Math.exp(-t * 6.5) * gate;
      const carrier = 260 + 480 * ((Math.floor(t * 42) * 37) % 7) / 6;
      const fm = Math.sin(2 * Math.PI * 110 * t) * 3.2;
      const raw = Math.sin(2 * Math.PI * carrier * t + fm);
      const crushed = Math.round(raw * 5) / 5;
      const n = deterministicNoise(i, 19.2) * 0.35;
      sL = (crushed * 0.72 + n) * env * 0.72;
      sR = (crushed * 0.72 - n * 0.85) * env * 0.72;
    }

    // Smooth tail micro-fade (last 12ms) to ensure zero click
    const tailSamples = Math.min(length, Math.round(0.012 * sr));
    const tailGain = length - i < tailSamples ? (length - i) / Math.max(1, tailSamples) : 1;
    left[i] = clampSample(sL * tailGain);
    right[i] = clampSample(sR * tailGain);
  }

  return { left, right, sampleRate: sr };
}

export function mixSfxCuesIntoStereoPcm(
  base: { left: Float32Array; right: Float32Array; sampleRate: number },
  cues: SfxAudioCue[]
): { left: Float32Array; right: Float32Array; sampleRate: number } {
  if (!cues || cues.length === 0) return base;
  const sr = Math.max(8000, Math.round(base.sampleRate));
  const cache = new Map<SfxId, { left: Float32Array; right: Float32Array }>();

  for (const cue of cues) {
    const vol = Number.isFinite(cue.volume) ? Math.max(0, Math.min(1.5, cue.volume)) : 0.7;
    if (vol <= 0.001) continue;
    let sfx = cache.get(cue.sfxId);
    if (!sfx) {
      const synth = synthesizeSfxPcm(cue.sfxId, sr);
      sfx = { left: synth.left, right: synth.right };
      cache.set(cue.sfxId, sfx);
    }
    const startIdx = Math.round(Math.max(0, cue.startSec) * sr);
    const maxN = Math.min(sfx.left.length, base.left.length - startIdx);
    for (let i = 0; i < maxN; i++) {
      const dst = startIdx + i;
      if (dst < 0 || dst >= base.left.length) continue;
      const sumL = base.left[dst] + sfx.left[i] * vol;
      const sumR = base.right[dst] + sfx.right[i] * vol;
      base.left[dst] = Math.tanh(sumL * 0.92) / 0.92;
      base.right[dst] = Math.tanh(sumR * 0.92) / 0.92;
    }
  }
  return base;
}

export function encodeStereoPcmToWav(pcm: {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
}): Uint8Array {
  const n = Math.min(pcm.left.length, pcm.right.length);
  const dataBytes = n * 4;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, pcm.sampleRate, true);
  view.setUint32(28, pcm.sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let ptr = 44;
  for (let i = 0; i < n; i++) {
    const l = Math.max(-1, Math.min(1, pcm.left[i]));
    const r = Math.max(-1, Math.min(1, pcm.right[i]));
    view.setInt16(ptr, l < 0 ? l * 0x8000 : l * 0x7fff, true);
    view.setInt16(ptr + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
    ptr += 4;
  }
  return new Uint8Array(buffer);
}

export function playSfxPreview(audioCtx: AudioContext, sfxId: SfxId, volume = 0.7): void {
  const pcm = synthesizeSfxPcm(sfxId, audioCtx.sampleRate || 48000);
  const buf = audioCtx.createBuffer(2, pcm.left.length, pcm.sampleRate);
  buf.getChannelData(0).set(pcm.left);
  buf.getChannelData(1).set(pcm.right);
  const src = audioCtx.createBufferSource();
  const gain = audioCtx.createGain();
  gain.gain.value = Math.max(0, Math.min(1.2, volume));
  src.buffer = buf;
  src.connect(gain);
  gain.connect(audioCtx.destination);
  src.start();
}
