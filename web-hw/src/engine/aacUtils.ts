import { sanitizeSample } from "./audioEngine";
import type { MixedAudioPCM } from "./types";

const AAC_SAMPLE_RATE_TABLE = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

/**
 * Build 2-byte ISO/IEC 14496-3 AudioSpecificConfig for AAC-LC (Audio Object Type = 2).
 * Example: 48000Hz stereo -> [0x11, 0x90], 44100Hz stereo -> [0x12, 0x10].
 */
export function buildAacAudioSpecificConfig(sampleRate: number, channels: number): Uint8Array {
  let freqIdx = AAC_SAMPLE_RATE_TABLE.indexOf(Math.round(sampleRate));
  if (freqIdx < 0) freqIdx = 3; // default 48000Hz
  const chCfg = Math.max(1, Math.min(7, Math.round(channels)));
  const audioObjectType = 2; // AAC-LC
  const byte0 = ((audioObjectType << 3) & 0xf8) | ((freqIdx >> 1) & 0x07);
  const byte1 = ((freqIdx & 0x01) << 7) | ((chCfg & 0x0f) << 3);
  return new Uint8Array([byte0, byte1]);
}

/**
 * Strip 7-byte (protection_absent=1) or 9-byte (protection_absent=0) ADTS header if present,
 * leaving raw AAC-LC Access Unit bytes required by MP4 (`avc`/`mp4a` ESDS) containers.
 */
export function stripAdtsHeaderIfPresent(bytes: Uint8Array): Uint8Array {
  if (bytes.length >= 7 && bytes[0] === 0xff && (bytes[1] & 0xf0) === 0xf0) {
    const protectionAbsent = (bytes[1] & 0x01) === 1;
    const headerLen = protectionAbsent ? 7 : 9;
    if (bytes.length > headerLen) {
      return bytes.subarray(headerLen);
    }
  }
  return bytes;
}

export interface EncodedAacPacket {
  data: Uint8Array;
  timestampUs: number;
  durationUs: number;
}

export interface AacEncodeOutput {
  packets: EncodedAacPacket[];
  description: Uint8Array;
  sampleRate: number;
  numberOfChannels: number;
  engineLabel: string;
}

function resampleStereoPcm(pcm: MixedAudioPCM, targetRate: number): MixedAudioPCM {
  if (pcm.sampleRate === targetRate) return pcm;
  const srcRate = pcm.sampleRate;
  const srcLen = pcm.left.length;
  const dstLen = Math.max(1, Math.round((srcLen / srcRate) * targetRate));
  const outL = new Float32Array(dstLen);
  const outR = new Float32Array(dstLen);
  const ratio = srcRate / targetRate;
  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio;
    const i0 = Math.min(srcLen - 1, Math.floor(pos));
    const i1 = Math.min(srcLen - 1, i0 + 1);
    const f = pos - i0;
    outL[i] = sanitizeSample(pcm.left[i0] + (pcm.left[i1] - pcm.left[i0]) * f);
    outR[i] = sanitizeSample(pcm.right[i0] + (pcm.right[i1] - pcm.right[i0]) * f);
  }
  return {
    left: outL,
    right: outR,
    sampleRate: targetRate,
    durationSec: dstLen / targetRate,
  };
}

export function toUint8Array(src: AllowSharedBufferSource): Uint8Array {
  if (ArrayBuffer.isView(src)) {
    return new Uint8Array(src.buffer, src.byteOffset, src.byteLength).slice();
  }
  return new Uint8Array(src).slice();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryNativeWebCodecsAac(
  pcm: MixedAudioPCM,
  signal?: AbortSignal
): Promise<AacEncodeOutput> {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") {
    throw new Error("Trình duyệt không có AudioEncoder WebCodecs.");
  }

  const baseCandidates: Array<{ sampleRate: number; bitrate: number }> = [
    { sampleRate: 48000, bitrate: 192_000 },
    { sampleRate: 48000, bitrate: 128_000 },
    { sampleRate: 44100, bitrate: 128_000 },
    { sampleRate: 44100, bitrate: 192_000 },
  ];

  let chosenCfg: AudioEncoderConfig | null = null;
  for (const c of baseCandidates) {
    const withAacFmt = {
      codec: "mp4a.40.2",
      sampleRate: c.sampleRate,
      numberOfChannels: 2,
      bitrate: c.bitrate,
      aac: { format: "aac" },
    } as unknown as AudioEncoderConfig;
    const plainCfg: AudioEncoderConfig = {
      codec: "mp4a.40.2",
      sampleRate: c.sampleRate,
      numberOfChannels: 2,
      bitrate: c.bitrate,
    };
    for (const candidate of [withAacFmt, plainCfg]) {
      try {
        const support = await AudioEncoder.isConfigSupported(candidate);
        if (support.supported) {
          chosenCfg = support.config || candidate;
          break;
        }
      } catch {
        continue;
      }
    }
    if (chosenCfg) break;
  }

  if (!chosenCfg) {
    throw new Error("AudioEncoder gốc không hỗ trợ mp4a.40.2 (AAC-LC).");
  }

  const sr = chosenCfg.sampleRate || 48000;
  const ready = resampleStereoPcm(pcm, sr);
  const totalSamples = ready.left.length;
  const packets: EncodedAacPacket[] = [];
  let description: Uint8Array | null = null;
  let encErr: Error | null = null;

  const encoder = new AudioEncoder({
    output(chunk, meta) {
      const raw = new Uint8Array(chunk.byteLength);
      chunk.copyTo(raw);
      const cleanData = stripAdtsHeaderIfPresent(raw);
      if (meta?.decoderConfig?.description) {
        const arr = toUint8Array(meta.decoderConfig.description);
        if (arr.byteLength >= 2) description = arr;
      }
      const idx = packets.length;
      const tsUs = Math.round(((idx * 1024) / sr) * 1_000_000);
      const nextTsUs = Math.round((((idx + 1) * 1024) / sr) * 1_000_000);
      packets.push({
        data: cleanData,
        timestampUs: tsUs,
        durationUs: Math.max(1000, nextTsUs - tsUs),
      });
    },
    error(err) {
      encErr = new Error(`AudioEncoder lỗi: ${err.message}`);
    },
  });

  encoder.configure(chosenCfg);
  try {
    const chunkFrames = 1024;
    let lastTsUs = -1;
    for (let off = 0; off < totalSamples; off += chunkFrames) {
      if (signal?.aborted) throw new Error("Đã hủy xuất video.");
      if (encErr) throw encErr;
      while (encoder.encodeQueueSize > 8) {
        if (encErr) throw encErr;
        await sleep(5);
      }

      const count = Math.min(chunkFrames, totalSamples - off);
      if (count <= 0) break;
      const planar = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) {
        const idx = off + i;
        planar[i] = idx < totalSamples ? sanitizeSample(ready.left[idx]) : 0;
        planar[count + i] = idx < totalSamples ? sanitizeSample(ready.right[idx]) : 0;
      }
      const tsUs = Math.max(lastTsUs + 1, Math.round((off / sr) * 1_000_000));
      lastTsUs = tsUs;

      const audioData = new AudioData({
        format: "f32-planar",
        sampleRate: sr,
        numberOfChannels: 2,
        numberOfFrames: count,
        timestamp: tsUs,
        data: planar,
      });
      try {
        encoder.encode(audioData);
      } finally {
        audioData.close();
      }
    }

    await encoder.flush();
    if (encErr) throw encErr;
    if (packets.length === 0) {
      throw new Error("AudioEncoder không sinh được gói AAC nào sau flush().");
    }

    return {
      packets,
      description: description || buildAacAudioSpecificConfig(sr, 2),
      sampleRate: sr,
      numberOfChannels: 2,
      engineLabel: "AAC phần cứng",
    };
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
}

let wasmAacRegistered = false;

async function encodeWithWasmAacFallback(
  pcm: MixedAudioPCM,
  signal?: AbortSignal
): Promise<AacEncodeOutput> {
  const mb = await import("mediabunny");
  if (!wasmAacRegistered) {
    const { registerAacEncoder } = await import("@mediabunny/aac-encoder");
    registerAacEncoder();
    wasmAacRegistered = true;
  }

  const sr = pcm.sampleRate === 44100 || pcm.sampleRate === 48000 ? pcm.sampleRate : 48000;
  const ready = resampleStereoPcm(pcm, sr);
  const packets: EncodedAacPacket[] = [];
  let description: Uint8Array | null = null;

  const audioSource = new mb.AudioSampleSource({
    codec: "aac",
    bitrate: 128_000,
    onEncodedPacket: (pkt, meta) => {
      const cleanData = stripAdtsHeaderIfPresent(pkt.data);
      if (meta?.decoderConfig?.description) {
        const arr = toUint8Array(meta.decoderConfig.description);
        if (arr.byteLength >= 2) description = arr;
      }
      const idx = packets.length;
      const tsUs = Math.round(((idx * 1024) / sr) * 1_000_000);
      const nextTsUs = Math.round((((idx + 1) * 1024) / sr) * 1_000_000);
      packets.push({
        data: cleanData,
        timestampUs: tsUs,
        durationUs: Math.max(1000, nextTsUs - tsUs),
      });
    },
  });

  const output = new mb.Output({
    format: new mb.Mp4OutputFormat(),
    target: new mb.NullTarget(),
  });
  output.addAudioTrack(audioSource);
  await output.start();

  try {
    const totalSamples = ready.left.length;
    const chunkFrames = 4096;
    for (let off = 0; off < totalSamples; off += chunkFrames) {
      if (signal?.aborted) throw new Error("Đã hủy xuất video.");

      const count = Math.min(chunkFrames, totalSamples - off);
      if (count <= 0) break;
      const interleaved = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) {
        const idx = off + i;
        interleaved[i * 2] = idx < totalSamples ? sanitizeSample(ready.left[idx]) : 0;
        interleaved[i * 2 + 1] = idx < totalSamples ? sanitizeSample(ready.right[idx]) : 0;
      }

      const sample = new mb.AudioSample({
        data: interleaved,
        format: "f32",
        numberOfChannels: 2,
        sampleRate: sr,
        timestamp: off / sr,
      });
      try {
        await audioSource.add(sample);
      } finally {
        sample.close();
      }
    }
    audioSource.close();
    await output.finalize();

    if (packets.length === 0) {
      throw new Error("AAC-WASM không sinh được gói âm thanh nào.");
    }
    return {
      packets,
      description: description || buildAacAudioSpecificConfig(sr, 2),
      sampleRate: sr,
      numberOfChannels: 2,
      engineLabel: "AAC-WASM (iOS)",
    };
  } catch (err) {
    await output.cancel().catch(() => {});
    throw err;
  }
}

/**
 * 2-tier guaranteed AAC-LC (`mp4a.40.2`) encoder for iPadOS / iOS Safari, Android, and PC:
 * Tier 1: Native WebCodecs `AudioEncoder` (raw AAC + synthesized AudioSpecificConfig fallback)
 * Tier 2: Lazy-loaded `@mediabunny/aac-encoder` WASM fallback (no COOP/COEP needed)
 */
export async function encodePcmToAacLC(
  pcm: MixedAudioPCM,
  signal?: AbortSignal,
  options?: { forceFallbackAudio?: boolean }
): Promise<AacEncodeOutput> {
  if (options?.forceFallbackAudio) {
    return encodeWithWasmAacFallback(pcm, signal);
  }
  let tier1Reason = "";
  try {
    return await tryNativeWebCodecsAac(pcm, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    tier1Reason = err instanceof Error ? err.message : String(err);
  }

  try {
    return await encodeWithWasmAacFallback(pcm, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    const tier2Reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Không thể nén âm thanh AAC-LC (Native: ${tier1Reason} | WASM: ${tier2Reason})`);
  }
}
