import { FRAGMENT_SHADER, VERTEX_SHADER } from './YuvShader';
import type { SlotId, SlotRect, VideoFitMode } from '../core/wall-types';
import type { VideoConfig } from '../shared/media';

interface RenderSlot {
  texture: WebGLTexture;
  videoSize: { width: number; height: number } | null;
}

interface Uniforms {
  offset: WebGLUniformLocation;
  size: WebGLUniformLocation;
  canvasSize: WebGLUniformLocation;
  videoSize: WebGLUniformLocation;
  sampler: WebGLUniformLocation;
  radius: WebGLUniformLocation;
}

/** One WebGL2 context that renders all wall slots into a single canvas. */
export class MultiSlotRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly uniforms: Uniforms;
  private readonly slots = new Map<SlotId, RenderSlot>();
  private layout = new Map<SlotId, SlotRect>();
  private cssWidth = 0;
  private cssHeight = 0;
  private renderPending = false;
  private borderRadius = 0;
  private fitMode: VideoFitMode;
  private disposed = false;

  constructor(private readonly canvas: HTMLCanvasElement, fitMode: VideoFitMode = 'contain') {
    this.fitMode = fitMode;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('WebGL2 not supported in this browser');
    this.gl = gl;
    this.program = this.buildProgram();
    this.uniforms = this.collectUniforms();
    this.vao = this.buildQuad();
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.clearColor(0.02, 0.03, 0.05, 1);
  }

  resize(size: { width: number; height: number }): void {
    if (this.disposed) return;
    this.cssWidth = Math.max(0, size.width);
    this.cssHeight = Math.max(0, size.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.floor(this.cssWidth * dpr));
    const height = Math.max(1, Math.floor(this.cssHeight * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.requestRender();
  }

  setLayout(layout: Map<SlotId, SlotRect>): void {
    this.layout = new Map(layout);
    this.requestRender();
  }

  setBorderRadius(radius: number): void {
    this.borderRadius = Math.max(0, radius);
    this.requestRender();
  }

  setFitMode(mode: VideoFitMode): void {
    this.fitMode = mode;
    this.requestRender();
  }

  setVideoConfig(slotId: SlotId, config: VideoConfig): void {
    const slot = this.ensureSlot(slotId);
    slot.videoSize = { width: config.codedWidth, height: config.codedHeight };
  }

  submitFrame(slotId: SlotId, frame: VideoFrame): void {
    try {
      if (this.disposed) return;
      const slot = this.ensureSlot(slotId);
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, slot.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      slot.videoSize = { width: frame.codedWidth, height: frame.codedHeight };
      this.requestRender();
    } finally {
      frame.close();
    }
  }

  removeSlot(slotId: SlotId): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    this.gl.deleteTexture(slot.texture);
    this.slots.delete(slotId);
    this.layout.delete(slotId);
    this.requestRender();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const slot of this.slots.values()) this.gl.deleteTexture(slot.texture);
    this.slots.clear();
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteProgram(this.program);
  }

  private requestRender(): void {
    if (this.disposed || this.renderPending) return;
    this.renderPending = true;
    requestAnimationFrame(() => {
      this.renderPending = false;
      this.render();
    });
  }

  private render(): void {
    if (this.disposed) return;
    const gl = this.gl;
    const canvasWidth = this.canvas.width;
    const canvasHeight = this.canvas.height;
    gl.viewport(0, 0, canvasWidth, canvasHeight);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (this.cssWidth <= 0 || this.cssHeight <= 0) return;

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.uniform2f(this.uniforms.canvasSize, canvasWidth, canvasHeight);
    for (const [slotId, rect] of this.layout) {
      if (!rect.visible) continue;
      const slot = this.slots.get(slotId);
      if (!slot?.videoSize) continue;
      const target = fitRect(rect, slot.videoSize, canvasWidth / this.cssWidth, this.fitMode);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, slot.texture);
      gl.uniform2f(this.uniforms.offset, target.x, canvasHeight - target.y - target.height);
      gl.uniform2f(this.uniforms.size, target.width, target.height);
      gl.uniform2f(this.uniforms.videoSize, slot.videoSize.width, slot.videoSize.height);
      gl.uniform1f(this.uniforms.radius, this.borderRadius * (canvasWidth / this.cssWidth));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  private ensureSlot(slotId: SlotId): RenderSlot {
    const existing = this.slots.get(slotId);
    if (existing) return existing;
    const texture = this.buildTexture();
    const slot = { texture, videoSize: null };
    this.slots.set(slotId, slot);
    return slot;
  }

  private buildProgram(): WebGLProgram {
    const gl = this.gl;
    const program = gl.createProgram();
    if (!program) throw new Error('Failed to create WebGL program');
    const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Shader program link error: ${gl.getProgramInfoLog(program)}`);
    }
    return program;
  }

  private collectUniforms(): Uniforms {
    return {
      offset: requiredUniform(this.gl, this.program, 'u_offset'),
      size: requiredUniform(this.gl, this.program, 'u_size'),
      canvasSize: requiredUniform(this.gl, this.program, 'u_canvasSize'),
      videoSize: requiredUniform(this.gl, this.program, 'u_videoSize'),
      sampler: requiredUniform(this.gl, this.program, 'u_sampler'),
      radius: requiredUniform(this.gl, this.program, 'u_radius'),
    };
  }

  private buildQuad(): WebGLVertexArrayObject {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    const positionBuffer = gl.createBuffer();
    const uvBuffer = gl.createBuffer();
    if (!vao || !positionBuffer || !uvBuffer) throw new Error('Failed to allocate WebGL buffers');
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(this.program, 'a_pos');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 1, 1, 1, 0, 0, 1, 0]), gl.STATIC_DRAW);
    const uv = gl.getAttribLocation(this.program, 'a_uv');
    gl.enableVertexAttribArray(uv);
    gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);
    return vao;
  }

  private buildTexture(): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) throw new Error('Failed to create video texture');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    gl.uniform1i(this.uniforms.sampler, 0);
    return texture;
  }
}

function fitRect(rect: SlotRect, video: { width: number; height: number }, dpr: number, mode: VideoFitMode): Omit<SlotRect, 'slotId' | 'visible'> {
  const slotWidth = rect.width * dpr;
  const slotHeight = rect.height * dpr;
  if (mode === 'stretch') {
    return { x: rect.x * dpr, y: rect.y * dpr, width: slotWidth, height: slotHeight };
  }
  const scale = Math.min(slotWidth / video.width, slotHeight / video.height);
  const width = video.width * scale;
  const height = video.height * scale;
  return {
    x: rect.x * dpr + (slotWidth - width) / 2,
    y: rect.y * dpr + (slotHeight - height) / 2,
    width,
    height,
  };
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to create shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${info}`);
  }
  return shader;
}

function requiredUniform(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation {
  const location = gl.getUniformLocation(program, name);
  if (!location) throw new Error(`Uniform not found: ${name}`);
  return location;
}
