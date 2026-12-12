import type { BlurPulseFrameState, ColorFilterId, PhotoTransform } from "../engine/types";
import { GLSL_COLOR_GRADE_HELPERS, linkProgram, presetToModeInt } from "./colorShader";
import type { ParsedCubeLut } from "./cubeParser";

export interface SplitBlurRenderOptions {
  topTransform: PhotoTransform;
  bottomTransform: PhotoTransform;
  frameState: BlurPulseFrameState;
  preset: ColorFilterId;
  intensity: number; // 0..1
  bypassColor?: boolean;
}

const SPLIT_VERT_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const SPLIT_COMPOSITE_FRAG = `#version 300 es
precision highp float;

in vec2 v_uv;
uniform sampler2D u_texTop;
uniform sampler2D u_texBottom;
uniform vec2 u_resolution;
uniform vec2 u_topSize;
uniform vec2 u_botSize;
uniform vec3 u_topXform; // panX, panY, zoom
uniform vec3 u_botXform; // panX, panY, zoom
uniform float u_breathZoom;
uniform vec2 u_swayOffset;
out vec4 fragColor;

vec2 computeSlotUv(vec2 slotLocalUv, vec2 imgSize, vec2 slotRes, vec3 xform) {
  float slotAspect = max(0.01, slotRes.x / max(1.0, slotRes.y));
  float imgAspect = max(0.01, imgSize.x / max(1.0, imgSize.y));
  vec2 coverScale = imgAspect > slotAspect
    ? vec2(slotAspect / imgAspect, 1.0)
    : vec2(1.0, imgAspect / slotAspect);

  // Overscan (1.09x) + continuous breathing zoom + beat sway guarantees zero black borders
  float z = max(1.0, xform.z) * 1.09 * max(1.0, u_breathZoom);
  vec2 uv = 0.5 + (slotLocalUv - 0.5) * (coverScale / z) - vec2(xform.x, xform.y) - u_swayOffset;
  return clamp(uv, 0.002, 0.998);
}

void main() {
  vec2 slotRes = vec2(u_resolution.x, u_resolution.y * 0.5);
  vec2 topLocal = vec2(v_uv.x, 1.0 - (v_uv.y - 0.5) * 2.0);
  vec2 botLocal = vec2(v_uv.x, 1.0 - v_uv.y * 2.0);

  vec3 topCol = texture(u_texTop, computeSlotUv(topLocal, u_topSize, slotRes, u_topXform)).rgb;
  vec3 botCol = texture(u_texBottom, computeSlotUv(botLocal, u_botSize, slotRes, u_botXform)).rgb;

  // Soft wide feathered center seam (~20px at 1280px height)
  float seamHalf = 10.0 / max(1.0, u_resolution.y);
  float wTop = smoothstep(0.5 - seamHalf, 0.5 + seamHalf, v_uv.y);
  vec3 merged = mix(botCol, topCol, wTop);

  fragColor = vec4(merged, 1.0);
}`;

// Separable 13-tap Gaussian Blur for genuinely silky CapCut-style bokeh without grid artifacts
const SPLIT_BLUR_FRAG = `#version 300 es
precision highp float;

in vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_stepUv;
out vec4 fragColor;

void main() {
  vec3 acc = texture(u_tex, v_uv).rgb * 0.19648255;
  acc += texture(u_tex, clamp(v_uv + u_stepUv * 1.41176, 0.0, 1.0)).rgb * 0.29690696;
  acc += texture(u_tex, clamp(v_uv - u_stepUv * 1.41176, 0.0, 1.0)).rgb * 0.29690696;
  acc += texture(u_tex, clamp(v_uv + u_stepUv * 3.29412, 0.0, 1.0)).rgb * 0.09447039;
  acc += texture(u_tex, clamp(v_uv - u_stepUv * 3.29412, 0.0, 1.0)).rgb * 0.09447039;
  acc += texture(u_tex, clamp(v_uv + u_stepUv * 5.17647, 0.0, 1.0)).rgb * 0.01038136;
  acc += texture(u_tex, clamp(v_uv - u_stepUv * 5.17647, 0.0, 1.0)).rgb * 0.01038136;
  fragColor = vec4(acc, 1.0);
}`;

const SPLIT_FX_FRAG = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
uniform sampler2D u_sceneTex;
uniform sampler2D u_blurTex;
uniform sampler3D u_lut;
uniform vec2 u_resolution;
uniform int u_mode;
uniform float u_intensity;
uniform float u_lutSize;
uniform float u_time;
uniform float u_fadeDark;
uniform float u_blurMix;
uniform float u_beatGlow;
uniform float u_preDropDip;
uniform float u_dropAmount;
uniform float u_dropFlash;
uniform float u_lightLeakBoost;
out vec4 fragColor;

${GLSL_COLOR_GRADE_HELPERS}

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

// Pin-point 1-2px crisp analog dust specks applied AFTER blur (matching 0890e4c8)
float filmDustPinpoints(vec2 uv, float t) {
  float aspect = u_resolution.x / max(1.0, u_resolution.y);
  vec2 pxSpace = uv * u_resolution;
  vec2 cellA = floor((pxSpace + vec2(t * 22.0, -t * 36.0)) / 72.0);
  vec2 localA = fract((pxSpace + vec2(t * 22.0, -t * 36.0)) / 72.0);
  float hA = hash21(cellA);
  float dA = length((localA - vec2(fract(hA * 19.7), fract(hA * 47.3))) * 72.0);
  float speckA = step(0.92, hA) * smoothstep(1.8, 0.4, dA);

  vec2 cellB = floor((pxSpace + vec2(-t * 15.0, t * 28.0)) / 108.0);
  vec2 localB = fract((pxSpace + vec2(-t * 15.0, t * 28.0)) / 108.0);
  float hB = hash21(cellB + 11.4);
  float dB = length((localB - vec2(fract(hB * 23.1), fract(hB * 59.9))) * 108.0);
  float speckB = step(0.94, hB) * smoothstep(1.4, 0.3, dB);
  float edgeMask = aspect > 0.0 ? 1.0 : 1.0;

  return clamp((speckA * 0.28 + speckB * 0.22) * edgeMask, 0.0, 0.32);
}

// Radial zoom + diagonal motion sweep on Drop (matching 0890e4c8 drop_013.png)
vec3 sampleDropRadialStreak(vec2 uv, float dropAmt) {
  vec2 toEdge = uv - vec2(0.5);
  float radialDist = length(toEdge);
  vec2 radialDir = radialDist > 1e-4 ? toEdge / radialDist : vec2(0.7, 0.6);
  vec2 diagBias = normalize(mix(vec2(0.55, 0.83), radialDir, 0.68));
  float strength = dropAmt * (0.012 + 0.055 * radialDist);
  vec2 rgbShift = diagBias * (dropAmt * (3.5 + 4.5 * radialDist)) / max(vec2(1.0), u_resolution);

  vec3 acc = vec3(0.0);
  for (int i = -5; i <= 5; i++) {
    float k = float(i) / 5.0;
    vec2 su = clamp(uv - diagBias * strength * k, 0.002, 0.998);
    float r = texture(u_sceneTex, clamp(su + rgbShift, 0.002, 0.998)).r;
    float g = texture(u_sceneTex, su).g;
    float b = texture(u_sceneTex, clamp(su - rgbShift, 0.002, 0.998)).b;
    acc += vec3(r, g, b);
  }
  return mix(acc / 11.0, texture(u_blurTex, uv).rgb, 0.22 * dropAmt);
}

void main() {
  vec3 sharp = texture(u_sceneTex, v_uv).rgb;
  vec3 blurry = texture(u_blurTex, v_uv).rgb;
  vec3 col = mix(sharp, blurry, clamp(u_blurMix, 0.0, 1.0));

  if (u_dropAmount > 0.01) {
    vec3 dropCol = sampleDropRadialStreak(v_uv, clamp(u_dropAmount, 0.0, 1.0));
    col = mix(col, dropCol, clamp(u_dropAmount * 1.15, 0.0, 1.0));
  }

  // Smooth film color grading (zero oversharpen, creamy highlight roll-off)
  col = applyColorPreset(col, u_mode, u_intensity, u_lut, u_lutSize);

  // Beat exposure glow wave (luma pops smoothly on kick and breathes down)
  col *= (1.0 + clamp(u_beatGlow, 0.0, 0.22));

  // Pre-drop rapid dip & warm drop bloom flash
  col *= (1.0 - 0.68 * clamp(u_preDropDip, 0.0, 1.0));
  col = mix(col, vec3(1.0, 0.93, 0.85), 0.24 * clamp(u_dropFlash, 0.0, 1.0));

  // Intro / outro film fade-to-dark
  col *= (1.0 - 0.92 * clamp(u_fadeDark, 0.0, 1.0));

  // Subtle top-left Warm Light Leak calibrated to ov_004.png (gentle amber glow)
  float aspect = u_resolution.x / max(1.0, u_resolution.y);
  vec2 leakVec = (v_uv - vec2(0.05, 0.94)) * vec2(aspect, 1.0);
  float leakCore = exp(-dot(leakVec, leakVec) * 3.8);
  vec2 trailVec = (v_uv - vec2(0.26, 0.80)) * vec2(aspect, 1.0);
  float leakTrail = exp(-dot(trailVec, trailVec) * 2.1);
  float leakGain = 0.05 + 0.24 * clamp(u_lightLeakBoost, 0.0, 1.0);
  vec3 leakCol = (vec3(0.98, 0.48, 0.14) * leakCore + vec3(0.88, 0.30, 0.10) * leakTrail * 0.5) * leakGain;
  col = 1.0 - (1.0 - col) * (1.0 - clamp(leakCol, 0.0, 0.35));

  // Soft 4-corner & subtle vertical edge vignette
  vec2 centered = (v_uv - 0.5) * vec2(aspect, 1.0);
  float vigD = length(centered) / max(0.01, length(vec2(0.5 * aspect, 0.5)));
  float vig = 1.0 - 0.24 * pow(clamp(vigD, 0.0, 1.0), 1.9);
  col *= vig;

  // Crisp 1-2px floating dust pin-points composited AFTER blur (zero blur smudge)
  float dust = filmDustPinpoints(v_uv, u_time);
  col = mix(col, vec3(0.95, 0.93, 0.90), dust);

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

interface FboTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  w: number;
  h: number;
}

export class SplitBlurProcessor {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly gl: WebGL2RenderingContext;

  private splitProg: WebGLProgram;
  private blurProg: WebGLProgram;
  private fxProg: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private texTop: WebGLTexture;
  private texBottom: WebGLTexture;
  private lutTex: WebGLTexture;
  private sceneTarget: FboTarget | null = null;
  private blurA: FboTarget | null = null;
  private blurB: FboTarget | null = null;

  private lutSize = 2;
  private hasCustomLut = false;
  private topW = 1;
  private topH = 1;
  private botW = 1;
  private botH = 1;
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
      throw new Error("Trình duyệt không hỗ trợ WebGL2 cho chế độ 2 Ảnh Giật Mờ.");
    }
    this.gl = gl;

    this.splitProg = linkProgram(gl, SPLIT_VERT_SRC, SPLIT_COMPOSITE_FRAG);
    this.blurProg = linkProgram(gl, SPLIT_VERT_SRC, SPLIT_BLUR_FRAG);
    this.fxProg = linkProgram(gl, SPLIT_VERT_SRC, SPLIT_FX_FRAG);

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("Không khởi tạo được VAO/VBO cho SplitBlur.");
    this.vao = vao;
    this.vbo = vbo;

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    this.texTop = this.create2DTexture(gl);
    this.texBottom = this.create2DTexture(gl);
    this.lutTex = gl.createTexture()!;
    this.initIdentityLut();
  }

  private create2DTexture(gl: WebGL2RenderingContext): WebGLTexture {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([16, 18, 24, 255]));
    return tex;
  }

  private createTarget(w: number, h: number): FboTarget {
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

  private freeTarget(t: FboTarget | null): void {
    if (!t) return;
    this.gl.deleteFramebuffer(t.fbo);
    this.gl.deleteTexture(t.tex);
  }

  private initIdentityLut(): void {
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
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, lut.size, lut.size, lut.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut.data);
    this.lutSize = lut.size;
    this.hasCustomLut = true;
  }

  setTopImage(img: TexImageSource, w: number, h: number): void {
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.bindTexture(gl.TEXTURE_2D, this.texTop);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    this.topW = Math.max(1, w);
    this.topH = Math.max(1, h);
  }

  setBottomImage(img: TexImageSource, w: number, h: number): void {
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.bindTexture(gl.TEXTURE_2D, this.texBottom);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    this.botW = Math.max(1, w);
    this.botH = Math.max(1, h);
  }

  resize(width: number, height: number): void {
    const w = Math.max(2, width & ~1);
    const h = Math.max(2, height & ~1);
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.canvas.width = w;
    this.canvas.height = h;

    this.freeTarget(this.sceneTarget);
    this.freeTarget(this.blurA);
    this.freeTarget(this.blurB);

    const bw = Math.max(32, (Math.floor(w / 2) >> 1) << 1);
    const bh = Math.max(32, (Math.floor(h / 2) >> 1) << 1);
    this.sceneTarget = this.createTarget(w, h);
    this.blurA = this.createTarget(bw, bh);
    this.blurB = this.createTarget(bw, bh);
  }

  renderFrame(opts: SplitBlurRenderOptions): void {
    if (this.width <= 0 || this.height <= 0) {
      this.resize(720, 1280);
    }
    const gl = this.gl;
    const rawMode = presetToModeInt(opts.preset, this.hasCustomLut);
    const mode = opts.bypassColor ? 0 : rawMode;
    const intensity = opts.bypassColor ? 0 : Math.max(0, Math.min(1, opts.intensity));
    const st = opts.frameState;
    const scene = this.sceneTarget!;
    const ba = this.blurA!;
    const bb = this.blurB!;

    gl.bindVertexArray(this.vao);

    // Pass 1: 50/50 split + feathered 20px seam + living breathing zoom & micro-sway -> sceneTarget
    gl.bindFramebuffer(gl.FRAMEBUFFER, scene.fbo);
    gl.viewport(0, 0, scene.w, scene.h);
    gl.useProgram(this.splitProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texTop);
    gl.uniform1i(gl.getUniformLocation(this.splitProg, "u_texTop"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.texBottom);
    gl.uniform1i(gl.getUniformLocation(this.splitProg, "u_texBottom"), 1);
    gl.uniform2f(gl.getUniformLocation(this.splitProg, "u_resolution"), this.width, this.height);
    gl.uniform2f(gl.getUniformLocation(this.splitProg, "u_topSize"), this.topW, this.topH);
    gl.uniform2f(gl.getUniformLocation(this.splitProg, "u_botSize"), this.botW, this.botH);
    gl.uniform3f(
      gl.getUniformLocation(this.splitProg, "u_topXform"),
      opts.topTransform.panX,
      opts.topTransform.panY,
      opts.topTransform.zoom
    );
    gl.uniform3f(
      gl.getUniformLocation(this.splitProg, "u_botXform"),
      opts.bottomTransform.panX,
      opts.bottomTransform.panY,
      opts.bottomTransform.zoom
    );
    gl.uniform1f(gl.getUniformLocation(this.splitProg, "u_breathZoom"), st.breathZoom);
    gl.uniform2f(gl.getUniformLocation(this.splitProg, "u_swayOffset"), st.swayX, st.swayY);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 2: Silky separable 13-tap Gaussian blur only when needed (beat pulse / intro-outro / drop)
    const blurAmt = Math.min(1.45, st.fadeBlur * 1.15 + st.pulseAmount * 0.90 + st.dropAmount * 0.50);
    const blurMix = blurAmt > 0.01 ? Math.min(1.0, blurAmt) : 0.0;
    if (blurMix > 0.01) {
      const stepScale = 0.8 + blurAmt * 2.2;
      gl.useProgram(this.blurProg);
      gl.uniform1i(gl.getUniformLocation(this.blurProg, "u_tex"), 0);

      gl.bindFramebuffer(gl.FRAMEBUFFER, ba.fbo);
      gl.viewport(0, 0, ba.w, ba.h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, scene.tex);
      gl.uniform2f(gl.getUniformLocation(this.blurProg, "u_stepUv"), stepScale / ba.w, 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bb.fbo);
      gl.viewport(0, 0, bb.w, bb.h);
      gl.bindTexture(gl.TEXTURE_2D, ba.tex);
      gl.uniform2f(gl.getUniformLocation(this.blurProg, "u_stepUv"), 0.0, stepScale / bb.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // Pass 3: Composite silky blur, Drop radial streak+RGB, filmic grade, beat glow, light leak, vignette & crisp pin-point dust
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.fxProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    gl.uniform1i(gl.getUniformLocation(this.fxProg, "u_sceneTex"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, bb.tex);
    gl.uniform1i(gl.getUniformLocation(this.fxProg, "u_blurTex"), 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.uniform1i(gl.getUniformLocation(this.fxProg, "u_lut"), 2);

    gl.uniform2f(gl.getUniformLocation(this.fxProg, "u_resolution"), this.width, this.height);
    gl.uniform1i(gl.getUniformLocation(this.fxProg, "u_mode"), mode);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_intensity"), intensity);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_lutSize"), this.lutSize);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_time"), st.timeSec);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_fadeDark"), st.fadeDark);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_blurMix"), blurMix);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_beatGlow"), st.beatGlow);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_preDropDip"), st.preDropDip);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_dropAmount"), st.dropAmount);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_dropFlash"), st.dropFlash);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_lightLeakBoost"), st.lightLeakBoost);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    this.freeTarget(this.sceneTarget);
    this.freeTarget(this.blurA);
    this.freeTarget(this.blurB);
    gl.deleteTexture(this.texTop);
    gl.deleteTexture(this.texBottom);
    gl.deleteTexture(this.lutTex);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.splitProg);
    gl.deleteProgram(this.blurProg);
    gl.deleteProgram(this.fxProg);
  }
}
