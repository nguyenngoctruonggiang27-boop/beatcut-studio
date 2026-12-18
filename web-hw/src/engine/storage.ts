import type {
  ArchetypeChoice,
  AspectMode,
  BeatDensity,
  CaptionCaseMode,
  ColorFilterId,
  DualPhotoDurationMode,
  DualPhotoQuality,
  DualMusicStartMode,
  FavoriteTrackMeta,
  FavoriteTrackRecord,
  ImpactMode,
  Photo1MotionStrength,
  PulseStrength,
  QualityPreset,
  TransitionStyle,
  UserSettings,
} from "./types";

const SETTINGS_KEY = "beatcut_hw_settings_v1";
const DEEPSEEK_CFG_KEY = "beatcut_deepseek_cfg_v1";
const AI_CFG_KEY = "beatcut_ai_cfg_v2";
const DB_NAME = "beatcut-hw-vault";
const DB_VERSION = 1;
const STORE_NAME = "tracks";
export const MAX_FAVORITE_TRACKS = 5;

export const DEFAULT_USER_SETTINGS: UserSettings = {
  colorFilter: "ig_plum_rose_matte",
  colorIntensity: 85,
  gameVolume: 35,
  musicVolume: 100,
  loopShortMusic: true,
  quality: "720p_fast",
  impactMode: "none",
  aspectMode: "original",
  dualColorFilter: "film_vintage_sharp",
  dualColorIntensity: 85,
  dualDurationMode: "auto",
  dualCustomDurationSec: 20,
  dualQuality: "1080p60",
  dualPulseStrength: "medium",
  dualMusicStartMode: "auto_drop",
  dualBeatDensity: "1x",
  dualFlashPercent: 19,
  dualPhoto2KeepOriginal: true,
  dualPhoto2SmoothTilt: true,
  dualVignetteEnabled: true,
  dualTransitionStyle: "double_flash",
  dualPhoto1Motion: "medium",
  dualAiEnabled: false,
  dualAiApiKey: "",
  dualArchetype: "auto",
  fxLightLeak: true,
  fxDust: true,
  fxCaption: true,
  captionCase: "upper_no_accent",
};

const VALID_FILTERS = new Set<ColorFilterId>([
  "ig_plum_rose_matte",
  "film_vintage_sharp",
  "film_cool",
  "none",
  "ig_mist_pink",
  "ig_dark_ff",
  "ig_vintage_film",
  "custom_cube",
]);
const VALID_ASPECTS = new Set<AspectMode>(["original", "9_16_tiktok", "9_16_blur_bg"]);
const VALID_QUALITIES = new Set<QualityPreset>(["720p_fast", "1080p_original"]);
const VALID_IMPACTS = new Set<ImpactMode>(["none", "zoom_punch", "soft_flash"]);
const VALID_DUAL_DURS = new Set<DualPhotoDurationMode>(["auto", "full", "15", "20", "25", "30", "custom"]);
const VALID_DUAL_QUALS = new Set<DualPhotoQuality>(["1080p60", "720p30"]);
const VALID_PULSE_STRENGTHS = new Set<PulseStrength>(["light", "medium", "strong"]);
const VALID_MUSIC_START_MODES = new Set<DualMusicStartMode>(["auto_drop", "start_zero"]);
const VALID_BEAT_DENSITIES = new Set<BeatDensity>(["0.5x", "1x", "2x"]);
const VALID_TRANSITION_STYLES = new Set<TransitionStyle>(["double_flash", "soft_blur", "none"]);
const VALID_P1_MOTIONS = new Set<Photo1MotionStrength>(["subtle", "medium", "strong"]);
const VALID_ARCHETYPES = new Set<ArchetypeChoice>([
  "auto",
  "chill_intro",
  "bw_drop_reveal",
  "stutter_bass",
  "radial_rgb_drop",
  "multi_glitch_grid",
]);
const VALID_CAPTION_CASES = new Set<CaptionCaseMode>(["upper_no_accent", "keep"]);

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeUserSettings(raw: Partial<UserSettings> | null | undefined): UserSettings {
  const d = DEFAULT_USER_SETTINGS;
  if (!raw || typeof raw !== "object") return { ...d };
  const colorFilter = VALID_FILTERS.has(raw.colorFilter as ColorFilterId)
    ? (raw.colorFilter as ColorFilterId)
    : d.colorFilter;
  const dualColorFilter = VALID_FILTERS.has(raw.dualColorFilter as ColorFilterId)
    ? (raw.dualColorFilter as ColorFilterId)
    : d.dualColorFilter;

  const isLegacyPreV3 = typeof raw.dualVignetteEnabled !== "boolean";
  const isLegacyPreV4 = typeof (raw as Partial<UserSettings>).dualPhoto1Motion !== "string";
  const rawFlash =
    (isLegacyPreV3 && Number(raw.dualFlashPercent) === 15) ||
    (isLegacyPreV4 && Number(raw.dualFlashPercent) === 24)
      ? d.dualFlashPercent
      : raw.dualFlashPercent;

  return {
    colorFilter: colorFilter === "custom_cube" ? d.colorFilter : colorFilter,
    colorIntensity: Math.round(clampNum(raw.colorIntensity, 0, 100, d.colorIntensity)),
    gameVolume: Math.round(clampNum(raw.gameVolume, 0, 150, d.gameVolume)),
    musicVolume: Math.round(clampNum(raw.musicVolume, 0, 150, d.musicVolume)),
    loopShortMusic: typeof raw.loopShortMusic === "boolean" ? raw.loopShortMusic : d.loopShortMusic,
    quality: VALID_QUALITIES.has(raw.quality as QualityPreset) ? (raw.quality as QualityPreset) : d.quality,
    impactMode: VALID_IMPACTS.has(raw.impactMode as ImpactMode) ? (raw.impactMode as ImpactMode) : d.impactMode,
    aspectMode: VALID_ASPECTS.has(raw.aspectMode as AspectMode) ? (raw.aspectMode as AspectMode) : d.aspectMode,
    dualColorFilter: dualColorFilter === "custom_cube" ? d.dualColorFilter : dualColorFilter,
    dualColorIntensity: Math.round(clampNum(raw.dualColorIntensity, 0, 100, d.dualColorIntensity)),
    dualDurationMode: VALID_DUAL_DURS.has(raw.dualDurationMode as DualPhotoDurationMode)
      ? (raw.dualDurationMode as DualPhotoDurationMode)
      : d.dualDurationMode,
    dualCustomDurationSec: Number(clampNum(raw.dualCustomDurationSec, 3, 60, d.dualCustomDurationSec).toFixed(1)),
    dualQuality: VALID_DUAL_QUALS.has(raw.dualQuality as DualPhotoQuality)
      ? (raw.dualQuality as DualPhotoQuality)
      : d.dualQuality,
    dualPulseStrength: VALID_PULSE_STRENGTHS.has(raw.dualPulseStrength as PulseStrength)
      ? (raw.dualPulseStrength as PulseStrength)
      : d.dualPulseStrength,
    dualMusicStartMode: VALID_MUSIC_START_MODES.has(raw.dualMusicStartMode as DualMusicStartMode)
      ? (raw.dualMusicStartMode as DualMusicStartMode)
      : d.dualMusicStartMode,
    dualBeatDensity: VALID_BEAT_DENSITIES.has(raw.dualBeatDensity as BeatDensity)
      ? (raw.dualBeatDensity as BeatDensity)
      : d.dualBeatDensity,
    dualFlashPercent: Math.round(clampNum(rawFlash, 0, 40, d.dualFlashPercent)),
    dualPhoto2KeepOriginal:
      typeof raw.dualPhoto2KeepOriginal === "boolean" ? raw.dualPhoto2KeepOriginal : d.dualPhoto2KeepOriginal,
    dualPhoto2SmoothTilt:
      typeof raw.dualPhoto2SmoothTilt === "boolean" ? raw.dualPhoto2SmoothTilt : d.dualPhoto2SmoothTilt,
    dualVignetteEnabled:
      typeof raw.dualVignetteEnabled === "boolean" ? raw.dualVignetteEnabled : d.dualVignetteEnabled,
    dualTransitionStyle: VALID_TRANSITION_STYLES.has(raw.dualTransitionStyle as TransitionStyle)
      ? (raw.dualTransitionStyle as TransitionStyle)
      : d.dualTransitionStyle,
    dualPhoto1Motion: VALID_P1_MOTIONS.has(raw.dualPhoto1Motion as Photo1MotionStrength)
      ? (raw.dualPhoto1Motion as Photo1MotionStrength)
      : d.dualPhoto1Motion,
    dualAiEnabled: typeof raw.dualAiEnabled === "boolean" ? raw.dualAiEnabled : d.dualAiEnabled,
    dualAiApiKey: typeof raw.dualAiApiKey === "string" ? raw.dualAiApiKey.slice(0, 256) : d.dualAiApiKey,
    dualArchetype: VALID_ARCHETYPES.has(raw.dualArchetype as ArchetypeChoice)
      ? (raw.dualArchetype as ArchetypeChoice)
      : d.dualArchetype,
    fxLightLeak: typeof raw.fxLightLeak === "boolean" ? raw.fxLightLeak : d.fxLightLeak,
    fxDust: typeof raw.fxDust === "boolean" ? raw.fxDust : d.fxDust,
    fxCaption: typeof raw.fxCaption === "boolean" ? raw.fxCaption : d.fxCaption,
    captionCase: VALID_CAPTION_CASES.has(raw.captionCase as CaptionCaseMode)
      ? (raw.captionCase as CaptionCaseMode)
      : d.captionCase,
  };
}

export function loadUserSettings(storageObj?: Pick<Storage, "getItem"> | null): UserSettings {
  try {
    const store = storageObj !== undefined ? storageObj : typeof localStorage !== "undefined" ? localStorage : null;
    if (!store) return { ...DEFAULT_USER_SETTINGS };
    const raw = store.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_USER_SETTINGS };
    return sanitizeUserSettings(JSON.parse(raw) as Partial<UserSettings>);
  } catch {
    return { ...DEFAULT_USER_SETTINGS };
  }
}

export function saveUserSettings(
  partial: Partial<UserSettings>,
  storageObj?: Pick<Storage, "getItem" | "setItem"> | null
): UserSettings {
  const merged = sanitizeUserSettings({ ...loadUserSettings(storageObj), ...partial });
  try {
    const store = storageObj !== undefined ? storageObj : typeof localStorage !== "undefined" ? localStorage : null;
    if (store) {
      store.setItem(SETTINGS_KEY, JSON.stringify(merged));
    }
  } catch {
    // Ignore storage quota errors cleanly
  }
  return merged;
}

export interface StoredAiConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  enableVision: boolean;
}

export type StoredDeepSeekConfig = StoredAiConfig;

const DEFAULT_AI_CFG: StoredAiConfig = {
  apiKey: "",
  baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  model: "qwen-flash",
  enableVision: true,
};

export function loadAiConfig(
  storageObj?: Pick<Storage, "getItem"> | null
): StoredAiConfig {
  try {
    const store =
      storageObj !== undefined ? storageObj : typeof localStorage !== "undefined" ? localStorage : null;
    if (!store) return { ...DEFAULT_AI_CFG };
    const raw = store.getItem(AI_CFG_KEY) || store.getItem(DEEPSEEK_CFG_KEY);
    if (!raw) return { ...DEFAULT_AI_CFG };
    const parsed = JSON.parse(raw) as Partial<StoredAiConfig>;
    return {
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.slice(0, 256) : "",
      baseUrl:
        typeof parsed.baseUrl === "string" && parsed.baseUrl.trim()
          ? parsed.baseUrl.trim().slice(0, 256)
          : DEFAULT_AI_CFG.baseUrl,
      model:
        typeof parsed.model === "string" && parsed.model.trim()
          ? parsed.model.trim().slice(0, 128)
          : DEFAULT_AI_CFG.model,
      enableVision:
        typeof parsed.enableVision === "boolean" ? parsed.enableVision : DEFAULT_AI_CFG.enableVision,
    };
  } catch {
    return { ...DEFAULT_AI_CFG };
  }
}

export function saveAiConfig(
  partial: Partial<StoredAiConfig>,
  storageObj?: Pick<Storage, "getItem" | "setItem"> | null
): StoredAiConfig {
  const prev = loadAiConfig(storageObj);
  const next: StoredAiConfig = {
    apiKey: typeof partial.apiKey === "string" ? partial.apiKey.trim().slice(0, 256) : prev.apiKey,
    baseUrl:
      typeof partial.baseUrl === "string" && partial.baseUrl.trim()
        ? partial.baseUrl.trim().slice(0, 256)
        : prev.baseUrl,
    model:
      typeof partial.model === "string" && partial.model.trim()
        ? partial.model.trim().slice(0, 128)
        : prev.model,
    enableVision:
      typeof partial.enableVision === "boolean" ? partial.enableVision : prev.enableVision,
  };
  try {
    const store =
      storageObj !== undefined ? storageObj : typeof localStorage !== "undefined" ? localStorage : null;
    if (store) {
      store.setItem(AI_CFG_KEY, JSON.stringify(next));
      store.setItem(DEEPSEEK_CFG_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage quota errors cleanly
  }
  return next;
}

export const loadDeepSeekConfig = loadAiConfig;
export const saveDeepSeekConfig = saveAiConfig;

function openVaultDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("Trình duyệt không hỗ trợ IndexedDB cho Kho nhạc tủ."));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Không mở được Kho nhạc IndexedDB."));
  });
}

function toMeta(rec: FavoriteTrackRecord): FavoriteTrackMeta {
  return {
    id: rec.id,
    name: rec.name,
    durationSec: rec.durationSec,
    mimeType: rec.mimeType,
    savedAt: rec.savedAt,
  };
}

export async function listFavoriteTracks(): Promise<FavoriteTrackMeta[]> {
  const db = await openVaultDB();
  try {
    return await new Promise<FavoriteTrackMeta[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const list = ((req.result as FavoriteTrackRecord[]) || []).map(toMeta);
        list.sort((a, b) => b.savedAt - a.savedAt);
        resolve(list);
      };
      req.onerror = () => reject(req.error || new Error("Lỗi đọc danh sách Kho nhạc tủ."));
    });
  } finally {
    db.close();
  }
}

export async function saveFavoriteTrack(
  name: string,
  buffer: ArrayBuffer,
  durationSec: number,
  mimeType: string
): Promise<FavoriteTrackMeta> {
  const cleanName = (name || "Nhac_yeu_thich.mp3").trim();
  const safeCopy = buffer.slice(0);
  const db = await openVaultDB();
  try {
    const existing = await new Promise<FavoriteTrackRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as FavoriteTrackRecord[]) || []);
      req.onerror = () => reject(req.error || new Error("Lỗi kiểm tra Kho nhạc tủ."));
    });

    const duplicate = existing.find((t) => t.name === cleanName);
    if (!duplicate && existing.length >= MAX_FAVORITE_TRACKS) {
      throw new Error(`Kho nhạc tủ tối đa ${MAX_FAVORITE_TRACKS} bài — hãy xóa bớt 1 bài trước khi lưu mới.`);
    }

    const rec: FavoriteTrackRecord = {
      id: duplicate ? duplicate.id : `trk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: cleanName,
      durationSec: Math.max(0, Number.isFinite(durationSec) ? durationSec : 0),
      mimeType: mimeType || "audio/mpeg",
      savedAt: Date.now(),
      buffer: safeCopy,
    };

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(rec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("Không lưu được bài nhạc vào Kho tủ."));
    });
    return toMeta(rec);
  } finally {
    db.close();
  }
}

export async function getFavoriteTrack(id: string): Promise<FavoriteTrackRecord | null> {
  const db = await openVaultDB();
  try {
    return await new Promise<FavoriteTrackRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve((req.result as FavoriteTrackRecord) || null);
      req.onerror = () => reject(req.error || new Error("Không đọc được file nhạc trong Kho tủ."));
    });
  } finally {
    db.close();
  }
}

export async function deleteFavoriteTrack(id: string): Promise<void> {
  const db = await openVaultDB();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("Không xóa được bài nhạc trong Kho tủ."));
    });
  } finally {
    db.close();
  }
}
