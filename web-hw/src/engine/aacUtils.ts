import { sanitizeSample } from "./audioEngine";
import {
  buildAacAudioSpecificConfig,
  resampleStereoPcm,
  stripAdtsHeaderIfPresent,
  toUint8Array,
  tryNativeWebCodecsAac,
  type AacEncodeOutput,
  type EncodedAacPacket,
} from "./nativeAac";
import type { MixedAudioPCM } from "./types";

export {
  buildAacAudioSpecificConfig,
  stripAdtsHeaderIfPresent,
  toUint8Array,
  tryNativeWebCodecsAac,
  type AacEncodeOutput,
  type EncodedAacPacket,
};

let wasmAacRegistered = false;

export async function ensureMediabunnyAacReady(forceFallback = false): Promise<boolean> {
  const mb = await import("mediabunny");
  const nativeSupported = forceFallback ? false : await mb.canEncodeAudio("aac").catch(() => false);
  if (!nativeSupported && !wasmAacRegistered) {
    const { registerAacEncoder } = await import("@mediabunny/aac-encoder");
    registerAacEncoder();
    wasmAacRegistered = true;
  }
  return nativeSupported;
}

async function encodeWithWasmAacFallback(
  pcm: MixedAudioPCM,
  signal?: AbortSignal
): Promise<AacEncodeOutput> {
  const mb = await import("mediabunny");
  await ensureMediabunnyAacReady(true);

  const sr = pcm.sampleRate === 44100 || pcm.sampleRate === 48000 ? pcm.sampleRate : 48000;
  const ready = resampleStereoPcm(pcm, sr);
  const packets: EncodedAacPacket[] = [];
  let description: Uint8Array | null = null;

  const audioSource = new mb.AudioSampleSource({
    codec: "aac",
    bitrate: 128_000,
    onEncodedPacket: (pkt, meta) => {
      const cleanData = stripAdtsHeaderIfPresent(pkt.data).slice();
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
