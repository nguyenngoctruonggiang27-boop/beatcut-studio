import type { ColorFilterId, DualPhotoFrameState, PhotoTransform } from "../engine/types";
import { GLSL_COLOR_GRADE_HELPERS, linkProgram, presetToModeInt } from "./colorShader";
import type { ParsedCubeLut } from "./cubeParser";

export interface PhotoMotionRenderOptions {
  topTransform: PhotoTransform;
  bottomTransform: PhotoTransform;
  frameState: DualPhotoFrameState;
  preset: ColorFilterId;
  intensity: number; // 0..1
  bypassColor?: boolean;
}

const PHOTO_MOTION_VERT_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// Clean v2 Sequential 9:16 CapCut Keyframe Shader:
// - Aspect-corrected smooth rotation (+u_rotation = counterclockwise tilt on screen, zero corner clipping)
// - Safe overscan >= 1.14x with upward +u_offset.y lift cleanly separated from user pan
// - 9-tap directional motion blur + chromatic RGB split for Drop burst & fade transitions
// - Color grading & subtle vignette applied ONLY when u_applyFilter > 0.5 (Photo 1 filtered, Photo 2 clean original)
// - MANDATORY FINAL PASS: Black Flash & Fade applied LAST so LUTs never wash out flashes
const PHOTO_MOTION_FRAG_SRC = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
uniform sampler2D u_tex;
uniform sampler3D u_lut;
uniform vec2 u_resolution;
uniform vec2 u_imgSize;
uniform vec3 u_userTransform; // panX, panY (screen right/down), zoom
uniform vec2 u_offset;        // offsetX (+right), offsetY (+UPWARD)
uniform float u_scale;        // >= 1.14 overscan
uniform float u_rotation;     // radians (+CCW on screen)
uniform float u_blurAmount;   // directional motion blur UV radius
uniform float u_blurAngle;    // radians
uniform float u_rgbSplit;     // chromatic split UV offset
uniform float u_applyFilter;  // >0.5 apply Photo 1 preset, <=0.5 crisp unfiltered original
uniform float u_vignetteEnabled; // >0.5 apply global soft dark vignette across BOTH Photo 1 & Photo 2
uniform float u_blackFlash;   // 0..0.85 applied LAST
uniform float u_fade;         // 0..1 intro/outro fade applied LAST
uniform int u_mode;
uniform float u_intensity;
uniform float u_lutSize;
uniform float u_time;
out vec4 fragColor;

${GLSL_COLOR_GRADE_HELPERS}

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float filmDustPinpoints(vec2 uv, float t) {
  vec2 pxSpace = uv * u_resolution;
  vec2 cellA = floor((pxSpace + vec2(t * 18.0, -t * 28.0)) / 96.0);
  vec2 localA = fract((pxSpace + vec2(t * 18.0, -t * 28.0)) / 96.0);
  float hA = hash21(cellA);
  float dA = length((localA - vec2(fract(hA * 19.7), fract(hA * 47.3))) * 96.0);
  return clamp(step(0.968, hA) * smoothstep(1.5, 0.35, dA) * 0.14, 0.0, 0.14);
}

vec2 computeSafeCoverUv(vec2 imgLocal) {
  float frameAspect = max(0.01, u_resolution.x / max(1.0, u_resolution.y));
  float imgAspect = max(0.01, u_imgSize.x / max(1.0, u_imgSize.y));
  vec2 coverScale = imgAspect > frameAspect
    ? vec2(frameAspect / imgAspect, 1.0)
    : vec2(1.0, imgAspect / frameAspect);

  float z = max(1.0, u_userTransform.z) * max(1.06, u_scale);
  vec2 maxTotalShift = max(vec2(0.0), 0.498 * (z / coverScale) - 0.5);
  vec2 maxUserShift = max(vec2(0.0), maxTotalShift - vec2(0.036, 0.024));
  vec2 userShift = clamp(u_userTransform.xy, -maxUserShift, maxUserShift);
  vec2 screenShiftDown = vec2(u_offset.x, -u_offset.y);
  vec2 totalShift = clamp(userShift + screenShiftDown, -maxTotalShift, maxTotalShift);

  // Aspect-corrected CCW rotation on screen
  float c = cos(u_rotation);
  float s = sin(u_rotation);
  vec2 pScreen = vec2((imgLocal.x - 0.5) * frameAspect, 0.5 - imgLocal.y);
  vec2 pRot = vec2(pScreen.x * c + pScreen.y * s, -pScreen.x * s + pScreen.y * c);
  vec2 localCentered = vec2(pRot.x / frameAspect, -pRot.y);

  vec2 uv = 0.5 + (localCentered - totalShift) * (coverScale / z);
  return clamp(uv, 0.002, 0.998);
}

vec3 sampleWithSplit(vec2 uv, vec2 splitVec) {
  vec3 c = texture(u_tex, clamp(uv, 0.002, 0.998)).rgb;
  if (dot(splitVec, splitVec) > 1e-10) {
    float r = texture(u_tex, clamp(uv + splitVec, 0.002, 0.998)).r;
    float b = texture(u_tex, clamp(uv - splitVec, 0.002, 0.998)).b;
    c = vec3(r, c.g, b);
  }
  return c;
}

void main() {
  vec2 imgLocal = vec2(v_uv.x, 1.0 - v_uv.y);
  vec2 baseUv = computeSafeCoverUv(imgLocal);
  vec2 dir = vec2(cos(u_blurAngle), sin(u_blurAngle));
  vec2 splitVec = dir * clamp(u_rgbSplit, 0.0, 0.025);

  vec3 col = sampleWithSplit(baseUv, splitVec);
  float bAmt = clamp(u_blurAmount, 0.0, 0.06);
  if (bAmt > 0.00025) {
    vec2 stepV = dir * bAmt;
    vec3 acc = col * 0.24;
    acc += (sampleWithSplit(baseUv + stepV * 0.25, splitVec) + sampleWithSplit(baseUv - stepV * 0.25, splitVec)) * 0.17;
    acc += (sampleWithSplit(baseUv + stepV * 0.50, splitVec) + sampleWithSplit(baseUv - stepV * 0.50, splitVec)) * 0.11;
    acc += (sampleWithSplit(baseUv + stepV * 0.75, splitVec) + sampleWithSplit(baseUv - stepV * 0.75, splitVec)) * 0.065;
    acc += (sampleWithSplit(baseUv + stepV, splitVec) + sampleWithSplit(baseUv - stepV, splitVec)) * 0.035;
    col = acc;
  }

  // Apply Photo 1 color preset + subtle analog dust ONLY when u_applyFilter > 0.5
  if (u_applyFilter > 0.5) {
    col = applyColorPreset(col, u_mode, u_intensity, u_lut, u_lutSize);
    float dust = filmDustPinpoints(v_uv, u_time);
    col = mix(col, vec3(0.95, 0.93, 0.90), dust);
  }

  // Rule 5: Soft Dark Vignette applied across BOTH Photo 1 & Photo 2 (~34% subtle corner falloff)
  if (u_vignetteEnabled > 0.5) {
    float vigDist = length((v_uv - 0.5) * vec2(1.15, 1.05));
    float vignetteMask = smoothstep(0.45, 0.82, vigDist);
    col *= (1.0 - 0.36 * vignetteMask);
  }

  // MANDATORY FINAL PASS: Full-interval Black Overlay Fade & Fade applied LAST
  col *= (1.0 - clamp(u_blackFlash, 0.0, 0.85));
  col *= clamp(u_fade, 0.0, 1.0);

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

export class PhotoMotionRenderer {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly gl: WebGL2RenderingContext;

  private prog: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private texTop: WebGLTexture;
  private texBottom: WebGLTexture;
  private lutTex: WebGLTexture;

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

    this.prog = linkProgram(gl, PHOTO_MOTION_VERT_SRC, PHOTO_MOTION_FRAG_SRC);

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("Không khởi tạo được VAO/VBO cho PhotoMotionRenderer.");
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
  }

  renderFrame(opts: PhotoMotionRenderOptions): void {
    if (this.width <= 0 || this.height <= 0) {
      this.resize(720, 1280);
    }
    const gl = this.gl;
    const st = opts.frameState;
    const rawMode = presetToModeInt(opts.preset, this.hasCustomLut);
    const mode = opts.bypassColor ? 0 : rawMode;
    const intensity = opts.bypassColor ? 0 : Math.max(0, Math.min(1, opts.intensity));
    const applyFilter = st.applyPhoto1Filter && !opts.bypassColor ? 1.0 : 0.0;

    const isPhoto1 = st.activePhoto === 1;
    const activeTex = isPhoto1 ? this.texTop : this.texBottom;
    const activeW = isPhoto1 ? this.topW : this.botW;
    const activeH = isPhoto1 ? this.topH : this.botH;
    const xform = isPhoto1 ? opts.topTransform : opts.bottomTransform;

    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.prog);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, activeTex);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_tex"), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_lut"), 1);

    gl.uniform2f(gl.getUniformLocation(this.prog, "u_resolution"), this.width, this.height);
    gl.uniform2f(gl.getUniformLocation(this.prog, "u_imgSize"), activeW, activeH);
    gl.uniform3f(gl.getUniformLocation(this.prog, "u_userTransform"), xform.panX, xform.panY, xform.zoom);
    gl.uniform2f(gl.getUniformLocation(this.prog, "u_offset"), st.offsetX, st.offsetY);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_scale"), st.scale);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_rotation"), st.rotationRad);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_blurAmount"), st.blurAmount);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_blurAngle"), st.blurAngle);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_rgbSplit"), st.rgbSplit);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_applyFilter"), applyFilter);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_vignetteEnabled"), st.vignetteEnabled ? 1.0 : 0.0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_blackFlash"), st.blackFlashAlpha);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_fade"), st.fadeAlpha);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_mode"), mode);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_intensity"), intensity);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_lutSize"), this.lutSize);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_time"), st.timeSec);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteTexture(this.texTop);
    gl.deleteTexture(this.texBottom);
    gl.deleteTexture(this.lutTex);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.prog);
  }
}
