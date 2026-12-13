import type { AiMusicDirection } from "./types";

/** Resample mono Float32Array to 16kHz 16-bit PCM WAV (<= maxSec) encoded as base64 for compact Gemini audio input. */
export function encodeMonoWavBase64(mono: Float32Array, sampleRate: number, maxSec = 90): string {
  const srIn = Math.max(8000, sampleRate);
  const targetSr = 16000;
  const maxSamples = Math.min(mono.length, Math.floor(maxSec * srIn));
  const outSamples = Math.max(1600, Math.floor((maxSamples * targetSr) / srIn));

  const byteLen = 44 + outSamples * 2;
  const buf = new ArrayBuffer(byteLen);
  const view = new DataView(buf);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, byteLen - 8, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, targetSr, true);
  view.setUint32(28, targetSr * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, outSamples * 2, true);

  const ratio = maxSamples / outSamples;
  for (let i = 0; i < outSamples; i++) {
    const srcIdx = Math.min(maxSamples - 1, Math.floor(i * ratio));
    const s = Number.isFinite(mono[srcIdx]) ? Math.max(-1, Math.min(1, mono[srcIdx])) : 0;
    view.setInt16(44 + i * 2, s < 0 ? s * 32768 : s * 32767, true);
  }

  const u8 = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/**
 * Optional Gemini client-side Music Director:
 * Analyzes compact 16kHz mono WAV and returns strict JSON anchors
 * { bpm, bestClipStartSec, exactDropImpactSec, drumActiveRanges, photo1Pace, energyProfile }.
 */
export async function analyzeMusicWithGemini(
  mono: Float32Array,
  sampleRate: number,
  clipDurationSec: number,
  apiKey: string,
  model = "gemini-2.5-flash"
): Promise<AiMusicDirection> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) {
    throw new Error("Chưa nhập Gemini API Key.");
  }

  const trackDur = Math.max(1, mono.length / Math.max(8000, sampleRate));
  const wavB64 = encodeMonoWavBase64(mono, sampleRate, 90);
  const prompt = [
    `Analyze this music track (total analyzed audio <= ${Math.min(90, trackDur).toFixed(1)}s) for a ${clipDurationSec.toFixed(0)}s CapCut 2-Photo transition video.`,
    "Photo 1 plays during an atmospheric build-up/lead-in (~4.0-6.5s) and cuts EXACTLY on the first heavy kick/bass Drop impact (`exactDropImpactSec`), switching to Photo 2.",
    "Identify:",
    "1) `bpm`: real tempo in BPM (65..175).",
    "2) `bestClipStartSec`: optimal clip start timestamp in the track (seconds, >= 0) so build-up runs ~4.5-5.5s into the strongest drop.",
    "3) `exactDropImpactSec`: EXACT timestamp (seconds in original audio) of the first peak bass/kick impact at Drop (NOT early build-up).",
    "4) `drumActiveRanges`: array of `[startSec, endSec]` ranges where real kick drums are hitting (exclude vocal/piano-only intros & breakdowns!).",
    "5) `photo1Pace`: \"slow\" or \"medium\" based on intro groove.",
    "6) `energyProfile`: short Vietnamese phrase summarizing the drop structure (e.g. \"Intro vocal 0-5s -> Nổ Drop bass 4/4\").",
    "Return ONLY valid JSON matching those 6 keys.",
  ].join("\n");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { inlineData: { mimeType: "audio/wav", data: wavB64 } },
            { text: prompt },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`Gemini API HTTP ${resp.status}: ${errText.slice(0, 120)}`);
  }

  const data = (await resp.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  if (!rawText) {
    throw new Error("Gemini API không trả về JSON hợp lệ.");
  }

  let parsed: Partial<AiMusicDirection>;
  try {
    parsed = JSON.parse(rawText) as Partial<AiMusicDirection>;
  } catch {
    const m = rawText.match(/\{[\s\S]*\}/);
    if (!m) throw new Error("Không parse được JSON từ Gemini AI.");
    parsed = JSON.parse(m[0]) as Partial<AiMusicDirection>;
  }

  const bpm = Number(parsed.bpm);
  const start = Number(parsed.bestClipStartSec);
  const drop = Number(parsed.exactDropImpactSec);
  if (!Number.isFinite(bpm) || !Number.isFinite(start) || !Number.isFinite(drop)) {
    throw new Error("Dữ liệu AI Music Director thiếu bpm/start/drop hợp lệ.");
  }

  const ranges: [number, number][] = Array.isArray(parsed.drumActiveRanges)
    ? parsed.drumActiveRanges
        .filter((r): r is [number, number] => Array.isArray(r) && r.length >= 2 && Number.isFinite(Number(r[0])) && Number.isFinite(Number(r[1])))
        .map(([a, b]) => [Math.max(0, Number(a)), Math.min(trackDur, Number(b))] as [number, number])
        .filter(([a, b]) => b > a + 0.1)
    : [];

  return {
    bpm: Math.max(65, Math.min(175, Math.round(bpm))),
    bestClipStartSec: Math.max(0, Math.min(Math.max(0, trackDur - 1.5), start)),
    exactDropImpactSec: Math.max(0.4, Math.min(trackDur - 0.2, drop)),
    drumActiveRanges: ranges,
    photo1Pace: parsed.photo1Pace === "medium" ? "medium" : "slow",
    energyProfile: typeof parsed.energyProfile === "string" && parsed.energyProfile.trim() ? parsed.energyProfile.trim() : "AI Gemini Đã Khóa Nhịp",
  };
}
