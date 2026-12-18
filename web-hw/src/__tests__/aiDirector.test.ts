import { beforeEach, describe, expect, it } from "vitest";
import { buildArchetypeRecipe } from "../engine/autoDirector";
import {
  DEFAULT_AI_BASE_URL,
  computeMaxTokensForModel,
  directEditRecipeWithAi,
  extractCleanJson,
  isOfficialDashScopeUrl,
  resetVisionFallbackCache,
} from "../engine/aiDirector";
import { loadAiConfig, saveAiConfig } from "../engine/storage";
import type { MusicTelemetry } from "../engine/types";

const SAMPLE_TELEMETRY: MusicTelemetry = {
  bpm: 128,
  introDuration: 5.2,
  dropTime: 5.2,
  clipDurationSec: 20,
  dropContrastDb: 8.5,
  hasStrongDrop: true,
  hasStutterIntro: false,
  stutterTimes: [],
  kickCoverageRatio: 0.85,
  energyTimeline: [0.3, 0.4, 0.85],
  preDropEnergy: 0.32,
  postDropEnergy: 0.85,
};

function makeMemStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => {
      m.set(k, v);
    },
  };
}

describe("Qwen AI Director Client", () => {
  beforeEach(() => {
    resetVisionFallbackCache();
  });

  it("extracts clean JSON when wrapped in <think>...</think> and ```json fences", () => {
    const raw = [
      "<think>Phân tích nhịp 128 BPM có Drop tại 5.2s, chọn radial_rgb_drop...</think>",
      "```json",
      '{"archetypeId":"radial_rgb_drop","photo1Filter":"ig_plum_rose_matte","exposureEv":0.08,"reasoning":"Drop cực gắt"}',
      "```",
    ].join("\n");

    const parsed = extractCleanJson(raw);
    expect(parsed.archetypeId).toBe("radial_rgb_drop");
    expect(parsed.photo1Filter).toBe("ig_plum_rose_matte");
    expect(parsed.exposureEv).toBe(0.08);
  });

  it("detects DashScope vs third-party router and scales max_tokens for preview/thinking models", () => {
    expect(isOfficialDashScopeUrl(DEFAULT_AI_BASE_URL)).toBe(true);
    expect(isOfficialDashScopeUrl("https://dashscope.aliyuncs.com/compatible-mode/v1")).toBe(true);
    expect(isOfficialDashScopeUrl("https://openrouter.ai/api/v1")).toBe(false);

    expect(computeMaxTokensForModel("qwen-flash")).toBe(2048);
    expect(computeMaxTokensForModel("qwen-max")).toBe(2048);
    expect(computeMaxTokensForModel("qwen-max-preview")).toBe(4096);
    expect(computeMaxTokensForModel("qwen3-thinking")).toBe(4096);
  });

  it("retries with text-only when Vision returns HTTP 400 and omits enable_thinking on third-party proxies", async () => {
    const seenPayloads: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      seenPayloads.push(body);
      const msgs = body.messages as Array<{ role: string; content: unknown }>;
      const isVision = Array.isArray(msgs[1]?.content);
      if (isVision) {
        return new Response("multimodal image_url unsupported", { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '<think>ok</think>{"archetypeId":"bw_drop_reveal","photo1Filter":"film_vintage_sharp","captions":[{"start":0.4,"end":2.6,"line1":"MƯA RƠI","line2":"~ đêm vắng ~"}]}',
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const offline = buildArchetypeRecipe("radial_rgb_drop", SAMPLE_TELEMETRY);
    const thirdPartyCfg = {
      apiKey: "test-key",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen-flash",
      enableVision: true,
    };

    const res1 = await directEditRecipeWithAi({
      cfg: thirdPartyCfg,
      telemetry: SAMPLE_TELEMETRY,
      photoCount: 2,
      imageDataUrls: ["data:image/jpeg;base64,/9j/4AAQ"],
      offlineRecipe: offline,
      clipDur: 20,
      caseMode: "upper_no_accent",
      fetchImpl: mockFetch,
    });

    expect(res1.source).toBe("qwen");
    expect(res1.visionUsed).toBe(false);
    expect(res1.recipe.archetypeId).toBe("bw_drop_reveal");
    expect(seenPayloads.length).toBe(2);
    // Third-party proxy must NEVER receive enable_thinking
    expect("enable_thinking" in seenPayloads[0]).toBe(false);
    expect("enable_thinking" in seenPayloads[1]).toBe(false);

    // Next call in the same session remembers text-only and skips multimodal attempt
    const res2 = await directEditRecipeWithAi({
      cfg: thirdPartyCfg,
      telemetry: SAMPLE_TELEMETRY,
      photoCount: 2,
      imageDataUrls: ["data:image/jpeg;base64,/9j/4AAQ"],
      offlineRecipe: offline,
      clipDur: 20,
      caseMode: "upper_no_accent",
      fetchImpl: mockFetch,
    });
    expect(res2.source).toBe("qwen");
    expect(seenPayloads.length).toBe(3);

    // Official DashScope sends enable_thinking: false
    const officialCfg = {
      apiKey: "test-key",
      baseUrl: DEFAULT_AI_BASE_URL,
      model: "qwen-max-preview",
      enableVision: false,
    };
    await directEditRecipeWithAi({
      cfg: officialCfg,
      telemetry: SAMPLE_TELEMETRY,
      photoCount: 2,
      offlineRecipe: offline,
      clipDur: 20,
      caseMode: "upper_no_accent",
      fetchImpl: mockFetch,
    });
    const lastPayload = seenPayloads[seenPayloads.length - 1];
    expect(lastPayload.enable_thinking).toBe(false);
    expect(lastPayload.max_tokens).toBe(4096);
  });

  it("falls back cleanly to Offline Rule Director on HTTP 429 or timeout", async () => {
    const offline = buildArchetypeRecipe("chill_intro", SAMPLE_TELEMETRY);
    const rateLimitFetch: typeof fetch = async () =>
      new Response("rate limited", { status: 429 });

    const res429 = await directEditRecipeWithAi({
      cfg: {
        apiKey: "test-key",
        baseUrl: DEFAULT_AI_BASE_URL,
        model: "qwen-flash",
      },
      telemetry: SAMPLE_TELEMETRY,
      photoCount: 2,
      offlineRecipe: offline,
      clipDur: 20,
      caseMode: "upper_no_accent",
      fetchImpl: rateLimitFetch,
    });
    expect(res429.source).toBe("offline");
    expect(res429.recipe.archetypeId).toBe("chill_intro");
    expect(res429.error).toContain("429");

    const timeoutFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const resTimeout = await directEditRecipeWithAi({
      cfg: {
        apiKey: "test-key",
        baseUrl: DEFAULT_AI_BASE_URL,
        model: "qwen-flash",
      },
      telemetry: SAMPLE_TELEMETRY,
      photoCount: 2,
      offlineRecipe: offline,
      clipDur: 20,
      caseMode: "upper_no_accent",
      timeoutMs: 25,
      fetchImpl: timeoutFetch,
    });
    expect(resTimeout.source).toBe("offline");
    expect(resTimeout.recipe.archetypeId).toBe("chill_intro");

    // Storage default should be DashScope + qwen-flash + enableVision=true
    const st = makeMemStorage();
    const def = loadAiConfig(st);
    expect(def.baseUrl).toBe(DEFAULT_AI_BASE_URL);
    expect(def.model).toBe("qwen-flash");
    expect(def.enableVision).toBe(true);
    const saved = saveAiConfig({ model: "qwen-max", enableVision: false }, st);
    expect(saved.model).toBe("qwen-max");
    expect(saved.enableVision).toBe(false);
  });
});
