/**
 * WebGL2 renderer (D1): an additive directory bloom as gl.POINTS (PAN-6688
 * D33), edges as gl.TRIANGLES quads (D32), then directories, files and an
 * additive glow as gl.POINTS. Text is DOM over the canvas, not drawn here.
 *
 * Point batches are interleaved floats, POINT_STRIDE per point:
 *   x, y (world), size (world units), r, g, b, a
 * Line batches are triangle vertices, LINE_STRIDE floats per vertex:
 *   x, y (world), r, g, b, a.
 * A point's size in CSS pixels is size * camera scale, clamped to the batch's
 * [minPx, maxPx] and to the GPU's largest point size. Buffers are reused and
 * grow by doubling.
 */

import type { Camera } from './camera.js';
import type { Rgba } from './theme.js';

export const POINT_STRIDE = 7;
export const LINE_STRIDE = 6;

export interface PointBatch {
  data: Float32Array;
  count: number;
  minPx: number;
  maxPx: number;
  /** Additive blending (glow, bloom). */
  additive?: boolean;
  /** Radial falloff; unset means 'glow' for an additive batch and 'solid' otherwise. */
  falloff?: 'solid' | 'glow' | 'bloom';
}

export interface LineBatch {
  data: Float32Array;
  count: number;
}

export interface Frame {
  camera: Camera;
  dpr: number;
  background: Rgba;
  bloom: PointBatch;
  edges: LineBatch;
  dirs: PointBatch;
  files: PointBatch;
  glow: PointBatch;
}

export interface Renderer {
  readonly lost: boolean;
  /** Resizes the drawing buffer to CSS size × dpr. */
  resize(cssWidth: number, cssHeight: number, dpr: number): void;
  draw(frame: Frame): void;
  /** Reads the drawing buffer; call in the same task as draw(). */
  readPixels(): Uint8Array;
  onContextChange(listener: (lost: boolean) => void): void;
  destroy(): void;
}

const POINT_VS = `#version 300 es
in vec2 aPos;
in float aSize;
in vec4 aColor;
uniform vec2 uCenter;
uniform float uScale;
uniform vec2 uHalfViewport;
uniform float uDpr;
uniform vec2 uPxRange;
out vec4 vColor;
void main() {
  vec2 screen = (aPos - uCenter) * uScale;
  gl_Position = vec4(screen.x / uHalfViewport.x, -screen.y / uHalfViewport.y, 0.0, 1.0);
  gl_PointSize = clamp(aSize * uScale, uPxRange.x, uPxRange.y) * uDpr;
  vColor = aColor;
}`;

const POINT_FS = `#version 300 es
precision mediump float;
in vec4 vColor;
uniform float uMode;
out vec4 outColor;
void main() {
  float d = length(gl_PointCoord - vec2(0.5)) * 2.0;
  if (d > 1.0) discard;
  float edge = uMode > 1.5 ? (1.0 - d * d) * (1.0 - d * d) : uMode > 0.5 ? (1.0 - d) * (1.0 - d) : 1.0 - smoothstep(0.75, 1.0, d);
  outColor = vec4(vColor.rgb, vColor.a * edge);
}`;

const LINE_VS = `#version 300 es
in vec2 aPos;
in vec4 aColor;
uniform vec2 uCenter;
uniform float uScale;
uniform vec2 uHalfViewport;
out vec4 vColor;
void main() {
  vec2 screen = (aPos - uCenter) * uScale;
  gl_Position = vec4(screen.x / uHalfViewport.x, -screen.y / uHalfViewport.y, 0.0, 1.0);
  vColor = aColor;
}`;

const LINE_FS = `#version 300 es
precision mediump float;
in vec4 vColor;
out vec4 outColor;
void main() { outColor = vColor; }`;

interface Program {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  capacity: number;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('createShader failed');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    throw new Error(`shader compile failed: ${gl.getShaderInfoLog(shader) ?? ''}`);
  }
  return shader;
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string, uniforms: string[]): Omit<Program, 'vao' | 'buffer' | 'capacity'> {
  const program = gl.createProgram();
  if (!program) throw new Error('createProgram failed');
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(program) ?? ''}`);
  }
  const locations: Record<string, WebGLUniformLocation | null> = {};
  for (const name of uniforms) locations[name] = gl.getUniformLocation(program, name);
  return { program, uniforms: locations };
}

function makeProgram(gl: WebGL2RenderingContext, vs: string, fs: string, uniforms: string[], attributes: Array<[string, number]>): Program {
  const base = link(gl, vs, fs, uniforms);
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  if (!vao || !buffer) throw new Error('buffer allocation failed');
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const stride = attributes.reduce((sum, [, size]) => sum + size, 0) * 4;
  let offset = 0;
  for (const [name, size] of attributes) {
    const location = gl.getAttribLocation(base.program, name);
    if (location >= 0) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
    }
    offset += size * 4;
  }
  gl.bindVertexArray(null);
  return { ...base, vao, buffer, capacity: 0 };
}

/** Returns null when the canvas cannot give a WebGL2 context. */
export function createRenderer(canvas: HTMLCanvasElement): Renderer | null {
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: false, premultipliedAlpha: false });
  if (!gl) return null;
  let points: Program;
  let lines: Program;
  let lost = false;
  /** The GPU's largest point size in device pixels. */
  let maxPointSize = 64;
  const listeners: Array<(lost: boolean) => void> = [];

  const init = (): void => {
    points = makeProgram(gl, POINT_VS, POINT_FS, ['uCenter', 'uScale', 'uHalfViewport', 'uDpr', 'uPxRange', 'uMode'], [
      ['aPos', 2],
      ['aSize', 1],
      ['aColor', 4],
    ]);
    lines = makeProgram(gl, LINE_VS, LINE_FS, ['uCenter', 'uScale', 'uHalfViewport'], [
      ['aPos', 2],
      ['aColor', 4],
    ]);
    const range = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array | null;
    maxPointSize = range?.[1] ?? maxPointSize;
  };
  init();

  const onLost = (event: Event): void => {
    event.preventDefault();
    lost = true;
    for (const listener of listeners) listener(true);
  };
  const onRestored = (): void => {
    lost = false;
    init();
    for (const listener of listeners) listener(false);
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);

  const upload = (program: Program, data: Float32Array, floats: number): void => {
    gl.bindBuffer(gl.ARRAY_BUFFER, program.buffer);
    if (floats > program.capacity) {
      program.capacity = Math.max(floats, program.capacity * 2, 1024);
      gl.bufferData(gl.ARRAY_BUFFER, program.capacity * 4, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, floats);
  };

  const setCamera = (program: Program, frame: Frame): void => {
    const { camera } = frame;
    gl.uniform2f(program.uniforms.uCenter, camera.x, camera.y);
    gl.uniform1f(program.uniforms.uScale, camera.scale);
    gl.uniform2f(program.uniforms.uHalfViewport, camera.viewport.width / 2, camera.viewport.height / 2);
  };

  const drawPoints = (batch: PointBatch, frame: Frame): void => {
    if (batch.count === 0) return;
    gl.useProgram(points.program);
    setCamera(points, frame);
    gl.uniform1f(points.uniforms.uDpr, frame.dpr);
    gl.uniform2f(points.uniforms.uPxRange, batch.minPx, Math.min(batch.maxPx, maxPointSize / frame.dpr));
    const falloff = batch.falloff ?? (batch.additive ? 'glow' : 'solid');
    gl.uniform1f(points.uniforms.uMode, falloff === 'bloom' ? 2 : falloff === 'glow' ? 1 : 0);
    gl.blendFunc(gl.SRC_ALPHA, batch.additive ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(points.vao);
    upload(points, batch.data, batch.count * POINT_STRIDE);
    gl.drawArrays(gl.POINTS, 0, batch.count);
  };

  return {
    get lost() {
      return lost;
    },
    resize(cssWidth, cssHeight, dpr) {
      const width = Math.max(1, Math.round(cssWidth * dpr));
      const height = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
    },
    draw(frame) {
      if (lost) return;
      const [r, g, b] = frame.background;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(r, g, b, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      drawPoints(frame.bloom, frame);
      if (frame.edges.count > 0) {
        gl.useProgram(lines.program);
        setCamera(lines, frame);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.bindVertexArray(lines.vao);
        upload(lines, frame.edges.data, frame.edges.count * LINE_STRIDE);
        gl.drawArrays(gl.TRIANGLES, 0, frame.edges.count);
      }
      drawPoints(frame.dirs, frame);
      drawPoints(frame.files, frame);
      drawPoints(frame.glow, frame);
      gl.bindVertexArray(null);
    },
    readPixels() {
      const pixels = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels;
    },
    onContextChange(listener) {
      listeners.push(listener);
    },
    destroy() {
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
      listeners.length = 0;
      if (!lost) {
        gl.deleteBuffer(points.buffer);
        gl.deleteBuffer(lines.buffer);
        gl.deleteVertexArray(points.vao);
        gl.deleteVertexArray(lines.vao);
        gl.deleteProgram(points.program);
        gl.deleteProgram(lines.program);
      }
    },
  };
}
