import { buildArchetypeRecipe } from "./autoDirector";
import { applyCaseMode, formatCaptionLine2 } from "./captionEngine";
import type {
  ArchetypeId,
  CaptionCaseMode,
  CaptionCue,
  ColorFilterId,
  EditRecipe,
  MusicTelemetry,
  TransitionStyle,
} from "./types";

export interface AiDirectorConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  enableVision?: boolean;
  proxyUrl?: string;
}

export const DEFAULT_AI_BASE_URL = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
export const DEFAULT_AI_MODEL = "qwen-flash";

export interface AiModelPreset {
  id: "flash" | "max" | "max_preview" | "custom";
  label: string;
  baseUrl: string;
  model: string;
  hint: string;
}

export const AI_MODEL_PRESETS: AiModelPreset[] = [
  {
    id: "flash",
    label: "Qwen Flash",
    baseUrl: DEFAULT_AI_BASE_URL,
    model: "qwen-flash",
    hint: "Nhanh, tiết kiệm quota cho Vibe + chia Cap",
  },
  {
    id: "max",
    label: "Qwen Max",
    baseUrl: DEFAULT_AI_BASE_URL,
    model: "qwen-max",
    hint: "Phân tích sâu & chia lời tiếng Việt tinh hơn",
  },
  {
    id: "max_preview",
    label: "Max Preview",
    baseUrl: DEFAULT_AI_BASE_URL,
    model: "qwen-max-preview",
    hint: "Chế độ thử nghiệm Qwen Max mới nhất",
  },
  {
    id: "custom",
    label: "Tùy chỉnh",
    baseUrl: "",
    model: "",
    hint: "DashScope / OpenRouter / Router Free bất kỳ",
  },
];

export interface DirectorResult {
  recipe: EditRecipe;
  captions: CaptionCue[] | null;
  source: "offline" | "qwen" | "deepseek";
  visionUsed?: boolean;
  error?: string;
}

const VALID_ARCHETYPES = new Set<ArchetypeId>([
  "chill_intro",
  "bw_drop_reveal",
  "stutter_bass",
  "radial_rgb_drop",
  "multi_glitch_grid",
]);
const VALID_TRANSITIONS = new Set<TransitionStyle>(["double_flash", "soft_blur", "none"]);
const VALID_COLOR_FILTERS = new Set<ColorFilterId>([
  "ig_plum_rose_matte",
  "film_vintage_sharp",
  "film_cool",
  "none",
  "ig_mist_pink",
  "ig_dark_ff",
  "ig_vintage_film",
]);

const textOnlyEndpointCache = new Set<string>();

export function resetVisionFallbackCache(): void {
  textOnlyEndpointCache.clear();
}

export function isOfficialDashScopeUrl(baseUrl: string): boolean {
  const raw = (baseUrl || "").trim().toLowerCase();
  if (!raw) return false;
  try {
    const u = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    const host = u.hostname.toLowerCase();
    return host === "dashscope.aliyuncs.com" || host === "dashscope-intl.aliyuncs.com";
  } catch {
    return raw.includes("dashscope.aliyuncs.com") || raw.includes("dashscope-intl.aliyuncs.com");
  }
}

export function computeMaxTokensForModel(model: string): number {
  const m = (model || "").trim().toLowerCase();
  if (/preview|thinking|qwq|r1/.test(m)) return 4096;
  return 2048;
}

function clamp(v: unknown, min: number, max: number, fb: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.max(min, Math.min(max, n));
}

function extractBalancedJsonSlice(input: string): string | null {
  const start = input.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = start; i < input.length; i++) {
    const ch = input[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return input.slice(start, i + 1);
      }
    }
  }
  const last = input.lastIndexOf("}");
  return last > start ? input.slice(start, last + 1) : null;
}

/**
 * Strip `<think>...</think>` reasoning blocks, markdown ```json fences, and isolate outermost JSON object.
 */
export function extractCleanJson(raw: string): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Phản hồi AI rỗng.");
  }
  let cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^\s*<think>[\s\S]*?(?=\{)/i, "")
    .trim();

  // Strip surrounding or inline markdown code fences
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch && fenceMatch[1] && fenceMatch[1].includes("{")) {
    cleaned = fenceMatch[1].trim();
  } else {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  }

  try {
    const obj = JSON.parse(cleaned);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return obj as Record<string, unknown>;
    }
  } catch {
    // Fall through to balanced outer-brace extraction
  }

  const sliced = extractBalancedJsonSlice(cleaned);
  if (sliced) {
    const obj = JSON.parse(sliced);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return obj as Record<string, unknown>;
    }
  }
  throw new Error("Phản hồi AI không phải JSON hợp lệ.");
}

export function compressImagesForVision(
  bitmaps: Array<ImageBitmap | null | undefined>,
  maxDim = 512,
  quality = 0.72
): string[] {
  if (typeof document === "undefined") return [];
  const out: string[] = [];
  for (const bmp of bitmaps) {
    if (!bmp || bmp.width <= 0 || bmp.height <= 0) continue;
    try {
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
      const w = Math.max(2, Math.round(bmp.width * scale));
      const h = Math.max(2, Math.round(bmp.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.drawImage(bmp, 0, 0, w, h);
      const url = canvas.toDataURL("image/jpeg", quality);
      if (url.startsWith("data:image/")) {
        out.push(url);
      }
      if (out.length >= 2) break;
    } catch {
      continue;
    }
  }
  return out;
}

export function sanitizeRecipe(
  raw: Record<string, unknown>,
  fallback: EditRecipe,
  telemetry?: MusicTelemetry
): EditRecipe {
  const rawArch = raw.archetypeId as ArchetypeId;
  const base = VALID_ARCHETYPES.has(rawArch)
    ? buildArchetypeRecipe(rawArch, telemetry)
    : { ...fallback, overlays: { ...fallback.overlays }, motionParams: { ...fallback.motionParams } };

  const rawMp = (raw.motionParams && typeof raw.motionParams === "object" ? raw.motionParams : {}) as Record<
    string,
    unknown
  >;
  const rawOv = (raw.overlays && typeof raw.overlays === "object" ? raw.overlays : {}) as Record<string, unknown>;

  const overlays = { ...base.overlays };
  (Object.keys(overlays) as (keyof typeof overlays)[]).forEach((k) => {
    if (typeof rawOv[k] === "boolean") {
      overlays[k] = rawOv[k] as boolean;
    }
  });

  const tr = VALID_TRANSITIONS.has(raw.transitionStyle as TransitionStyle)
    ? (raw.transitionStyle as TransitionStyle)
    : base.transitionStyle;

  const photo1Filter = VALID_COLOR_FILTERS.has(raw.photo1Filter as ColorFilterId)
    ? (raw.photo1Filter as ColorFilterId)
    : base.photo1Filter;

  const exposureEv = Number(clamp(raw.exposureEv, -0.6, 0.6, base.exposureEv ?? 0).toFixed(2));

  const reasoning =
    typeof raw.reasoning === "string" && raw.reasoning.trim()
      ? raw.reasoning.trim().slice(0, 240)
      : base.reasoning;

  return {
    ...base,
    transitionStyle: tr,
    photo1Filter,
    exposureEv,
    reasoning,
    overlays,
    motionParams: {
      photo1DriftAmp: clamp(rawMp.photo1DriftAmp, 0, 0.016, base.motionParams.photo1DriftAmp),
      photo2TiltStartDeg: clamp(rawMp.photo2TiltStartDeg, -3, 3, base.motionParams.photo2TiltStartDeg),
      photo2TiltEndDeg: clamp(rawMp.photo2TiltEndDeg, -3, 3, base.motionParams.photo2TiltEndDeg),
      photo2ZoomStart: clamp(rawMp.photo2ZoomStart, 1.0, 1.15, base.motionParams.photo2ZoomStart),
      photo2ZoomEnd: clamp(rawMp.photo2ZoomEnd, 1.0, 1.15, base.motionParams.photo2ZoomEnd),
      midBeatLiftY: clamp(rawMp.midBeatLiftY, 0, 0.01, base.motionParams.midBeatLiftY),
      exposurePulseAmp: clamp(rawMp.exposurePulseAmp, 0, 0.3, base.motionParams.exposurePulseAmp),
    },
    source: "qwen",
  };
}

export function sanitizeCaptionCues(
  raw: unknown,
  clipDur: number,
  mode: CaptionCaseMode
): CaptionCue[] | null {
  if (!Array.isArray(raw)) return null;
  const out: CaptionCue[] = [];
  for (const item of raw.slice(0, 40)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const start = Number(rec.start);
    const end = Number(rec.end);
    const l1 = typeof rec.line1 === "string" ? applyCaseMode(rec.line1.slice(0, 60), mode) : "";
    const l2Raw = typeof rec.line2 === "string" ? applyCaseMode(rec.line2.slice(0, 60), mode) : "";
    if (!Number.isFinite(start) || !Number.isFinite(end) || !l1) continue;
    const cs = Number(Math.max(0, Math.min(clipDur - 0.1, start)).toFixed(3));
    const ce = Number(Math.max(cs + 0.15, Math.min(clipDur, end)).toFixed(3));
    out.push({
      start: cs,
      end: ce,
      line1: l1,
      line2: l2Raw ? formatCaptionLine2(l2Raw) : "",
    });
  }
  return out.length > 0 ? out : null;
}

class HttpStatusError extends Error {
  status: number;
  constructor(status: number, detail?: string) {
    super(detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
    this.status = status;
  }
}

type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface ChatMessage {
  role: "system" | "user";
  content: string | ChatContentPart[];
}

// Fixed KV-Cache-friendly system prefix (zero random IDs or dynamic timestamps)
const FIXED_DIRECTOR_SYSTEM_PROMPT = [
  "You are BeatCut Auto-Director AI for vertical 9:16 CapCut 2-photo beat-sync videos.",
  "Always reply with ONE strict valid JSON object ONLY (no prose outside JSON).",
  "Allowed archetypeId: chill_intro, bw_drop_reveal, stutter_bass, radial_rgb_drop, multi_glitch_grid.",
  "Allowed photo1Filter: ig_plum_rose_matte, film_vintage_sharp, film_cool, none, ig_mist_pink, ig_dark_ff, ig_vintage_film.",
  "Allowed transitionStyle: double_flash, soft_blur, none.",
  "Example valid output:",
  '{"archetypeId":"radial_rgb_drop","photo1Filter":"film_vintage_sharp","transitionStyle":"double_flash","exposureEv":0.04,"reasoning":"Intro êm 5.2s rồi nổ Drop bass mạnh -> Nháy Đúp RGB sắc nét.","overlays":{"lightLeakIntro":true,"filmDust":true,"sparkles":false,"vignette":true,"bwReveal":false,"grid3x3AtDrop":false,"stutterFlash":false},"motionParams":{"photo1DriftAmp":0.014,"photo2TiltStartDeg":2,"photo2TiltEndDeg":-2,"photo2ZoomStart":1.1,"photo2ZoomEnd":1.0,"midBeatLiftY":0.0052,"exposurePulseAmp":0.187},"captions":[{"start":0.4,"end":3.1,"line1":"ANH NHỚ EM","line2":"~ từng đêm dài ~"}]}',
].join("\n");

const FIXED_CAPTION_SYSTEM_PROMPT = [
  "You are a Vietnamese/English lyric editor for vertical CapCut videos.",
  "Split input lyrics into stacked 2-line caption cues synced cleanly to BPM and dropTime with proper Vietnamese spelling.",
  "Always reply with ONE strict valid JSON object ONLY.",
  'Example valid output: {"captions":[{"start":0.5,"end":2.8,"line1":"ANH NHỚ EM","line2":"~ đêm nay mưa rơi ~"}]}',
].join("\n");

async function callOpenAiCompatibleOnce(opts: {
  cfg: AiDirectorConfig;
  messages: ChatMessage[];
  timeoutMs: number;
  fetchImpl: typeof fetch;
  includeResponseFormat: boolean;
}): Promise<string> {
  const { cfg, messages, timeoutMs, fetchImpl, includeResponseFormat } = opts;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const base = (cfg.baseUrl || DEFAULT_AI_BASE_URL).trim().replace(/\/+$/, "");
    const model = (cfg.model || DEFAULT_AI_MODEL).trim() || DEFAULT_AI_MODEL;
    const useProxy = Boolean(cfg.proxyUrl && cfg.proxyUrl.trim());
    const url = useProxy ? cfg.proxyUrl!.trim() : `${base}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!useProxy && cfg.apiKey.trim()) {
      headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
    }

    const payload: Record<string, unknown> = {
      model,
      messages,
      temperature: 0.3,
      max_tokens: computeMaxTokensForModel(model),
    };
    if (includeResponseFormat) {
      payload.response_format = { type: "json_object" };
    }
    if (isOfficialDashScopeUrl(base)) {
      payload.enable_thinking = false;
    }
    if (useProxy) {
      payload.baseUrl = base;
      if (cfg.apiKey.trim()) payload.apiKey = cfg.apiKey.trim();
    }

    const resp = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => "");
      throw new HttpStatusError(resp.status, errTxt.slice(0, 140));
    }
    const json = (await resp.json()) as {
      choices?: { message?: { content?: string | null } }[];
    };
    const text = json?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) {
      throw new Error("AI không trả về nội dung.");
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export async function postAiChatCompletion(opts: {
  cfg: AiDirectorConfig;
  systemPrompt: string;
  userText: string;
  imageDataUrls?: string[];
  timeoutMs: number;
  fetchImpl: typeof fetch;
}): Promise<{ text: string; visionUsed: boolean }> {
  const { cfg, systemPrompt, userText, imageDataUrls = [], timeoutMs, fetchImpl } = opts;
  const base = (cfg.baseUrl || DEFAULT_AI_BASE_URL).trim().replace(/\/+$/, "");
  const model = (cfg.model || DEFAULT_AI_MODEL).trim() || DEFAULT_AI_MODEL;
  const endpointKey = `${base.toLowerCase()}::${model.toLowerCase()}`;

  const wantVision =
    cfg.enableVision !== false && imageDataUrls.length > 0 && !textOnlyEndpointCache.has(endpointKey);

  const buildMessages = (useVision: boolean): ChatMessage[] => {
    if (useVision) {
      const parts: ChatContentPart[] = [{ type: "text", text: userText }];
      for (const url of imageDataUrls.slice(0, 2)) {
        parts.push({ type: "image_url", image_url: { url } });
      }
      return [
        { role: "system", content: systemPrompt },
        { role: "user", content: parts },
      ];
    }
    return [
      { role: "system", content: systemPrompt },
      { role: "user", content: userText },
    ];
  };

  let useVision = wantVision;
  let includeRespFmt = true;

  try {
    const text = await callOpenAiCompatibleOnce({
      cfg,
      messages: buildMessages(useVision),
      timeoutMs,
      fetchImpl,
      includeResponseFormat: includeRespFmt,
    });
    return { text, visionUsed: useVision };
  } catch (err) {
    if (err instanceof HttpStatusError && (err.status === 400 || err.status === 422)) {
      if (useVision) {
        // Provider rejected multimodal payload -> remember text-only for session and retry immediately
        textOnlyEndpointCache.add(endpointKey);
        useVision = false;
        try {
          const text = await callOpenAiCompatibleOnce({
            cfg,
            messages: buildMessages(false),
            timeoutMs,
            fetchImpl,
            includeResponseFormat: includeRespFmt,
          });
          return { text, visionUsed: false };
        } catch (err2) {
          if (err2 instanceof HttpStatusError && err2.status === 400 && includeRespFmt) {
            includeRespFmt = false;
            const text = await callOpenAiCompatibleOnce({
              cfg,
              messages: buildMessages(false),
              timeoutMs,
              fetchImpl,
              includeResponseFormat: false,
            });
            return { text, visionUsed: false };
          }
          throw err2;
        }
      }
      if (err.status === 400 && includeRespFmt) {
        includeRespFmt = false;
        const text = await callOpenAiCompatibleOnce({
          cfg,
          messages: buildMessages(false),
          timeoutMs,
          fetchImpl,
          includeResponseFormat: false,
        });
        return { text, visionUsed: false };
      }
    }
    throw err;
  }
}

export async function directEditRecipeWithAi(opts: {
  cfg: AiDirectorConfig;
  telemetry: MusicTelemetry;
  photoCount: number;
  lyrics?: string;
  imageDataUrls?: string[];
  offlineRecipe: EditRecipe;
  clipDur: number;
  caseMode: CaptionCaseMode;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<DirectorResult> {
  const {
    cfg,
    telemetry,
    photoCount,
    lyrics,
    imageDataUrls = [],
    offlineRecipe,
    clipDur,
    caseMode,
    timeoutMs = 20000,
    fetchImpl = fetch,
  } = opts;
  if (!cfg.apiKey.trim() && !(cfg.proxyUrl && cfg.proxyUrl.trim())) {
    return { recipe: offlineRecipe, captions: null, source: "offline" };
  }

  const userPayload = JSON.stringify({
    photoCount,
    clipDurationSec: clipDur,
    telemetry,
    lyrics: lyrics ? lyrics.slice(0, 2000) : "",
    hasSampleImages: cfg.enableVision !== false && imageDataUrls.length > 0,
  });

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { text, visionUsed } = await postAiChatCompletion({
        cfg,
        systemPrompt: FIXED_DIRECTOR_SYSTEM_PROMPT,
        userText: userPayload,
        imageDataUrls,
        timeoutMs,
        fetchImpl,
      });
      const parsed = extractCleanJson(text);
      const recipeSource =
        parsed.recipe && typeof parsed.recipe === "object"
          ? (parsed.recipe as Record<string, unknown>)
          : parsed;
      const isDeepSeek =
        cfg.baseUrl.toLowerCase().includes("deepseek") || cfg.model.toLowerCase().includes("deepseek");
      const providerSource: "qwen" | "deepseek" = isDeepSeek ? "deepseek" : "qwen";
      const recipe = sanitizeRecipe(recipeSource, offlineRecipe, telemetry);
      recipe.source = providerSource;
      const captions = sanitizeCaptionCues(parsed.captions, clipDur, caseMode);
      return { recipe, captions, source: providerSource, visionUsed };
    } catch (err) {
      lastErr = err;
      // Do not retry rate limit / auth failures repeatedly
      if (err instanceof HttpStatusError && (err.status === 429 || err.status === 401 || err.status === 403)) {
        break;
      }
    }
  }
  return {
    recipe: offlineRecipe,
    captions: null,
    source: "offline",
    error: (lastErr as Error)?.message || "AI Director timeout/lỗi",
  };
}

export async function requestAiCaptions(opts: {
  cfg: AiDirectorConfig;
  lyrics: string;
  clipDur: number;
  dropTime: number;
  bpm: number;
  caseMode: CaptionCaseMode;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ captions: CaptionCue[] | null; error?: string }> {
  const { cfg, lyrics, clipDur, dropTime, bpm, caseMode, timeoutMs = 20000, fetchImpl = fetch } = opts;
  if ((!cfg.apiKey.trim() && !(cfg.proxyUrl && cfg.proxyUrl.trim())) || !lyrics.trim()) {
    return { captions: null };
  }

  const userPayload = JSON.stringify({
    clipDurationSec: clipDur,
    dropTime,
    bpm,
    lyrics: lyrics.slice(0, 2000),
  });

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { text } = await postAiChatCompletion({
        cfg,
        systemPrompt: FIXED_CAPTION_SYSTEM_PROMPT,
        userText: userPayload,
        timeoutMs,
        fetchImpl,
      });
      const parsed = extractCleanJson(text);
      const captions = sanitizeCaptionCues(parsed.captions, clipDur, caseMode);
      if (captions && captions.length > 0) {
        return { captions };
      }
      lastErr = new Error("AI không trả về danh sách captions hợp lệ.");
    } catch (err) {
      lastErr = err;
      if (err instanceof HttpStatusError && (err.status === 429 || err.status === 401 || err.status === 403)) {
        break;
      }
    }
  }
  return { captions: null, error: (lastErr as Error)?.message || "AI caption lỗi" };
}

export async function testAiConnection(
  cfg: AiDirectorConfig,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; message: string }> {
  if (!cfg.apiKey.trim() && !(cfg.proxyUrl && cfg.proxyUrl.trim())) {
    return { ok: false, message: "Chưa có AI API Key." };
  }
  try {
    const { text } = await postAiChatCompletion({
      cfg,
      systemPrompt: 'Always reply strictly with JSON: {"pong":true}.',
      userText: "ping",
      timeoutMs: 12000,
      fetchImpl,
    });
    const parsed = extractCleanJson(text);
    const modelLabel = (cfg.model || DEFAULT_AI_MODEL).trim();
    return {
      ok: true,
      message: `Kết nối ${modelLabel} OK (${JSON.stringify(parsed).slice(0, 42)})`,
    };
  } catch (err) {
    return { ok: false, message: `Lỗi kết nối: ${(err as Error)?.message || "unknown"}` };
  }
}
