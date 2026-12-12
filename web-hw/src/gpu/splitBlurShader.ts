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
out vec4 fragColor;

vec2 computeSlotUv(vec2 slotLocalUv, vec2 imgSize, vec2 slotRes, vec3 xform) {
  float slotAspect = max(0.01, slotRes.x / max(1.0, slotRes.y));
  float imgAspect = max(0.01, imgSize.x / max(1.0, imgSize.y));
  vec2 coverScale = imgAspect > slotAspect
    ? vec2(slotAspect / imgAspect, 1.0)
    : vec2(1.0, imgAspect / slotAspect);

  // Overscan margin (1.06x) ensures no black borders under downstream blur/zoom/RGB split
  float z = max(1.0, xform.z) * 1.06;
  vec2 uv = 0.5 + (slotLocalUv - 0.5) * (coverScale / z) - vec2(xform.x, xform.y);
  return clamp(uv, 0.002, 0.998);
}

void main() {
  vec2 slotRes = vec2(u_resolution.x, u_resolution.y * 0.5);

  // Screen Y=1.0 is top of canvas; image texcoord Y=0.0 is top of image
  vec2 topLocal = vec2(v_uv.x, 1.0 - (v_uv.y - 0.5) * 2.0);
  vec2 botLocal = vec2(v_uv.x, 1.0 - v_uv.y * 2.0);

  vec3 topCol = texture(u_texTop, computeSlotUv(topLocal, u_topSize, slotRes, u_topXform)).rgb;
  vec3 botCol = texture(u_texBottom, computeSlotUv(botLocal, u_botSize, slotRes, u_botXform)).rgb;

  // Soft ~6px feathered horizontal seam at vertical center (v_uv.y == 0.5)
  float seamHalf = 3.0 / max(1.0, u_resolution.y);
  float wTop = smoothstep(0.5 - seamHalf, 0.5 + seamHalf, v_uv.y);
  vec3 merged = mix(botCol, topCol, wTop);

  fragColor = vec4(merged, 1.0);
}`;

const SPLIT_FX_FRAG = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
uniform sampler2D u_sceneTex;
uniform sampler3D u_lut;
uniform vec2 u_resolution;
uniform int u_mode;
uniform float u_intensity;
uniform float u_lutSize;
uniform float u_time;
uniform float u_fadeDark;
uniform float u_fadeBlur;
uniform float u_pulseAmount;
uniform float u_preDropDip;
uniform float u_dropAmount;
uniform float u_lightLeakBoost;
out vec4 fragColor;

${GLSL_COLOR_GRADE_HELPERS}

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float filmDustLayer(vec2 uv, float t) {
  vec2 aspectUv = uv * vec2(u_resolution.x / max(1.0, u_resolution.y), 1.0);
  vec2 driftA = aspectUv * 26.0 + vec2(t * 0.42, -t * 0.75);
  vec2 idA = floor(driftA);
  vec2 fA = fract(driftA) - 0.5;
  float hA = hash21(idA);
  float speckA = step(0.986, hA) * smoothstep(0.14, 0.03, length(fA));

  vec2 driftB = aspectUv * 42.0 + vec2(-t * 0.35, t * 0.55);
  vec2 idB = floor(driftB);
  vec2 fB = fract(driftB) - 0.5;
  float hB = hash21(idB + 17.3);
  float speckB = step(0.990, hB) * smoothstep(0.11, 0.02, length(fB));

  return clamp(speckA * 0.42 + speckB * 0.35, 0.0, 0.45);
}

vec3 sampleIsoBlur(vec2 uv, float radiusPx) {
  if (radiusPx <= 0.2) return texture(u_sceneTex, uv).rgb;
  vec2 stepUv = radiusPx / max(vec2(1.0), u_resolution);
  vec3 acc = texture(u_sceneTex, uv).rgb * 0.24;
  acc += texture(u_sceneTex, clamp(uv + vec2(stepUv.x, 0.0), 0.0, 1.0)).rgb * 0.11;
  acc += texture(u_sceneTex, clamp(uv - vec2(stepUv.x, 0.0), 0.0, 1.0)).rgb * 0.11;
  acc += texture(u_sceneTex, clamp(uv + vec2(0.0, stepUv.y), 0.0, 1.0)).rgb * 0.11;
  acc += texture(u_sceneTex, clamp(uv - vec2(0.0, stepUv.y), 0.0, 1.0)).rgb * 0.11;
  acc += texture(u_sceneTex, clamp(uv + stepUv * 0.85, 0.0, 1.0)).rgb * 0.08;
  acc += texture(u_sceneTex, clamp(uv - stepUv * 0.85, 0.0, 1.0)).rgb * 0.08;
  acc += texture(u_sceneTex, clamp(uv + vec2(stepUv.x, -stepUv.y) * 0.85, 0.0, 1.0)).rgb * 0.08;
  acc += texture(u_sceneTex, clamp(uv + vec2(-stepUv.x, stepUv.y) * 0.85, 0.0, 1.0)).rgb * 0.08;
  return acc;
}

vec3 sampleDropDirectionalRgbSplit(vec2 uv, float dropAmt, float isoPx) {
  vec2 dir = normalize(vec2(0.75, 0.65));
  vec2 blurStep = (dir * (dropAmt * 18.0)) / max(vec2(1.0), u_resolution);
  vec2 rgbSplit = (dir * (dropAmt * 9.0)) / max(vec2(1.0), u_resolution);

  // 7-tap directional smear per RGB channel with subtle chromatic aberration
  vec3 sum = vec3(0.0);
  for (int i = -3; i <= 3; i++) {
    float k = float(i) / 3.0;
    vec2 baseUv = uv + blurStep * k;
    float r = texture(u_sceneTex, clamp(baseUv + rgbSplit, 0.0, 1.0)).r;
    float g = texture(u_sceneTex, clamp(baseUv, 0.0, 1.0)).g;
    float b = texture(u_sceneTex, clamp(baseUv - rgbSplit, 0.0, 1.0)).b;
    sum += vec3(r, g, b);
  }
  vec3 dirCol = sum / 7.0;
  if (isoPx > 0.3) {
    return mix(dirCol, sampleIsoBlur(uv, isoPx), 0.25);
  }
  return dirCol;
}

void main() {
  // Layer 4 + 5 elastic zoom on Beat Blur-Pulse (1.00 -> 1.045) & gentle drop punch
  float elasticZoom = 1.0 + 0.045 * clamp(u_pulseAmount, 0.0, 1.0) + 0.025 * clamp(u_dropAmount, 0.0, 1.0);
  vec2 uv = clamp((v_uv - 0.5) / elasticZoom + 0.5, 0.0, 1.0);

  // Compute blur radius in pixels (reference 1080px height scaled)
  float pxScale = max(0.5, u_resolution.y / 1280.0);
  float isoPx = (u_fadeBlur * 11.0 + u_pulseAmount * 4.5) * pxScale;

  vec3 col = u_dropAmount > 0.01
    ? sampleDropDirectionalRgbSplit(uv, clamp(u_dropAmount, 0.0, 1.0), isoPx)
    : sampleIsoBlur(uv, isoPx);

  // Color preset pass
  col = applyColorPreset(col, u_mode, u_intensity, u_lut, u_lutSize);

  // Layer 3a: Warm Light Leak at top-left (in GL screen space, top-left is (~0.08, 0.92))
  float aspect = u_resolution.x / max(1.0, u_resolution.y);
  vec2 leakDist = (v_uv - vec2(0.06, 0.94)) * vec2(aspect, 1.0);
  float leakCore = exp(-dot(leakDist, leakDist) * 4.8);
  vec2 leakTrail = (v_uv - vec2(0.24, 0.80)) * vec2(aspect, 1.0);
  float leakHalo = exp(-dot(leakTrail, leakTrail) * 2.6);
  vec3 leakRgb = (vec3(1.0, 0.54, 0.16) * leakCore + vec3(0.95, 0.34, 0.12) * leakHalo * 0.55)
    * (0.14 + 0.24 * clamp(u_lightLeakBoost, 0.0, 1.0));
  col = 1.0 - (1.0 - col) * (1.0 - clamp(leakRgb, 0.0, 0.65));

  // Layer 3b: Subtle Film Dust specs
  float dust = filmDustLayer(v_uv, u_time);
  col = mix(col, vec3(0.96, 0.94, 0.90), dust);

  // Layer 5 pre-drop rapid dark dip & drop flash
  col *= (1.0 - 0.62 * clamp(u_preDropDip, 0.0, 1.0));
  col = mix(col, vec3(1.0, 0.95, 0.92), 0.22 * clamp(u_dropAmount, 0.0, 1.0));

  // Layer 2: Film intro/outro fade-to-dark
  col *= (1.0 - 0.92 * clamp(u_fadeDark, 0.0, 1.0));

  // Layer 3c: Gentle 4-corner Vignette
  vec2 centered = (v_uv - 0.5) * vec2(aspect, 1.0);
  float vigD = length(centered) / max(0.01, length(vec2(0.5 * aspect, 0.5)));
  float vig = 1.0 - 0.26 * pow(clamp(vigD, 0.0, 1.0), 1.9);
  col *= vig;

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

export class SplitBlurProcessor {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly gl: WebGL2RenderingContext;

  private splitProg: WebGLProgram;
  private fxProg: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private texTop: WebGLTexture;
  private texBottom: WebGLTexture;
  private lutTex: WebGLTexture;
  private sceneFbo: WebGLFramebuffer;
  private sceneTex: WebGLTexture;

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
    this.sceneTex = this.create2DTexture(gl);
    this.sceneFbo = gl.createFramebuffer()!;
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
    // 1x1 dark placeholder until images upload
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([16, 18, 24, 255]));
    return tex;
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

    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.sceneTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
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

    gl.bindVertexArray(this.vao);

    // Pass 1: 50/50 split with overscan + pan/zoom + ~6px feathered center seam -> sceneFbo
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
    gl.viewport(0, 0, this.width, this.height);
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
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 2: Intro/Outro Blur Fade + Beat Blur-Pulse + Drop Directional/RGB + Light Leak + Dust + Color Grade
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.fxProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
    gl.uniform1i(gl.getUniformLocation(this.fxProg, "u_sceneTex"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.uniform1i(gl.getUniformLocation(this.fxProg, "u_lut"), 1);
    gl.uniform2f(gl.getUniformLocation(this.fxProg, "u_resolution"), this.width, this.height);
    gl.uniform1i(gl.getUniformLocation(this.fxProg, "u_mode"), mode);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_intensity"), intensity);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_lutSize"), this.lutSize);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_time"), st.timeSec);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_fadeDark"), st.fadeDark);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_fadeBlur"), st.fadeBlur);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_pulseAmount"), st.pulseAmount);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_preDropDip"), st.preDropDip);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_dropAmount"), st.dropAmount);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_lightLeakBoost"), st.lightLeakBoost);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteFramebuffer(this.sceneFbo);
    gl.deleteTexture(this.sceneTex);
    gl.deleteTexture(this.texTop);
    gl.deleteTexture(this.texBottom);
    gl.deleteTexture(this.lutTex);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.splitProg);
    gl.deleteProgram(this.fxProg);
  }
}
