import { buildArchetypeRecipe } from "./autoDirector";
import { applyCaseMode, formatCaptionLine2 } from "./captionEngine";
import type {
  ArchetypeId,
  CaptionCaseMode,
  CaptionCue,
  EditRecipe,
  MusicTelemetry,
  TransitionStyle,
} from "./types";

export interface DeepSeekConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  proxyUrl?: string;
}

export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-chat";

export interface DirectorResult {
  recipe: EditRecipe;
  captions: CaptionCue[] | null;
  source: "offline" | "deepseek";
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

function clamp(v: unknown, min: number, max: number, fb: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.max(min, Math.min(max, n));
}

export function parseLlmJson(content: string): Record<string, unknown> {
  const trimmed = content.trim();
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  try {
    const obj = JSON.parse(stripped);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return obj as Record<string, unknown>;
    }
  } catch {
    // Fallback to first balanced {...} substring
  }
  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = stripped.slice(firstBrace, lastBrace + 1);
    const obj = JSON.parse(sliced);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      return obj as Record<string, unknown>;
    }
  }
  throw new Error("Phản hồi AI không phải JSON hợp lệ.");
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

  const reasoning =
    typeof raw.reasoning === "string" && raw.reasoning.trim()
      ? raw.reasoning.trim().slice(0, 240)
      : base.reasoning;

  return {
    ...base,
    transitionStyle: tr,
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
    source: "deepseek",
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

async function postDeepSeekChat(
  cfg: DeepSeekConfig,
  messages: { role: "system" | "user"; content: string }[],
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const base = (cfg.baseUrl || DEFAULT_DEEPSEEK_BASE_URL).trim().replace(/\/+$/, "");
    const model = (cfg.model || DEFAULT_DEEPSEEK_MODEL).trim();
    const useProxy = Boolean(cfg.proxyUrl && cfg.proxyUrl.trim());
    const url = useProxy ? cfg.proxyUrl!.trim() : `${base}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!useProxy && cfg.apiKey.trim()) {
      headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
    }
    const bodyObj = useProxy
      ? {
          model,
          baseUrl: base,
          apiKey: cfg.apiKey.trim() || undefined,
          messages,
          response_format: { type: "json_object" },
          temperature: 0.3,
        }
      : {
          model,
          messages,
          response_format: { type: "json_object" },
          temperature: 0.3,
        };

    const resp = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj),
      signal: ac.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as {
      choices?: { message?: { content?: string } }[];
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

export async function directEditRecipe(opts: {
  cfg: DeepSeekConfig;
  telemetry: MusicTelemetry;
  photoCount: number;
  lyrics?: string;
  offlineRecipe: EditRecipe;
  clipDur: number;
  caseMode: CaptionCaseMode;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<DirectorResult> {
  const { cfg, telemetry, photoCount, lyrics, offlineRecipe, clipDur, caseMode, timeoutMs = 20000, fetchImpl = fetch } =
    opts;
  if (!cfg.apiKey.trim() && !(cfg.proxyUrl && cfg.proxyUrl.trim())) {
    return { recipe: offlineRecipe, captions: null, source: "offline" };
  }

  const sysPrompt = [
    "You are BeatCut Auto-Director AI for vertical 9:16 CapCut photo videos.",
    "Pick the best archetypeId from ONLY: chill_intro, bw_drop_reveal, stutter_bass, radial_rgb_drop, multi_glitch_grid.",
    "Return strict JSON with keys: archetypeId, transitionStyle (double_flash|soft_blur|none), reasoning (short Vietnamese <=200 chars), overlays (lightLeakIntro, filmDust, sparkles, vignette, bwReveal, grid3x3AtDrop, stutterFlash booleans), motionParams (photo1DriftAmp 0..0.016, photo2TiltStartDeg -3..3, photo2TiltEndDeg -3..3, photo2ZoomStart 1..1.15, photo2ZoomEnd 1..1.15, midBeatLiftY 0..0.01, exposurePulseAmp 0..0.3), and optional captions ([{start, end, line1, line2}] if lyrics are provided).",
  ].join(" ");

  const userPayload = JSON.stringify({
    photoCount,
    clipDurationSec: clipDur,
    telemetry,
    lyrics: lyrics ? lyrics.slice(0, 2000) : "",
  });

  try {
    const content = await postDeepSeekChat(
      cfg,
      [
        { role: "system", content: sysPrompt },
        { role: "user", content: userPayload },
      ],
      timeoutMs,
      fetchImpl
    );
    const parsed = parseLlmJson(content);
    const recipeSource =
      parsed.recipe && typeof parsed.recipe === "object" ? (parsed.recipe as Record<string, unknown>) : parsed;
    const recipe = sanitizeRecipe(recipeSource, offlineRecipe, telemetry);
    const captions = sanitizeCaptionCues(parsed.captions, clipDur, caseMode);
    return { recipe, captions, source: "deepseek" };
  } catch (err) {
    return {
      recipe: offlineRecipe,
      captions: null,
      source: "offline",
      error: (err as Error)?.message || "DeepSeek timeout/lỗi",
    };
  }
}

export async function requestDeepSeekCaptions(opts: {
  cfg: DeepSeekConfig;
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

  const sysPrompt =
    'Split Vietnamese/English song lyrics into stacked 2-line CapCut lyric cues synced to BPM/dropTime. Return ONLY strict JSON: {"captions":[{"start":0.5,"end":2.8,"line1":"SHORT PHRASE 1","line2":"short phrase 2"}]}.';
  const userPayload = JSON.stringify({ clipDurationSec: clipDur, dropTime, bpm, lyrics: lyrics.slice(0, 2000) });

  try {
    const content = await postDeepSeekChat(
      cfg,
      [
        { role: "system", content: sysPrompt },
        { role: "user", content: userPayload },
      ],
      timeoutMs,
      fetchImpl
    );
    const parsed = parseLlmJson(content);
    return { captions: sanitizeCaptionCues(parsed.captions, clipDur, caseMode) };
  } catch (err) {
    return { captions: null, error: (err as Error)?.message || "DeepSeek caption lỗi" };
  }
}

export async function testDeepSeekConnection(
  cfg: DeepSeekConfig,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; message: string }> {
  if (!cfg.apiKey.trim() && !(cfg.proxyUrl && cfg.proxyUrl.trim())) {
    return { ok: false, message: "Chưa có DeepSeek API Key." };
  }
  try {
    const text = await postDeepSeekChat(
      cfg,
      [
        { role: "system", content: "Reply with short JSON {\"pong\":true}." },
        { role: "user", content: "ping" },
      ],
      12000,
      fetchImpl
    );
    return { ok: true, message: `Kết nối OK (${text.slice(0, 40)})` };
  } catch (err) {
    return { ok: false, message: `Lỗi kết nối: ${(err as Error)?.message || "unknown"}` };
  }
}
