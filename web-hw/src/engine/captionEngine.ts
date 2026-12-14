import type { CaptionCaseMode, CaptionCue } from "./types";

export interface LrcEntry {
  time: number;
  text: string;
}

export interface CaptionVisualState {
  cue: CaptionCue;
  alpha: number;
  blurPx01: number;
  slideX: number;
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

function smooth01(x: number): number {
  const u = clamp01(x);
  return u * u * (3 - 2 * u);
}

export function parseLrc(text: string): LrcEntry[] {
  const tagRe = /\[(\d{1,2}):(\d{1,2}(?:\.\d{1,3})?)\]/g;
  const entries: LrcEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const times: number[] = [];
    tagRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(line)) !== null) {
      const mins = Number(m[1]);
      const secs = Number(m[2]);
      if (Number.isFinite(mins) && Number.isFinite(secs)) {
        times.push(mins * 60 + secs);
      }
    }
    if (times.length === 0) continue; // skips metadata like [ar:...], [ti:...]
    const lyric = line.replace(tagRe, "").trim();
    if (!lyric) continue;
    for (const t of times) {
      entries.push({ time: Number(t.toFixed(3)), text: lyric });
    }
  }
  return entries.sort((a, b) => a.time - b.time);
}

export function isLrc(text: string): boolean {
  return parseLrc(text).length >= 2;
}

export function applyCaseMode(s: string, mode: CaptionCaseMode): string {
  const clean = s.trim();
  if (mode === "keep") return clean;
  return clean
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toUpperCase();
}

export function formatCaptionLine2(s: string): string {
  const stripped = s.replace(/^[~\s]+|[~\s]+$/g, "");
  return stripped ? `~ ${stripped} ~` : "";
}

export function splitLyricsToPhrases(raw: string): string[] {
  const phrases: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.length <= 28) {
      phrases.push(line);
      continue;
    }
    const mid = Math.floor(line.length / 2);
    const commaIdx = line.indexOf(",");
    if (commaIdx >= 6 && commaIdx <= line.length - 6) {
      phrases.push(line.slice(0, commaIdx + 1).trim(), line.slice(commaIdx + 1).trim());
      continue;
    }
    let splitAt = -1;
    let bestDist = Infinity;
    for (let i = 1; i < line.length - 1; i++) {
      if (line[i] === " ") {
        const d = Math.abs(i - mid);
        if (d < bestDist) {
          bestDist = d;
          splitAt = i;
        }
      }
    }
    if (splitAt > 0) {
      phrases.push(line.slice(0, splitAt).trim(), line.slice(splitAt + 1).trim());
    } else {
      phrases.push(line);
    }
  }
  return phrases.filter(Boolean);
}

export function pairPhrases(phrases: string[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (let i = 0; i < phrases.length; i += 2) {
    pairs.push([phrases[i] ?? "", phrases[i + 1] ?? ""]);
  }
  return pairs;
}

export function buildCuesFromLrc(
  entries: LrcEntry[],
  clipStartSec: number,
  clipDur: number,
  mode: CaptionCaseMode
): CaptionCue[] {
  const cues: CaptionCue[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const first = entries[i];
    const second = entries[i + 1];
    const startRaw = first.time - clipStartSec;
    const nextStartRaw =
      i + 2 < entries.length ? entries[i + 2].time - clipStartSec : Math.min(clipDur, startRaw + 4.0);
    if (nextStartRaw <= 0 || startRaw >= clipDur) continue;
    const start = Number(Math.max(0, Math.min(clipDur - 0.05, startRaw)).toFixed(3));
    const end = Number(Math.max(start + 0.1, Math.min(clipDur, nextStartRaw)).toFixed(3));
    cues.push({
      start,
      end,
      line1: applyCaseMode(first.text, mode),
      line2: second ? formatCaptionLine2(applyCaseMode(second.text, mode)) : "",
    });
  }
  return cues;
}

export function buildCuesEvenly(
  raw: string,
  clipDur: number,
  anchorTimes: number[],
  mode: CaptionCaseMode
): CaptionCue[] {
  const phrases = splitLyricsToPhrases(raw);
  const pairs = pairPhrases(phrases);
  if (pairs.length === 0) return [];

  const winStart = 0.4;
  const winEnd = Math.max(winStart + 0.5, clipDur - 0.3);
  const slot = (winEnd - winStart) / pairs.length;

  const rawStarts = pairs.map((_, idx) => {
    const base = winStart + idx * slot;
    let best = base;
    let bestDist = 0.25;
    for (const a of anchorTimes) {
      const d = Math.abs(a - base);
      if (d <= bestDist) {
        bestDist = d;
        best = a;
      }
    }
    return Math.max(winStart, Math.min(winEnd - 0.2, best));
  });

  // Ensure strictly monotonic starts
  for (let i = 1; i < rawStarts.length; i++) {
    if (rawStarts[i] <= rawStarts[i - 1] + 0.2) {
      rawStarts[i] = Math.min(winEnd - 0.15, rawStarts[i - 1] + Math.max(0.25, slot * 0.5));
    }
  }

  return pairs.map(([p1, p2], idx) => {
    const start = Number(rawStarts[idx].toFixed(3));
    const nextS = idx + 1 < rawStarts.length ? rawStarts[idx + 1] - 0.05 : winEnd;
    const end = Number(Math.max(start + 0.15, Math.min(clipDur, nextS)).toFixed(3));
    return {
      start,
      end,
      line1: applyCaseMode(p1, mode),
      line2: formatCaptionLine2(applyCaseMode(p2, mode)),
    };
  });
}

export function buildCaptionCues(
  raw: string,
  opts: {
    clipStartSec: number;
    clipDur: number;
    anchorTimes: number[];
    caseMode: CaptionCaseMode;
  }
): CaptionCue[] {
  const entries = parseLrc(raw);
  if (entries.length >= 2) {
    return buildCuesFromLrc(entries, opts.clipStartSec, opts.clipDur, opts.caseMode);
  }
  return buildCuesEvenly(raw, opts.clipDur, opts.anchorTimes, opts.caseMode);
}

export function getCaptionVisualState(cues: CaptionCue[], t: number): CaptionVisualState | null {
  for (const cue of cues) {
    if (t >= cue.start && t <= cue.end) {
      const inU = clamp01((t - cue.start) / 0.22);
      const outU = clamp01((cue.end - t) / 0.18);
      const sIn = smooth01(inU);
      const sOut = smooth01(outU);
      return {
        cue,
        alpha: sIn * sOut,
        blurPx01: 1 - sIn,
        slideX: (1 - sIn) * 0.03,
      };
    }
  }
  return null;
}
