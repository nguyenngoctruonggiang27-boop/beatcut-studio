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

// Sequential Full-Screen 9:16 Composite:
// Photo 1 (u_activePhoto == 0) fills 100% when t < dropTime; Photo 2 (u_activePhoto == 1) fills 100% when t >= dropTime.
// Guaranteed >= 1.075x overscan + screen-space shift clamp -> ZERO black borders or edge smear.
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
uniform int u_activePhoto;
uniform float u_breathZoom;
uniform vec2 u_swayOffset;
out vec4 fragColor;

vec2 computeFullUv(vec2 imgLocal, vec2 imgSize, vec2 frameRes, vec3 xform) {
  float frameAspect = max(0.01, frameRes.x / max(1.0, frameRes.y));
  float imgAspect = max(0.01, imgSize.x / max(1.0, imgSize.y));
  vec2 coverScale = imgAspect > frameAspect
    ? vec2(frameAspect / imgAspect, 1.0)
    : vec2(1.0, imgAspect / frameAspect);

  // Strict >= 1.075x base overscan + dynamic zoom
  float z = max(1.0, xform.z) * 1.075 * max(1.0, u_breathZoom);
  vec2 maxTotalShift = max(vec2(0.0), 0.498 * (z / coverScale) - 0.5);
  vec2 maxUserShift = max(vec2(0.0), maxTotalShift - vec2(0.020));
  vec2 userShift = clamp(vec2(xform.x, xform.y), -maxUserShift, maxUserShift);
  vec2 totalShift = clamp(userShift + u_swayOffset, -maxTotalShift, maxTotalShift);

  vec2 uv = 0.5 + (imgLocal - 0.5 - totalShift) * (coverScale / z);
  return clamp(uv, 0.002, 0.998);
}

void main() {
  // UNPACK_FLIP_Y_WEBGL=0 => row 0 (top) is uv.y=0; v_uv.y is bottom-to-top -> flip Y
  vec2 imgLocal = vec2(v_uv.x, 1.0 - v_uv.y);

  vec3 col;
  if (u_activePhoto == 0) {
    col = texture(u_texTop, computeFullUv(imgLocal, u_topSize, u_resolution, u_topXform)).rgb;
  } else {
    col = texture(u_texBottom, computeFullUv(imgLocal, u_botSize, u_resolution, u_botXform)).rgb;
  }
  fragColor = vec4(col, 1.0);
}`;

// Separable 13-tap Gaussian Blur (supports pure vertical motion blur when horizontal u_stepUv == 0)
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
uniform float u_verticalBlur;
uniform float u_beatGlow;
uniform float u_dropFlash;
uniform float u_lightLeakBoost;
out vec4 fragColor;

${GLSL_COLOR_GRADE_HELPERS}

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

// Sparse delicate 1px analog dust specks composited AFTER blur
float filmDustPinpoints(vec2 uv, float t) {
  vec2 pxSpace = uv * u_resolution;
  vec2 cellA = floor((pxSpace + vec2(t * 18.0, -t * 30.0)) / 92.0);
  vec2 localA = fract((pxSpace + vec2(t * 18.0, -t * 30.0)) / 92.0);
  float hA = hash21(cellA);
  float dA = length((localA - vec2(fract(hA * 19.7), fract(hA * 47.3))) * 92.0);
  float speckA = step(0.962, hA) * smoothstep(1.5, 0.35, dA);
  return clamp(speckA * 0.18, 0.0, 0.18);
}

void main() {
  vec3 sharp = texture(u_sceneTex, v_uv).rgb;
  vec3 blurry = texture(u_blurTex, v_uv).rgb;
  vec3 col = mix(sharp, blurry, clamp(u_blurMix, 0.0, 0.88));

  // Delicate vertical directional motion sweep on Photo 2 beat kicks
  if (u_verticalBlur > 0.005) {
    float ry = clamp(u_verticalBlur, 0.0, 1.5) * 0.0026;
    vec3 vAcc = col * 0.28;
    vAcc += (texture(u_sceneTex, clamp(v_uv + vec2(0.0, ry * 0.5), 0.002, 0.998)).rgb
          + texture(u_sceneTex, clamp(v_uv - vec2(0.0, ry * 0.5), 0.002, 0.998)).rgb) * 0.22;
    vAcc += (texture(u_sceneTex, clamp(v_uv + vec2(0.0, ry), 0.002, 0.998)).rgb
          + texture(u_sceneTex, clamp(v_uv - vec2(0.0, ry), 0.002, 0.998)).rgb) * 0.14;
    col = mix(col, vAcc, clamp(u_verticalBlur * 0.45, 0.0, 0.55));
  }

  // Smooth film color grading (zero oversharpen, creamy highlight roll-off)
  col = applyColorPreset(col, u_mode, u_intensity, u_lut, u_lutSize);

  // Whisper-light exposure pop on beat & gentle cut transition flash (no blowout)
  col *= (1.0 + clamp(u_beatGlow, 0.0, 0.06));
  col = mix(col, vec3(1.0, 0.96, 0.92), 0.05 * clamp(u_dropFlash, 0.0, 1.0));

  // Smooth 0.33s opening & 0.40s closing black fade
  col *= (1.0 - clamp(u_fadeDark, 0.0, 1.0));

  // Soft understated top-left Warm Light Leak
  float aspect = u_resolution.x / max(1.0, u_resolution.y);
  vec2 leakVec = (v_uv - vec2(0.05, 0.94)) * vec2(aspect, 1.0);
  float leakCore = exp(-dot(leakVec, leakVec) * 4.2);
  float leakGain = 0.015 + 0.075 * clamp(u_lightLeakBoost, 0.0, 1.0);
  vec3 leakCol = vec3(0.98, 0.50, 0.16) * leakCore * leakGain;
  col = 1.0 - (1.0 - col) * (1.0 - clamp(leakCol, 0.0, 0.14));

  // Gentle 4-corner vignette
  vec2 centered = (v_uv - 0.5) * vec2(aspect, 1.0);
  float vigD = length(centered) / max(0.01, length(vec2(0.5 * aspect, 0.5)));
  float vig = 1.0 - 0.18 * pow(clamp(vigD, 0.0, 1.0), 2.0);
  col *= vig;

  // Sparse crisp 1px analog dust AFTER blur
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
      throw new Error("Trình duyệt không hỗ trợ WebGL2 cho chế độ 2 Ảnh Theo Nhịp.");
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

    // Pass 1: Sequential full-screen active photo + safe overscan + Plus motion / beat kick -> sceneTarget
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
    gl.uniform1i(gl.getUniformLocation(this.splitProg, "u_activePhoto"), st.activePhoto);
    gl.uniform1f(gl.getUniformLocation(this.splitProg, "u_breathZoom"), st.breathZoom);
    gl.uniform2f(gl.getUniformLocation(this.splitProg, "u_swayOffset"), st.swayX, st.swayY);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 2: Soft blur ONLY on intro/outro/cut-transition or thin vertical motion blur on beats
    const isoBlur = Math.min(1.0, st.fadeBlur * 0.85 + st.transitionBlur * 0.72 + st.pulseAmount * 0.25);
    const blurMix = Math.min(0.88, Math.max(isoBlur * 0.90, st.verticalBlur * 0.45));
    if (blurMix > 0.01) {
      const stepX = isoBlur > 0.01 ? (0.5 + isoBlur * 1.4) : 0.0;
      const stepY = (0.5 + isoBlur * 1.4) + st.verticalBlur * 0.95;

      gl.useProgram(this.blurProg);
      gl.uniform1i(gl.getUniformLocation(this.blurProg, "u_tex"), 0);

      gl.bindFramebuffer(gl.FRAMEBUFFER, ba.fbo);
      gl.viewport(0, 0, ba.w, ba.h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, scene.tex);
      gl.uniform2f(gl.getUniformLocation(this.blurProg, "u_stepUv"), stepX / ba.w, 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, bb.fbo);
      gl.viewport(0, 0, bb.w, bb.h);
      gl.bindTexture(gl.TEXTURE_2D, ba.tex);
      gl.uniform2f(gl.getUniformLocation(this.blurProg, "u_stepUv"), 0.0, stepY / bb.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // Pass 3: Subtle film color grade, beat vertical motion blur, 0.33s/0.40s fades, light leak, vignette & sparse dust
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
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_verticalBlur"), st.verticalBlur);
    gl.uniform1f(gl.getUniformLocation(this.fxProg, "u_beatGlow"), st.beatGlow);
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
