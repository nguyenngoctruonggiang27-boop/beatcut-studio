export interface ParsedCubeLut {
  title: string;
  size: number;
  data: Uint8Array; // RGBA 8-bit packed (size * size * size * 4) for universal WebGL2 TEXTURE_3D
}

/**
 * Parse an Adobe `.cube` 3D LUT file into a Uint8Array RGBA buffer.
 * Supports TITLE, LUT_3D_SIZE, DOMAIN_MIN, DOMAIN_MAX, and # comments.
 */
export function parseCubeLut(content: string): ParsedCubeLut {
  const lines = content.split(/\r?\n/);
  let title = "Custom LUT";
  let size = 0;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const entries: number[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (line.startsWith("TITLE")) {
      const m = line.match(/^TITLE\s+"?(.*?)"?$/);
      if (m && m[1]) title = m[1].trim();
      continue;
    }
    if (line.startsWith("LUT_3D_SIZE")) {
      const parts = line.split(/\s+/);
      size = parseInt(parts[1] || "0", 10);
      continue;
    }
    if (line.startsWith("LUT_1D_SIZE")) {
      throw new Error("Chỉ hỗ trợ file 3D LUT (.cube có LUT_3D_SIZE), chưa hỗ trợ 1D LUT.");
    }
    if (line.startsWith("DOMAIN_MIN")) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length >= 3 && p.every(Number.isFinite)) {
        domainMin = [p[0], p[1], p[2]];
      }
      continue;
    }
    if (line.startsWith("DOMAIN_MAX")) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length >= 3 && p.every(Number.isFinite)) {
        domainMax = [p[0], p[1], p[2]];
      }
      continue;
    }

    const parts = line.split(/\s+/);
    if (parts.length >= 3) {
      const r = Number(parts[0]);
      const g = Number(parts[1]);
      const b = Number(parts[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        const nr = (r - domainMin[0]) / Math.max(1e-6, domainMax[0] - domainMin[0]);
        const ng = (g - domainMin[1]) / Math.max(1e-6, domainMax[1] - domainMin[1]);
        const nb = (b - domainMin[2]) / Math.max(1e-6, domainMax[2] - domainMin[2]);
        entries.push(
          Math.max(0, Math.min(255, Math.round(nr * 255))),
          Math.max(0, Math.min(255, Math.round(ng * 255))),
          Math.max(0, Math.min(255, Math.round(nb * 255))),
          255
        );
      }
    }
  }

  if (size < 2 || size > 65) {
    throw new Error(`LUT_3D_SIZE không hợp lệ (${size}). Cần từ 2 đến 65.`);
  }
  const expectedBytes = size * size * size * 4;
  if (entries.length !== expectedBytes) {
    throw new Error(
      `Số dòng RGB trong file .cube không khớp kích thước ${size}³ (có ${entries.length / 4}, cần ${size * size * size}).`
    );
  }

  return {
    title,
    size,
    data: new Uint8Array(entries),
  };
}
