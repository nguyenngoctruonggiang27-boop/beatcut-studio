/**
 * Modular GLSL ES 300 CapCut FX helpers for Auto-Director archetypes:
 * - lightLeakMask: warm orange organic corner leak (Screen blend)
 * - dustSparkle: procedural twinkling glitter / bokeh specks for high-res 1080p
 * - glitchShift: horizontal slice offsets for multi_glitch_grid Drop cut
 * - gridUv: 3x3 mosaic coordinates with soft divider gap helper
 */
export const GLSL_CAPCUT_FX_MODULES = `
float fxHash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

vec2 gridUv(vec2 imgLocal, float gm) {
  return gm > 0.001 ? mix(imgLocal, fract(imgLocal * 3.0), gm) : imgLocal;
}

vec2 glitchShift(vec2 sampleLocal, float gAmt, float t) {
  float fr = floor(t * 30.0);
  float band = floor(sampleLocal.y * 24.0);
  float h = fxHash21(vec2(band + fr * 7.0, fr));
  float off = (h > 0.55 ? (h - 0.55) * 0.12 : 0.0) * gAmt;
  return vec2(sampleLocal.x + off, sampleLocal.y);
}

float lightLeakMask(vec2 vUv, float t) {
  vec2 p = vec2(vUv.x, 1.0 - vUv.y);
  vec2 dv = (p - vec2(-0.05)) * vec2(1.0, 0.75);
  float leak = exp(-dot(dv, dv) * 3.2) + 0.55 * exp(-p.x * p.x * 18.0);
  return leak * (0.85 + 0.15 * sin(t * 2.3));
}

float dustSparkle(vec2 vUv, vec2 res, float t) {
  vec2 pxSpace = vUv * res;
  vec2 cell = floor((pxSpace + vec2(t * 10.0, -t * 16.0)) / 64.0);
  vec2 local = fract((pxSpace + vec2(t * 10.0, -t * 16.0)) / 64.0);
  float h = fxHash21(cell + vec2(3.7, 9.1));
  if (h <= 0.985) return 0.0;
  vec2 center = vec2(fract(h * 29.3), fract(h * 61.7));
  float d = length((local - center) * 64.0);
  float twinkle = 0.5 + 0.5 * sin(t * 6.0 + h * 40.0);
  return smoothstep(2.5, 0.0, d) * twinkle;
}
`;
