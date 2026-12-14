import type { ColorFilterId, DualPhotoFrameState, PhotoTransform } from "../engine/types";
import { GLSL_CAPCUT_FX_MODULES } from "./capcutFxModules";
import { GLSL_COLOR_GRADE_HELPERS, linkProgram, presetToModeInt } from "./colorShader";
import type { ParsedCubeLut } from "./cubeParser";

export interface PhotoMotionRenderOptions {
  topTransform: PhotoTransform;
  bottomTransform: PhotoTransform;
  transforms?: PhotoTransform[];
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

// Sequential 9:16 CapCut Keyframe & Double-Flash Shader:
// - Simultaneous dual-texture cross-dissolve (u_tex1 + u_tex2 + u_photoMix) with per-photo user transforms
// - Smooth 20-tap Radial (60%) + Golden-Angle Spiral Gaussian Blur (40%) -> zero ghosting streaks
// - Radial chromatic aberration (u_rgbSplit) + warm film Highlight Bloom (u_bloomGain)
// - Separate Photo 1 / Photo 2 LUT gating + Global Soft Dark Vignette (u_vignetteEnabled)
// - MANDATORY FINAL PASS: clamp(max(u_blackFlash, u_darkDip), 0.0, 0.85) & u_fade applied LAST
const PHOTO_MOTION_FRAG_SRC = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
uniform sampler2D u_tex1;
uniform sampler2D u_tex2;
uniform sampler3D u_lut;
uniform vec2 u_resolution;
uniform vec2 u_imgSize1;
uniform vec2 u_imgSize2;
uniform vec3 u_userTransform1; // panX, panY, zoom for Photo 1
uniform vec3 u_userTransform2; // panX, panY, zoom for Photo 2
uniform vec2 u_offset;         // offsetX (+right), offsetY (+UPWARD)
uniform float u_scale;
uniform float u_rotation;      // radians (+CCW on screen)
uniform float u_blurAmount;
uniform float u_blurAngle;
uniform float u_rgbSplit;
uniform float u_photoMix;        // 0.0 = Photo 1, 1.0 = Photo 2
uniform float u_bloomGain;       // warm highlight bloom gain
uniform float u_darkDip;         // Double-Flash opening dark blink 0..0.85
uniform float u_applyFilter1;    // >0.5 apply LUT/dust to Photo 1
uniform float u_applyFilter2;    // >0.5 apply LUT to Photo 2
uniform float u_vignetteEnabled; // >0.5 apply global soft dark vignette across BOTH photos
uniform float u_blackFlash;      // 0..0.85 applied LAST
uniform float u_fade;            // 0..1 intro/outro fade applied LAST
uniform float u_bwAmount;
uniform float u_lightLeak;
uniform float u_dustSparkle;
uniform float u_glitchAmount;
uniform float u_gridMode;
uniform float u_stutterFlash;
uniform sampler2D u_capTex;
uniform float u_capEnabled;
uniform int u_mode;
uniform float u_intensity;
uniform float u_lutSize;
uniform float u_time;
out vec4 fragColor;

${GLSL_COLOR_GRADE_HELPERS}
${GLSL_CAPCUT_FX_MODULES}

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

vec2 computeSafeCoverUv(vec2 imgLocal, vec2 imgSize, vec3 userTransform) {
  float frameAspect = max(0.01, u_resolution.x / max(1.0, u_resolution.y));
  float imgAspect = max(0.01, imgSize.x / max(1.0, imgSize.y));
  vec2 coverScale = imgAspect > frameAspect
    ? vec2(frameAspect / imgAspect, 1.0)
    : vec2(1.0, imgAspect / frameAspect);

  float z = max(1.0, userTransform.z) * max(1.06, u_scale);
  vec2 maxTotalShift = max(vec2(0.0), 0.498 * (z / coverScale) - 0.5);
  vec2 maxUserShift = max(vec2(0.0), maxTotalShift - vec2(0.036, 0.024));
  vec2 userShift = clamp(userTransform.xy, -maxUserShift, maxUserShift);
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

vec3 sampleSplit(sampler2D tex, vec2 uv, vec2 splitVec) {
  vec3 c = texture(tex, clamp(uv, 0.002, 0.998)).rgb;
  if (dot(splitVec, splitVec) > 1e-10) {
    float r = texture(tex, clamp(uv + splitVec, 0.002, 0.998)).r;
    float b = texture(tex, clamp(uv - splitVec, 0.002, 0.998)).b;
    c = vec3(r, c.g, b);
  }
  return c;
}

vec3 sample20TapRadialSpiralBlur(sampler2D tex, vec2 baseUv, vec2 radDir, float distC, float bAmt, float splitAmt) {
  float maxSplit = u_glitchAmount > 0.001 ? 0.020 : 0.008;
  float cleanSplit = clamp(splitAmt, 0.0, maxSplit);
  vec2 baseSplitVec = radDir * (0.30 + 0.70 * clamp(distC * 1.9, 0.0, 1.3)) * cleanSplit;
  if (bAmt <= 0.00025) {
    return sampleSplit(tex, baseUv, baseSplitVec);
  }

  // 75% Golden-Angle Disc Gaussian + 25% Radial Zoom for creamy bokeh blur with zero streaks
  float radAmp = bAmt * (0.40 + 0.85 * clamp(distC * 1.6, 0.0, 1.1));
  float spiralAmp = bAmt * 0.92;
  vec3 acc = vec3(0.0);
  float wSum = 0.0;
  for (int i = 0; i < 20; i++) {
    float fi = (float(i) + 0.5) / 20.0;
    float r = sqrt(fi);
    float ang = float(i) * 2.39996323; // golden angle
    vec2 spiralOff = vec2(cos(ang), sin(ang)) * (r * spiralAmp);
    vec2 radialOff = radDir * ((r - 0.30) * radAmp);
    vec2 offset = radialOff * 0.25 + spiralOff * 0.75;
    float w = exp(-2.2 * fi);
    // Soft radial chromatic dispersion inside blur taps -> zero RGB stairstep fringes
    vec2 tapSplit = baseSplitVec * (0.45 + 0.55 * r);
    acc += sampleSplit(tex, baseUv + offset, tapSplit) * w;
    wSum += w;
  }
  return acc / max(wSum, 1e-5);
}

void main() {
  vec2 imgLocal = vec2(v_uv.x, 1.0 - v_uv.y);
  vec2 relCenter = v_uv - 0.5;
  float distC = length(relCenter);
  vec2 radDir = distC > 1e-4 ? relCenter / distC : vec2(0.0, 1.0);

  float bAmt = clamp(u_blurAmount, 0.0, 0.06);
  float splitAmt = clamp(u_rgbSplit, 0.0, 0.025);
  float mixW = clamp(u_photoMix, 0.0, 1.0);

  // 1. Grid 3x3 UV split
  float gm = clamp(u_gridMode, 0.0, 1.0);
  vec2 sampleLocal = gridUv(imgLocal, gm);

  // 2. Glitch horizontal block offsets + extra RGB split
  float gAmt = clamp(u_glitchAmount, 0.0, 1.0);
  if (gAmt > 0.001) {
    sampleLocal = glitchShift(sampleLocal, gAmt, u_time);
    splitAmt += 0.012 * gAmt;
  }

  vec3 col = vec3(0.0);
  if (mixW < 0.999) {
    vec2 uv1 = computeSafeCoverUv(sampleLocal, u_imgSize1, u_userTransform1);
    vec3 c1 = sample20TapRadialSpiralBlur(u_tex1, uv1, radDir, distC, bAmt, splitAmt);
    if (u_applyFilter1 > 0.5) {
      c1 = applyColorPreset(c1, u_mode, u_intensity, u_lut, u_lutSize);
      float dust = filmDustPinpoints(v_uv, u_time);
      c1 = mix(c1, vec3(0.95, 0.93, 0.90), dust);
    }
    col = c1;
  }

  if (mixW > 0.001) {
    vec2 uv2 = computeSafeCoverUv(sampleLocal, u_imgSize2, u_userTransform2);
    vec3 c2 = sample20TapRadialSpiralBlur(u_tex2, uv2, radDir, distC, bAmt, splitAmt);
    if (u_applyFilter2 > 0.5) {
      c2 = applyColorPreset(c2, u_mode, u_intensity, u_lut, u_lutSize);
    }
    col = mixW >= 0.999 ? c2 : mix(col, c2, mixW);
  }

  // 3. Soft 3x3 grid cell border gaps
  if (gm > 0.001) {
    vec2 cellFrac = fract(imgLocal * 3.0);
    vec2 edgeDist = min(cellFrac, 1.0 - cellFrac);
    float gap = 1.0 - smoothstep(0.0, 0.012, min(edgeDist.x, edgeDist.y));
    col = mix(col, col * 0.25, gap * gm);
  }

  // 4. Smooth film B&W Reveal (before bloom)
  float bwAmt = clamp(u_bwAmount, 0.0, 1.0);
  if (bwAmt > 0.001) {
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    vec3 bw = clamp((vec3(l) - 0.5) * 1.12 + 0.5, 0.0, 1.0);
    col = mix(col, bw, bwAmt);
  }

  // 5. Soft Highlight Bloom -> Soft Dark Vignette
  float bloom = clamp(u_bloomGain, 0.0, 0.55);
  if (bloom > 0.0005) {
    float lumB = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col += col * vec3(1.04, 0.99, 0.96) * bloom * (0.45 + 0.55 * lumB);
  }

  if (u_vignetteEnabled > 0.5) {
    float vigDist = length(relCenter * vec2(1.15, 1.05));
    float vignetteMask = smoothstep(0.45, 0.82, vigDist);
    col *= (1.0 - 0.36 * vignetteMask);
  }

  // 6. CapCut Warm Orange Film Burn Light Leak (Screen blend)
  float leakAmt = clamp(u_lightLeak, 0.0, 1.0);
  if (leakAmt > 0.001) {
    float leak = lightLeakMask(v_uv, u_time);
    vec3 lc = clamp(vec3(1.0, 0.45, 0.12) * leakAmt * leak, 0.0, 1.0);
    col = 1.0 - (1.0 - col) * (1.0 - lc);
  }

  // 7. Extra Film Dust + Twinkling Glitter Sparkles
  float dsAmt = clamp(u_dustSparkle, 0.0, 1.0);
  if (dsAmt > 0.001) {
    float extraDust = filmDustPinpoints(v_uv + vec2(0.13, 0.27), u_time * 1.15);
    col = mix(col, vec3(0.96, 0.94, 0.91), clamp(extraDust * dsAmt * 4.0, 0.0, 0.55));
    float sp = dustSparkle(v_uv, u_resolution, u_time);
    col += vec3(1.0, 0.96, 0.88) * sp * 0.55 * dsAmt;
  }

  // 8. Pre-drop rapid Stutter Flash
  if (abs(u_stutterFlash) > 0.001) {
    col *= (1.0 + 0.45 * clamp(u_stutterFlash, -1.0, 1.0));
  }

  // 9. Optical Exposure Dip -> Opening Double-Flash darkDip -> Micro Film Grain
  float ev = clamp(u_blackFlash, 0.0, 0.85);
  if (ev > 0.0005) {
    vec3 exposed = col * (1.0 - ev * 0.62);
    exposed = pow(max(exposed, vec3(0.0001)), vec3(1.0 + ev * 0.55));
    col = mix(col, exposed, 0.92);
  }

  float dip = clamp(u_darkDip, 0.0, 0.85);
  if (dip > 0.0005) {
    col *= (1.0 - dip);
  }

  float lumG = dot(col, vec3(0.2126, 0.7152, 0.0722));
  float grainNoise = hash21(v_uv * u_resolution + vec2(fract(u_time * 13.37) * 521.0, fract(u_time * 7.91) * 389.0)) - 0.5;
  col += grainNoise * 0.018 * (0.35 + 2.6 * lumG * (1.0 - lumG));

  // 10. Crisp 2-line Caption Canvas Overlay
  if (u_capEnabled > 0.5) {
    vec4 cap = texture(u_capTex, vec2(v_uv.x, 1.0 - v_uv.y));
    col = mix(col, cap.rgb, cap.a);
  }

  // 11. Intro/Outro Fade LAST
  col *= clamp(u_fade, 0.0, 1.0);

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

export class PhotoMotionRenderer {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly gl: WebGL2RenderingContext;

  private prog: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private photoTex: WebGLTexture[] = [];
  private photoSizes: { w: number; h: number }[] = [];
  private capTex: WebGLTexture;
  private hasCap = false;
  private lutTex: WebGLTexture;

  private lutSize = 2;
  private hasCustomLut = false;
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

    for (let i = 0; i < 5; i++) {
      this.photoTex.push(this.create2DTexture(gl));
      this.photoSizes.push({ w: 1, h: 1 });
    }
    this.capTex = this.create2DTexture(gl);
    gl.bindTexture(gl.TEXTURE_2D, this.capTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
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

  setPhotoImage(index: number, img: TexImageSource, w: number, h: number): void {
    const idx = Math.max(0, Math.min(4, index | 0));
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    gl.bindTexture(gl.TEXTURE_2D, this.photoTex[idx]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    this.photoSizes[idx] = { w: Math.max(1, w), h: Math.max(1, h) };
  }

  setTopImage(img: TexImageSource, w: number, h: number): void {
    this.setPhotoImage(0, img, w, h);
  }

  setBottomImage(img: TexImageSource, w: number, h: number): void {
    this.setPhotoImage(1, img, w, h);
  }

  setCaptionCanvas(src: TexImageSource | null): void {
    if (!src) {
      this.hasCap = false;
      return;
    }
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    gl.bindTexture(gl.TEXTURE_2D, this.capTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    this.hasCap = true;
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
    const applyFilter1 = (st.filterA ?? true) && !opts.bypassColor ? 1.0 : 0.0;
    const applyFilter2 = st.photo2Filtered && !opts.bypassColor ? 1.0 : 0.0;

    const idxA = Math.max(0, Math.min(4, st.photoIndexA ?? 0));
    const idxB = Math.max(0, Math.min(4, st.photoIndexB ?? 1));
    const getXf = (idx: number): PhotoTransform => {
      if (opts.transforms && opts.transforms[idx]) return opts.transforms[idx];
      if (idx === 0) return opts.topTransform;
      if (idx === 1) return opts.bottomTransform;
      return { panX: 0, panY: 0, zoom: 1.0 };
    };
    const xfA = getXf(idxA);
    const xfB = getXf(idxB);
    const szA = this.photoSizes[idxA];
    const szB = this.photoSizes[idxB];

    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.prog);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.photoTex[idxA]);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_tex1"), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.photoTex[idxB]);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_tex2"), 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_lut"), 2);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.capTex);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_capTex"), 3);

    gl.uniform2f(gl.getUniformLocation(this.prog, "u_resolution"), this.width, this.height);
    gl.uniform2f(gl.getUniformLocation(this.prog, "u_imgSize1"), szA.w, szA.h);
    gl.uniform2f(gl.getUniformLocation(this.prog, "u_imgSize2"), szB.w, szB.h);
    gl.uniform3f(gl.getUniformLocation(this.prog, "u_userTransform1"), xfA.panX, xfA.panY, xfA.zoom);
    gl.uniform3f(gl.getUniformLocation(this.prog, "u_userTransform2"), xfB.panX, xfB.panY, xfB.zoom);
    gl.uniform2f(gl.getUniformLocation(this.prog, "u_offset"), st.offsetX, st.offsetY);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_scale"), st.scale);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_rotation"), st.rotationRad);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_blurAmount"), st.blurAmount);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_blurAngle"), st.blurAngle);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_rgbSplit"), st.rgbSplit);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_photoMix"), st.photoMix);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_bloomGain"), st.bloomGain);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_darkDip"), st.darkDip);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_applyFilter1"), applyFilter1);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_applyFilter2"), applyFilter2);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_vignetteEnabled"), st.vignetteEnabled ? 1.0 : 0.0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_blackFlash"), st.blackFlashAlpha);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_fade"), st.fadeAlpha);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_bwAmount"), st.bwAmount ?? 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_lightLeak"), st.lightLeak ?? 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_dustSparkle"), st.dustSparkle ?? 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_glitchAmount"), st.glitchAmount ?? 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_gridMode"), st.gridMode ?? 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_stutterFlash"), st.stutterFlash ?? 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_capEnabled"), this.hasCap ? 1.0 : 0.0);
    gl.uniform1i(gl.getUniformLocation(this.prog, "u_mode"), mode);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_intensity"), intensity);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_lutSize"), this.lutSize);
    gl.uniform1f(gl.getUniformLocation(this.prog, "u_time"), st.timeSec);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    for (const tex of this.photoTex) gl.deleteTexture(tex);
    gl.deleteTexture(this.capTex);
    gl.deleteTexture(this.lutTex);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.prog);
  }
}
