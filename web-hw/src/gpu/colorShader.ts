import type { AspectMode, ColorFilterId } from "../engine/types";
import type { ParsedCubeLut } from "./cubeParser";

export interface ColorPresetMeta {
  id: ColorFilterId;
  label: string;
  defaultIntensity: number;
}

export const COLOR_PRESETS: ColorPresetMeta[] = [
  { id: "ig_plum_rose_matte", label: "IG Hồng Mận Mờ (Chuẩn mẫu)", defaultIntensity: 85 },
  { id: "none", label: "Gốc (Không lọc)", defaultIntensity: 100 },
  { id: "ig_mist_pink", label: "IG Hồng Sương (TikTok Trend)", defaultIntensity: 75 },
  { id: "ig_dark_ff", label: "IG Hồng Tối Đậm (Free Fire CC)", defaultIntensity: 75 },
  { id: "ig_vintage_film", label: "IG Film Cổ Điển", defaultIntensity: 75 },
  { id: "custom_cube", label: "Nạp file .cube 3D LUT riêng", defaultIntensity: 85 },
];

export interface RenderColorOptions {
  preset: ColorFilterId;
  intensity: number; // 0..1
  aspectMode: AspectMode;
  flipSourceY?: boolean;
}

const VERT_SRC = `#version 300 es
in vec2 a_pos;
uniform vec4 u_uvRect;
uniform float u_flipY;
out vec2 v_uv;
void main() {
  vec2 rawUv = a_pos * 0.5 + 0.5;
  float y = mix(rawUv.y, 1.0 - rawUv.y, u_flipY);
  v_uv = u_uvRect.xy + vec2(rawUv.x, y) * u_uvRect.zw;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const GRADE_FRAG_SRC = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
uniform sampler2D u_tex;
uniform sampler3D u_lut;
uniform int u_mode; // 0=none, 1=ig_plum_rose_matte, 2=ig_mist_pink, 3=ig_dark_ff, 4=ig_vintage_film, 5=custom_cube
uniform float u_intensity;
uniform float u_lutSize;
uniform float u_dim;
out vec4 fragColor;

vec3 rgb2hsl(vec3 c) {
  float cmax = max(c.r, max(c.g, c.b));
  float cmin = min(c.r, min(c.g, c.b));
  float d = cmax - cmin;
  float l = 0.5 * (cmax + cmin);
  float s = d > 1e-5 ? d / max(1e-5, 1.0 - abs(2.0 * l - 1.0)) : 0.0;
  float h = 0.0;
  if (d > 1e-5) {
    if (cmax == c.r) h = mod((c.g - c.b) / d, 6.0);
    else if (cmax == c.g) h = (c.b - c.r) / d + 2.0;
    else h = (c.r - c.g) / d + 4.0;
    h *= 60.0;
    if (h < 0.0) h += 360.0;
  }
  return vec3(h, clamp(s, 0.0, 1.0), clamp(l, 0.0, 1.0));
}

float hue2rgb(float p, float q, float t) {
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}

vec3 hsl2rgb(vec3 hsl) {
  float h = hsl.x / 360.0;
  float s = hsl.y;
  float l = hsl.z;
  if (s <= 1e-5) return vec3(l);
  float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
  float p = 2.0 * l - q;
  return clamp(vec3(
    hue2rgb(p, q, h + 1.0 / 3.0),
    hue2rgb(p, q, h),
    hue2rgb(p, q, h - 1.0 / 3.0)
  ), 0.0, 1.0);
}

float hueBandWeight(float h, float low, float high, float feather) {
  float center = low <= high ? 0.5 * (low + high) : mod(0.5 * (low + high + 360.0), 360.0);
  float halfW = low <= high ? 0.5 * (high - low) : 0.5 * ((high + 360.0) - low);
  float dist = abs(mod(h - center + 180.0, 360.0) - 180.0);
  return clamp((halfW + feather - dist) / feather, 0.0, 1.0);
}

float quadCurve(float x, float y0, float y5, float y1) {
  float y = y0 * (1.0 - x) * (1.0 - 2.0 * x) + 4.0 * y5 * x * (1.0 - x) + y1 * x * (2.0 * x - 1.0);
  return clamp(y, 0.0, 1.0);
}

vec3 gradePlumRoseMatte(vec3 rgb) {
  vec3 hsl = rgb2hsl(rgb);
  float wG = hueBandWeight(hsl.x, 65.0, 165.0, 10.0);
  float wB = hueBandWeight(hsl.x, 175.0, 250.0, 10.0);
  float wR = hueBandWeight(hsl.x, 330.0, 20.0, 10.0);
  float wSum = wG + wB + wR;
  float norm = wSum > 1.0 ? 1.0 / wSum : 1.0;
  wG *= norm; wB *= norm; wR *= norm;

  float satMult = 0.78 + wG * (0.50 - 0.78) + wB * (0.62 - 0.78) + wR * (0.95 - 0.78);
  float sNew = clamp(hsl.y * satMult, 0.0, 1.0);
  float chromaGate = clamp(hsl.y / 0.15, 0.0, 1.0);
  float lNew = clamp(hsl.z * (1.0 - 0.08 * wG * chromaGate), 0.0, 1.0);
  vec3 muted = hsl2rgb(vec3(hsl.x, sNew, lNew));

  return vec3(
    quadCurve(muted.r, 0.135, 0.532, 0.960),
    quadCurve(muted.g, 0.072, 0.478, 0.935),
    quadCurve(muted.b, 0.122, 0.486, 0.942)
  );
}

vec3 gradeMistPink(vec3 rgb) {
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 c = mix(vec3(luma), rgb, 0.90);
  c = (c - 0.5) * 1.12 + 0.47;
  c = vec3(
    quadCurve(clamp(c.r, 0.0, 1.0), 0.04, 0.52, 0.97),
    quadCurve(clamp(c.g, 0.0, 1.0), 0.025, 0.48, 0.945),
    quadCurve(clamp(c.b, 0.0, 1.0), 0.045, 0.515, 0.975)
  );
  return c;
}

vec3 gradeDarkFF(vec3 rgb) {
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 c = mix(vec3(luma), rgb, 0.94);
  c = (c - 0.5) * 1.22 + 0.44;
  return vec3(
    quadCurve(clamp(c.r, 0.0, 1.0), 0.055, 0.49, 0.96),
    quadCurve(clamp(c.g, 0.0, 1.0), 0.02, 0.42, 0.90),
    quadCurve(clamp(c.b, 0.0, 1.0), 0.05, 0.475, 0.95)
  );
}

vec3 gradeVintageFilm(vec3 rgb) {
  vec3 hsl = rgb2hsl(rgb);
  hsl.y *= 0.80;
  vec3 c = hsl2rgb(hsl);
  return vec3(
    quadCurve(c.r, 0.08, 0.51, 0.95),
    quadCurve(c.g, 0.07, 0.495, 0.93),
    quadCurve(c.b, 0.06, 0.455, 0.88)
  );
}

void main() {
  vec4 src = texture(u_tex, clamp(v_uv, 0.0, 1.0));
  vec3 orig = src.rgb * u_dim;
  float a = clamp(u_intensity, 0.0, 1.0);
  if (u_mode == 0 || a <= 0.01) {
    fragColor = vec4(orig, 1.0);
    return;
  }
  vec3 graded = orig;
  if (u_mode == 1) graded = gradePlumRoseMatte(orig);
  else if (u_mode == 2) graded = gradeMistPink(orig);
  else if (u_mode == 3) graded = gradeDarkFF(orig);
  else if (u_mode == 4) graded = gradeVintageFilm(orig);
  else if (u_mode == 5) {
    float n = max(2.0, u_lutSize);
    vec3 coord = orig * ((n - 1.0) / n) + (0.5 / n);
    graded = texture(u_lut, coord).rgb;
  }
  fragColor = vec4(mix(orig, graded, a), 1.0);
}`;

const BLUR_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_texelStep;
out vec4 fragColor;
void main() {
  vec3 sum = texture(u_tex, v_uv).rgb * 0.227027;
  vec2 s1 = u_texelStep * 1.384615;
  vec2 s2 = u_texelStep * 3.230769;
  sum += texture(u_tex, clamp(v_uv + s1, 0.0, 1.0)).rgb * 0.316216;
  sum += texture(u_tex, clamp(v_uv - s1, 0.0, 1.0)).rgb * 0.316216;
  sum += texture(u_tex, clamp(v_uv + s2, 0.0, 1.0)).rgb * 0.070270;
  sum += texture(u_tex, clamp(v_uv - s2, 0.0, 1.0)).rgb * 0.070270;
  fragColor = vec4(sum, 1.0);
}`;

const COMPOSITE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_baseTex;
uniform sampler2D u_blurTex;
uniform float u_hazeOpacity;
uniform float u_vigStrength;
uniform float u_aspect;
out vec4 fragColor;
void main() {
  vec3 base = texture(u_baseTex, v_uv).rgb;
  vec3 outCol = base;
  if (u_hazeOpacity > 0.001) {
    vec3 blurCol = texture(u_blurTex, v_uv).rgb;
    vec3 screenCol = 1.0 - (1.0 - base) * (1.0 - blurCol);
    outCol = mix(base, screenCol, u_hazeOpacity);
  }
  if (u_vigStrength > 0.001) {
    vec2 centered = (v_uv - 0.5) * vec2(u_aspect, 1.0);
    float d = length(centered) / max(0.01, length(vec2(0.5 * u_aspect, 0.5)));
    float vig = mix(1.0, 1.0 - 0.22 * pow(clamp(d, 0.0, 1.0), 1.8), u_vigStrength);
    outCol *= vig;
  }
  fragColor = vec4(clamp(outCol, 0.0, 1.0), 1.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("Không tạo được WebGL2 shader.");
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || "Shader compile error";
    gl.deleteShader(sh);
    throw new Error(log);
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error("Không tạo được WebGL2 program.");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || "Program link error";
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

interface RenderTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  w: number;
  h: number;
}

export class WebGL2ColorProcessor {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly gl: WebGL2RenderingContext;

  private gradeProg: WebGLProgram;
  private blurProg: WebGLProgram;
  private compProg: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private srcTex: WebGLTexture;
  private lutTex: WebGLTexture;
  private lutSize = 2;
  private hasCustomLut = false;

  private gradeTarget: RenderTarget | null = null;
  private blurA: RenderTarget | null = null;
  private blurB: RenderTarget | null = null;
  private width = 0;
  private height = 0;

  constructor(canvas: HTMLCanvasElement | OffscreenCanvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
    }) as WebGL2RenderingContext | null;
    if (!gl) {
      throw new Error("Trình duyệt không hỗ trợ WebGL2 để xử lý màu phần cứng GPU.");
    }
    this.gl = gl;

    this.gradeProg = linkProgram(gl, VERT_SRC, GRADE_FRAG_SRC);
    this.blurProg = linkProgram(gl, VERT_SRC, BLUR_FRAG_SRC);
    this.compProg = linkProgram(gl, VERT_SRC, COMPOSITE_FRAG_SRC);

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("Không khởi tạo được VAO/VBO WebGL2.");
    this.vao = vao;
    this.vbo = vbo;

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    const srcTex = gl.createTexture();
    const lutTex = gl.createTexture();
    if (!srcTex || !lutTex) throw new Error("Không tạo được Texture WebGL2.");
    this.srcTex = srcTex;
    this.lutTex = lutTex;

    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.initDefaultIdentityLut();
  }

  private initDefaultIdentityLut(): void {
    const gl = this.gl;
    const identity = new Uint8Array([
      0, 0, 0, 255, 255, 0, 0, 255,
      0, 255, 0, 255, 255, 255, 0, 255,
      0, 0, 255, 255, 255, 0, 255, 255,
      0, 255, 255, 255, 255, 255, 255, 255,
    ]);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, identity);
    this.lutSize = 2;
  }

  setCustomCubeLut(lut: ParsedCubeLut): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA8,
      lut.size,
      lut.size,
      lut.size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      lut.data
    );
    this.lutSize = lut.size;
    this.hasCustomLut = true;
  }

  private createTarget(w: number, h: number): RenderTarget {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, tex, w, h };
  }

  private freeTarget(t: RenderTarget | null): void {
    if (!t) return;
    this.gl.deleteFramebuffer(t.fbo);
    this.gl.deleteTexture(t.tex);
  }

  resize(width: number, height: number): void {
    const w = Math.max(2, width & ~1);
    const h = Math.max(2, height & ~1);
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.canvas.width = w;
    this.canvas.height = h;

    this.freeTarget(this.gradeTarget);
    this.freeTarget(this.blurA);
    this.freeTarget(this.blurB);

    const bw = Math.max(16, (Math.floor(w / 4) >> 1) << 1);
    const bh = Math.max(16, (Math.floor(h / 4) >> 1) << 1);
    this.gradeTarget = this.createTarget(w, h);
    this.blurA = this.createTarget(bw, bh);
    this.blurB = this.createTarget(bw, bh);
  }

  private presetToModeInt(preset: ColorFilterId): number {
    switch (preset) {
      case "ig_plum_rose_matte":
        return 1;
      case "ig_mist_pink":
        return 2;
      case "ig_dark_ff":
        return 3;
      case "ig_vintage_film":
        return 4;
      case "custom_cube":
        return this.hasCustomLut ? 5 : 0;
      case "none":
      default:
        return 0;
    }
  }

  render(source: TexImageSource, srcW: number, srcH: number, opts: RenderColorOptions): void {
    if (this.width <= 0 || this.height <= 0) {
      this.resize(srcW, srcH);
    }
    const gl = this.gl;
    const mode = this.presetToModeInt(opts.preset);
    const intensity = Math.max(0, Math.min(1, opts.intensity));
    const flipY = opts.flipSourceY === false ? 0.0 : 1.0;

    gl.bindVertexArray(this.vao);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);

    // Pass 1: Color grade + aspect handling into gradeTarget
    const gt = this.gradeTarget!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, gt.fbo);
    gl.viewport(0, 0, gt.w, gt.h);
    gl.clearColor(0.05, 0.05, 0.07, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.gradeProg);
    gl.uniform1i(gl.getUniformLocation(this.gradeProg, "u_tex"), 0);
    gl.uniform1i(gl.getUniformLocation(this.gradeProg, "u_lut"), 1);
    gl.uniform1i(gl.getUniformLocation(this.gradeProg, "u_mode"), mode);
    gl.uniform1f(gl.getUniformLocation(this.gradeProg, "u_intensity"), intensity);
    gl.uniform1f(gl.getUniformLocation(this.gradeProg, "u_lutSize"), this.lutSize);
    gl.uniform1f(gl.getUniformLocation(this.gradeProg, "u_flipY"), flipY);

    const srcAspect = Math.max(0.01, srcW / Math.max(1, srcH));
    const dstAspect = Math.max(0.01, gt.w / Math.max(1, gt.h));

    if (opts.aspectMode === "9_16_tiktok" && Math.abs(srcAspect - dstAspect) > 0.03) {
      // Backdrop cover (cropped horizontally & dimmed for blurred 9:16 fill)
      const coverW = srcAspect > dstAspect ? dstAspect / srcAspect : 1.0;
      const coverH = srcAspect > dstAspect ? 1.0 : srcAspect / dstAspect;
      gl.uniform4f(
        gl.getUniformLocation(this.gradeProg, "u_uvRect"),
        (1.0 - coverW) * 0.5,
        (1.0 - coverH) * 0.5,
        coverW,
        coverH
      );
      gl.uniform1f(gl.getUniformLocation(this.gradeProg, "u_dim"), 0.36);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // Centered crisp foreground preserving aspect ratio
      const fitScaleW = srcAspect > dstAspect ? 1.0 : srcAspect / dstAspect;
      const fitScaleH = srcAspect > dstAspect ? dstAspect / srcAspect : 1.0;
      const vx = Math.round(((1.0 - fitScaleW) * 0.5) * gt.w);
      const vy = Math.round(((1.0 - fitScaleH) * 0.5) * gt.h);
      const vw = Math.max(2, Math.round(fitScaleW * gt.w));
      const vh = Math.max(2, Math.round(fitScaleH * gt.h));
      gl.viewport(vx, vy, vw, vh);
      gl.uniform4f(gl.getUniformLocation(this.gradeProg, "u_uvRect"), 0, 0, 1, 1);
      gl.uniform1f(gl.getUniformLocation(this.gradeProg, "u_dim"), 1.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.viewport(0, 0, gt.w, gt.h);
    } else {
      gl.uniform4f(gl.getUniformLocation(this.gradeProg, "u_uvRect"), 0, 0, 1, 1);
      gl.uniform1f(gl.getUniformLocation(this.gradeProg, "u_dim"), 1.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    const useHaze = (mode === 1 || mode === 2) && intensity > 0.01;
    const hazeOpacity = mode === 1 ? 0.1 * intensity : mode === 2 ? 0.08 * intensity : 0.0;
    const vigStrength = mode === 0 ? 0.0 : intensity;

    if (useHaze) {
      const ba = this.blurA!;
      const bb = this.blurB!;
      gl.useProgram(this.blurProg);
      gl.uniform1i(gl.getUniformLocation(this.blurProg, "u_tex"), 0);
      gl.uniform4f(gl.getUniformLocation(this.blurProg, "u_uvRect"), 0, 0, 1, 1);
      gl.uniform1f(gl.getUniformLocation(this.blurProg, "u_flipY"), 0.0);

      // Horizontal 1/4-scale blur pass: gt -> blurA
      gl.bindFramebuffer(gl.FRAMEBUFFER, ba.fbo);
      gl.viewport(0, 0, ba.w, ba.h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, gt.tex);
      gl.uniform2f(gl.getUniformLocation(this.blurProg, "u_texelStep"), 1.8 / ba.w, 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // Vertical blur pass: blurA -> blurB
      gl.bindFramebuffer(gl.FRAMEBUFFER, bb.fbo);
      gl.viewport(0, 0, bb.w, bb.h);
      gl.bindTexture(gl.TEXTURE_2D, ba.tex);
      gl.uniform2f(gl.getUniformLocation(this.blurProg, "u_texelStep"), 0.0, 1.8 / bb.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // Final composite pass to canvas
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.compProg);
    gl.uniform4f(gl.getUniformLocation(this.compProg, "u_uvRect"), 0, 0, 1, 1);
    gl.uniform1f(gl.getUniformLocation(this.compProg, "u_flipY"), 0.0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gt.tex);
    gl.uniform1i(gl.getUniformLocation(this.compProg, "u_baseTex"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, (this.blurB ?? gt).tex);
    gl.uniform1i(gl.getUniformLocation(this.compProg, "u_blurTex"), 1);
    gl.uniform1f(gl.getUniformLocation(this.compProg, "u_hazeOpacity"), hazeOpacity);
    gl.uniform1f(gl.getUniformLocation(this.compProg, "u_vigStrength"), vigStrength);
    gl.uniform1f(gl.getUniformLocation(this.compProg, "u_aspect"), this.width / Math.max(1, this.height));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    this.freeTarget(this.gradeTarget);
    this.freeTarget(this.blurA);
    this.freeTarget(this.blurB);
    gl.deleteTexture(this.srcTex);
    gl.deleteTexture(this.lutTex);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.gradeProg);
    gl.deleteProgram(this.blurProg);
    gl.deleteProgram(this.compProg);
  }
}
