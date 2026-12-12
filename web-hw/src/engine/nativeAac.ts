import { sanitizeSample } from "./audioEngine";
import type { MixedAudioPCM } from "./types";

const AAC_SAMPLE_RATE_TABLE = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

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

/**
 * Build 2-byte ISO/IEC 14496-3 AudioSpecificConfig for AAC-LC (Audio Object Type = 2).
 */
export function buildAacAudioSpecificConfig(sampleRate: number, channels: number): Uint8Array {
  let freqIdx = AAC_SAMPLE_RATE_TABLE.indexOf(Math.round(sampleRate));
  if (freqIdx < 0) freqIdx = 3;
  const chCfg = Math.max(1, Math.min(7, Math.round(channels)));
  const audioObjectType = 2;
  const byte0 = ((audioObjectType << 3) & 0xf8) | ((freqIdx >> 1) & 0x07);
  const byte1 = ((freqIdx & 0x01) << 7) | ((chCfg & 0x0f) << 3);
  return new Uint8Array([byte0, byte1]);
}

/**
 * Strip 7-byte or 9-byte ADTS header if present, leaving raw AAC-LC Access Unit bytes.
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

export function resampleStereoPcm(pcm: MixedAudioPCM, targetRate: number): MixedAudioPCM {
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

export async function tryNativeWebCodecsAac(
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
