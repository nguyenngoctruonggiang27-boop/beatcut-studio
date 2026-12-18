import type { EditProject } from "./studioTimelineStore";
import type { TemplateBlueprint } from "./templateLibrary";
import { normalizeSfxId } from "./templateGenerator";

export const USER_TEMPLATES_STORAGE_KEY = "beatcut_user_templates_v1";

const memoryFallbackStore: Record<string, string> = {};
let pcTemplatesApiSupported: boolean | null = null;

function readStorage(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(key);
    }
  } catch {
    // ignore storage errors
  }
  return memoryFallbackStore[key] ?? null;
}

function writeStorage(key: string, val: string): void {
  memoryFallbackStore[key] = val;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, val);
    }
  } catch {
    // ignore storage quota errors
  }
}

export function extractUserTemplateFromProject(project: EditProject, name: string): TemplateBlueprint {
  const cleanName = name.trim() || "Mẫu riêng của tôi";
  const clip1 = project.mediaClips[0];
  const clip2 = project.mediaClips[1];
  const hasFx = (t: string) => project.effectBlocks.some((b) => b.type === t);
  const beatFlashBlock = project.effectBlocks.find((b) => b.type === "beat_flash");
  const sfxDrop = project.sfxBlocks[0];
  const capStyle = project.captionBlocks[0]?.style ?? "classic";

  const colorFilter = clip1?.colorFilter ?? project.recipe.photo1Filter ?? "ig_plum_rose_matte";
  const colorIntensity = clip1?.colorIntensity ?? 0.78;
  const photo2KeepOriginalColor = clip2
    ? clip2.colorFilter === "none" || clip2.colorIntensity < 0.05
    : project.photo2KeepOriginalColor;

  const isRapid = project.mediaClips.length >= 4;
  const isGentle =
    !hasFx("beat_flash") &&
    !hasFx("glitch_wave") &&
    project.transitionStyle !== "double_flash";

  return {
    id: `user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: cleanName,
    category: "mine",
    tagline: `Mẫu riêng (${project.transitionStyle === "double_flash" ? "Nháy đúp" : "Mượt"} • Tự căn nhịp)`,
    previewGradient: isGentle
      ? "linear-gradient(135deg, #3c261f 0%, #8b5239 50%, #241b25 100%)"
      : "linear-gradient(135deg, #271530 0%, #9b3867 50%, #171a2d 100%)",
    previewCssFilter: "contrast(1.05) saturate(1.06)",
    isUserTemplate: true,
    archetype: project.recipe.archetypeId,
    colorFilter,
    colorIntensity,
    photo2KeepOriginalColor,
    transitionStyle: project.transitionStyle,
    photo1Motion: project.photo1Motion,
    photo2SmoothTilt: project.photo2SmoothTilt,
    vignetteEnabled: project.vignetteEnabled,
    flashIntensity: beatFlashBlock ? beatFlashBlock.beatFlashAmount : project.flashIntensity,
    pulseStrength: project.pulseStrength,
    fxFlags: {
      filmBurn: hasFx("film_burn"),
      filmDust: hasFx("film_dust"),
      bwIntro: hasFx("bw_tint"),
      glitchBurst: hasFx("glitch_wave"),
      grid9: hasFx("grid_9"),
      beatFlash: hasFx("beat_flash"),
      dreamyIntroSec: hasFx("film_burn") ? 0.55 : 0.33,
      slowZoom: isGentle,
    },
    ...(isRapid ? { rapidCutBeats: 4 } : {}),
    dropSfxId: normalizeSfxId(sfxDrop?.sfxId ?? null),
    dropSfxVolume: sfxDrop?.volume ?? 0.72,
    captionStyle: capStyle,
  };
}

export function loadUserTemplates(): TemplateBlueprint[] {
  const raw = readStorage(USER_TEMPLATES_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is TemplateBlueprint => Boolean(x && typeof x.id === "string" && typeof x.name === "string"))
      .map((x) => ({ ...x, category: "mine", isUserTemplate: true }));
  } catch {
    return [];
  }
}

export function saveUserTemplate(bp: TemplateBlueprint): TemplateBlueprint[] {
  const existing = loadUserTemplates().filter((x) => x.id !== bp.id);
  const next = [{ ...bp, category: "mine" as const, isUserTemplate: true }, ...existing].slice(0, 24);
  writeStorage(USER_TEMPLATES_STORAGE_KEY, JSON.stringify(next));
  void persistUserTemplatesToPc(next);
  return next;
}

export function deleteUserTemplate(id: string): TemplateBlueprint[] {
  const next = loadUserTemplates().filter((x) => x.id !== id);
  writeStorage(USER_TEMPLATES_STORAGE_KEY, JSON.stringify(next));
  void persistUserTemplatesToPc(next);
  return next;
}

export async function syncUserTemplatesFromPc(): Promise<TemplateBlueprint[]> {
  if (typeof fetch === "undefined") return loadUserTemplates();
  try {
    const res = await fetch("/api/user-templates", { cache: "no-store" });
    const ct = res.headers.get("content-type") || "";
    if (!res.ok || !ct.includes("application/json")) {
      pcTemplatesApiSupported = false;
      return loadUserTemplates();
    }
    pcTemplatesApiSupported = true;
    const data = await res.json();
    const serverList = Array.isArray(data?.templates) ? (data.templates as TemplateBlueprint[]) : [];
    const localList = loadUserTemplates();
    const mergedMap = new Map<string, TemplateBlueprint>();
    for (const item of [...localList, ...serverList]) {
      if (item?.id && item?.name) {
        mergedMap.set(item.id, { ...item, category: "mine", isUserTemplate: true });
      }
    }
    const merged = Array.from(mergedMap.values()).slice(0, 24);
    writeStorage(USER_TEMPLATES_STORAGE_KEY, JSON.stringify(merged));
    return merged;
  } catch {
    pcTemplatesApiSupported = false;
    return loadUserTemplates();
  }
}

export async function persistUserTemplatesToPc(templates: TemplateBlueprint[]): Promise<void> {
  if (typeof fetch === "undefined" || pcTemplatesApiSupported !== true) return;
  try {
    await fetch("/api/user-templates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ templates }),
    });
  } catch {
    // Web/Vercel static mode has no PC backend; localStorage remains authoritative
  }
}
