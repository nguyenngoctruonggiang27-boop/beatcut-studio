import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractAudioFromMediaFile } from "../engine/audioEngine";
import { buildQuantizedKickGrid } from "../engine/beatChoreographer";
import { syncDualTimingUI } from "../ui/timingSync";
import { bindDebouncedRangeSlider } from "../ui/sliderDebounce";

function makeFakeAudioBuffer(left: Float32Array, right?: Float32Array, sampleRate = 16000): AudioBuffer {
  const chR = right ?? left;
  return {
    sampleRate,
    length: left.length,
    duration: left.length / sampleRate,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? left : chR),
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function makeFakeElement<T extends Record<string, unknown>>(initial: T): T {
  const classes = new Set<string>();
  const listeners = new Map<string, Array<() => void>>();
  return Object.assign(initial, {
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
      toggle: (c: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
    },
    addEventListener: (evt: string, cb: () => void) => {
      const list = listeners.get(evt) ?? [];
      list.push(cb);
      listeners.set(evt, list);
    },
    removeEventListener: (evt: string, cb: () => void) => {
      const list = listeners.get(evt) ?? [];
      listeners.set(
        evt,
        list.filter((fn) => fn !== cb)
      );
    },
    dispatchEvent: (evt: Event) => {
      const list = listeners.get(evt.type) ?? [];
      for (const fn of list) fn();
      return true;
    },
  });
}

describe("Mobile & Core Audio Hotfix", () => {
  const origWindow = globalThis.window;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      AudioContext: class FakeAudioContext {
        createBuffer(ch: number, len: number, sr: number) {
          const arrays = Array.from({ length: ch }, () => new Float32Array(len));
          return {
            sampleRate: sr,
            length: len,
            duration: len / sr,
            numberOfChannels: ch,
            getChannelData: (idx: number) => arrays[idx],
          };
        }
        close() {
          return Promise.resolve();
        }
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { window: typeof origWindow }).window = origWindow;
  });

  it("falls back to WebAudio decodeAudioData when mediabunny fails or returns an all-zero buffer, and yields kickTimes > 0", async () => {
    const sr = 16000;
    const dur = 8.0;
    const pcm = new Float32Array(sr * dur);
    for (let sec = 0.5; sec < dur - 0.3; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.14 * sr) && i0 + k < pcm.length; k++) {
        pcm[i0 + k] = 0.85 * Math.sin((2 * Math.PI * 65 * k) / sr) * Math.exp(-k / 1200);
      }
    }
    const decodedBuf = makeFakeAudioBuffer(pcm, pcm, sr);
    const fakeFile = new File([new Uint8Array([1, 2, 3, 4])], "song.mp3", { type: "audio/mpeg" });

    // Case A: mediabunny throws
    const resA = await extractAudioFromMediaFile(fakeFile, undefined, {
      skipPcApi: true,
      mediabunnyLoader: async () => {
        throw new Error("Simulated mobile mediabunny failure");
      },
      webAudioDecoder: async () => decodedBuf,
    });
    expect(resA.sourceEngine).toBe("legacy_web_audio");
    expect(resA.audioBuffer.length).toBe(pcm.length);
    const gridA = buildQuantizedKickGrid(resA.audioBuffer.getChannelData(0), resA.audioBuffer.sampleRate, {
      dropTime: 2.5,
      clipDurationSec: dur,
      beatDensity: "1x",
    });
    expect(gridA.kickTimes.length).toBeGreaterThan(0);

    // Case B: mediabunny returns all-zero silent buffer -> must fall back to WebAudio!
    const resB = await extractAudioFromMediaFile(fakeFile, undefined, {
      skipPcApi: true,
      mediabunnyLoader: async () => ({
        ALL_FORMATS: [],
        BlobSource: class {},
        Input: class {
          async getAudioTracks() {
            return [
              {
                canDecode: async () => true,
                getCodec: async () => "mp3",
                getNumberOfChannels: async () => 2,
                getSampleRate: async () => sr,
                getFirstTimestamp: async () => 0,
                getName: async () => "Track 1",
              },
            ];
          }
          dispose() {}
        },
        AudioBufferSink: class {
          async *buffers() {
            yield {
              buffer: makeFakeAudioBuffer(new Float32Array(sr * 2), new Float32Array(sr * 2), sr),
              timestamp: 0,
              duration: 2,
            };
          }
        },
      }),
      webAudioDecoder: async () => decodedBuf,
    });
    expect(resB.sourceEngine).toBe("legacy_web_audio");
    expect(resB.audioBuffer.length).toBe(pcm.length);

    // Case C: audible mid/high-only track (no sub-bass < 120Hz) still yields beats via energy fallback
    const midOnly = new Float32Array(sr * dur);
    for (let sec = 0.4; sec < dur - 0.3; sec += 0.5) {
      const i0 = Math.floor(sec * sr);
      for (let k = 0; k < Math.floor(0.12 * sr) && i0 + k < midOnly.length; k++) {
        midOnly[i0 + k] = 0.55 * Math.sin((2 * Math.PI * 1100 * k) / sr) * Math.exp(-k / 900);
      }
    }
    const gridMid = buildQuantizedKickGrid(midOnly, sr, {
      dropTime: 2.4,
      clipDurationSec: dur,
      beatDensity: "1x",
    });
    expect(gridMid.kickTimes.length).toBeGreaterThan(0);
  });

  it("keeps dropTime 100% consistent across slider, label, header badge, and summary text", () => {
    const els = {
      musicStartSlider: makeFakeElement({ max: "0", value: "0" }) as unknown as HTMLInputElement,
      musicStartVal: makeFakeElement({ textContent: "" }) as unknown as HTMLElement,
      dropSlider: makeFakeElement({ max: "19.5", value: "0.5" }) as unknown as HTMLInputElement,
      dropVal: makeFakeElement({ textContent: "" }) as unknown as HTMLElement,
      climaxBadge: makeFakeElement({ textContent: "" }) as unknown as HTMLElement,
      beatInfo: makeFakeElement({ textContent: "" }) as unknown as HTMLElement,
    };

    const synced1 = syncDualTimingUI(
      {
        durationSec: 20.0,
        musicStartOffset: 12.5,
        musicDurationSec: 180.0,
        dropTimeInClip: 7.2,
        kickCount: 28,
        hasMusic: true,
      },
      els
    );
    expect(synced1.dropTimeInClip).toBe(7.2);
    expect(els.dropSlider.value).toBe("7.2");
    expect(els.dropVal.textContent).toBe("7.2s");
    expect(els.climaxBadge.textContent).toBe("Cao trào 7.2s");
    expect(els.beatInfo.textContent).toBe("28 nhịp trống · Cao trào 7.2s");

    const synced2 = syncDualTimingUI(
      {
        durationSec: 20.0,
        musicStartOffset: 15.0,
        musicDurationSec: 180.0,
        dropTimeInClip: 4.8,
        kickCount: 26,
        hasMusic: true,
      },
      els
    );
    expect(synced2.dropTimeInClip).toBe(4.8);
    expect(els.dropSlider.value).toBe("4.8");
    expect(els.dropVal.textContent).toBe("4.8s");
    expect(els.climaxBadge.textContent).toBe("Cao trào 4.8s");
    expect(els.beatInfo.textContent).toBe("26 nhịp trống · Cao trào 4.8s");
  });

  it("debounces rapid slider input events and commits at most once on release", () => {
    const fakeInput = makeFakeElement({ value: "0" }) as unknown as HTMLInputElement;
    const previewLabels: number[] = [];
    const commits: number[] = [];

    const cleanup = bindDebouncedRangeSlider(fakeInput, {
      debounceMs: 120,
      onPreviewLabel: (v) => previewLabels.push(v),
      onCommit: (v) => commits.push(v),
    });

    for (let i = 1; i <= 25; i++) {
      fakeInput.value = String(i * 0.5);
      fakeInput.dispatchEvent(new Event("input"));
    }
    vi.advanceTimersByTime(500);
    expect(commits.length).toBe(0);

    fakeInput.dispatchEvent(new Event("pointerup"));
    fakeInput.dispatchEvent(new Event("change"));
    vi.advanceTimersByTime(150);

    expect(commits.length).toBe(1);
    expect(commits[0]).toBe(12.5);
    expect(previewLabels[previewLabels.length - 1]).toBe(12.5);
    cleanup();
  });
});
