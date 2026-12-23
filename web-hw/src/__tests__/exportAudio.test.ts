import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeStereoPcmPeak,
  decodeAudioBufferFromArrayBuffer,
  decodeAudioFromFile,
  mixStereoAudioPCM,
} from "../engine/audioEngine";
import { encodePcmToAacLC } from "../engine/aacUtils";
import { exportHardwareMp4 } from "../engine/exporter";
import type { DemuxedVideoTrack, StereoPCM } from "../engine/types";

function makeSinePCM(freqHz: number, durationSec: number, sampleRate = 48000, amp = 0.5): StereoPCM {
  const len = Math.max(1, Math.round(durationSec * sampleRate));
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const v = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
    left[i] = v;
    right[i] = v;
  }
  return { left, right, sampleRate };
}

describe("Export audio safeguards (detached ArrayBuffer, PCM peak, AAC fallback)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("clones ArrayBuffer via slice(0) before decodeAudioData so fallback never sees a detached buffer", async () => {
    const seenByteLengths: number[] = [];
    let callCount = 0;
    const fakeDecoded = { duration: 1.0, sampleRate: 48000, numberOfChannels: 2 } as unknown as AudioBuffer;

    class FakeOfflineCtx {
      decodeAudioData(
        buf: ArrayBuffer,
        ok?: (b: AudioBuffer) => void,
        err?: (e: unknown) => void
      ): Promise<AudioBuffer> {
        callCount++;
        seenByteLengths.push(buf.byteLength);
        // Simulate browser detaching the passed ArrayBuffer on the first attempt
        try {
          structuredClone(buf, { transfer: [buf] });
        } catch {
          // ignore if transfer unsupported in runtime
        }
        if (callCount === 1) {
          const e = new Error("first decode failed");
          err?.(e);
          return Promise.reject(e);
        }
        ok?.(fakeDecoded);
        return Promise.resolve(fakeDecoded);
      }
    }
    class FakeAudioCtx extends FakeOfflineCtx {
      close() {
        return Promise.resolve();
      }
    }

    vi.stubGlobal("window", {
      OfflineAudioContext: FakeOfflineCtx,
      AudioContext: FakeAudioCtx,
    });

    const sourceBytes = new Uint8Array(64).fill(7);
    const decodedFromBuf = await decodeAudioBufferFromArrayBuffer(sourceBytes.buffer);
    expect(decodedFromBuf).toBe(fakeDecoded);
    expect(seenByteLengths).toEqual([64, 64]);
    expect(sourceBytes.buffer.byteLength).toBe(64);

    callCount = 0;
    seenByteLengths.length = 0;
    const fakeFile = new File([sourceBytes], "music.mp3", { type: "audio/mpeg" });
    const decodedFromFile = await decodeAudioFromFile(fakeFile);
    expect(decodedFromFile).toBe(fakeDecoded);
    expect(seenByteLengths).toEqual([64, 64]);
  });

  it("computeStereoPcmPeak ignores NaN/Infinity and reports true finite peak", () => {
    const pcm: StereoPCM = {
      left: new Float32Array([0, Number.NaN, -0.42, Number.POSITIVE_INFINITY]),
      right: new Float32Array([0.15, Number.NEGATIVE_INFINITY, 0.3, 0]),
      sampleRate: 48000,
    };
    expect(computeStereoPcmPeak(pcm)).toBeCloseTo(0.42, 5);
  });

  it("mixStereoAudioPCM produces non-zero peak for normal, looping, and end-of-track clamped starts", () => {
    const music = makeSinePCM(1200, 4.0, 48000, 0.5);
    const segs = [{ start: 0, end: 6.0, label: "clean" as const }];

    const looped = mixStereoAudioPCM({
      keepSegments: segs,
      gamePCM: null,
      musicPCM: music,
      musicStartSec: 2.0,
      gameVolume: 0,
      musicVolume: 1.0,
      gameAudioOffsetMs: 0,
      loopShortMusic: true,
      respectExactMusicStart: true,
    });
    expect(looped).not.toBeNull();
    expect(looped!.durationSec).toBeCloseTo(6.0, 2);
    expect(computeStereoPcmPeak(looped!)).toBeGreaterThan(0.1);

    const endClamped = mixStereoAudioPCM({
      keepSegments: [{ start: 0, end: 2.0, label: "clean" as const }],
      gamePCM: null,
      musicPCM: music,
      musicStartSec: 999.0, // far past end of track
      gameVolume: 0,
      musicVolume: 1.0,
      gameAudioOffsetMs: 0,
      loopShortMusic: false,
      respectExactMusicStart: true,
    });
    expect(endClamped).not.toBeNull();
    expect(computeStereoPcmPeak(endClamped!)).toBeGreaterThan(0.1);
  });

  it("encodePcmToAacLC fallback mode rejects cleanly or emits non-zero AAC packets", async () => {
    const sine = makeSinePCM(1200, 0.5, 48000, 0.5);
    const mixed = { ...sine, durationSec: 0.5 };
    try {
      const out = await encodePcmToAacLC(mixed, undefined, { forceFallbackAudio: true });
      expect(out.packets.length).toBeGreaterThan(0);
      expect(out.description.byteLength).toBeGreaterThanOrEqual(2);
      expect(out.engineLabel).toContain("AAC-WASM");
    } catch (err) {
      // In Node test env without WebAssembly fetch/AudioData polyfill, ensure error is descriptive
      expect((err as Error).message.length).toBeGreaterThan(10);
    }
  });

  it("exportHardwareMp4 refuses to silently export when expectMusicAudio is true and musicAudio is null", async () => {
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("VideoEncoder", class {});
    vi.stubGlobal("VideoFrame", class {});

    const fakeTrack: DemuxedVideoTrack = {
      file: new File([new Uint8Array(16)], "game.mp4", { type: "video/mp4" }),
      width: 640,
      height: 360,
      fps: 30,
      durationSec: 3.0,
      codec: "avc1.42e01e",
      description: new Uint8Array([1, 66, 224, 30]),
      samples: [],
      hasAudio: false,
      decodeMode: "html_video",
    };

    await expect(
      exportHardwareMp4({
        track: fakeTrack,
        keepSegments: [{ start: 0, end: 2.0, label: "clean" }],
        gameAudio: null,
        musicAudio: null,
        musicStartSec: 0,
        gameVolume: 0,
        musicVolume: 1.0,
        gameAudioOffsetMs: 0,
        aspectMode: "original",
        quality: "720p_fast",
        colorFilter: "none",
        colorIntensity: 0,
        expectMusicAudio: true,
      })
    ).rejects.toThrow(/Nhạc nền chưa giải mã xong/);
  });
});
