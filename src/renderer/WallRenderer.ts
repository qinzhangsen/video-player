/**
 * WebGL2 renderer for a single video slot.
 *
 * MVP: One WallRenderer per slot (one canvas + one WebGL2 context).
 * This is intentionally simpler than the "32-instances-in-one-canvas" approach
 * called out in the architecture — we will migrate to instanced rendering once
 * the single-channel path is validated end-to-end.
 */
// 当前每个通道独立维护 WebGL2 上下文，后续多路优化可改为共享画布和实例化绘制。

import { VERTEX_SHADER, FRAGMENT_SHADER } from './YuvShader';
import type { VideoRenderer } from './VideoRenderer';
import type { VideoFitMode } from '../core/wall-types';

export interface RenderSlotState {
  size: { w: number; h: number };
  videoSize: { w: number; h: number } | null;
}

export class WallRenderer implements VideoRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private videoTex: WebGLTexture;

  private uniforms: {
    offset: WebGLUniformLocation;
    size: WebGLUniformLocation;
    canvasSize: WebGLUniformLocation;
    videoSize: WebGLUniformLocation;
    sampler: WebGLUniformLocation;
  };

  private state: RenderSlotState = {
    size: { w: 0, h: 0 },
    videoSize: null,
  };

  private disposed = false;
  private fitMode: VideoFitMode;

  constructor(canvas: HTMLCanvasElement, fitMode: VideoFitMode = 'contain') {
    this.canvas = canvas;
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
    this.videoTex = this.buildTexture();
    this.bindTextureUnits();
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.clearColor(0.05, 0.05, 0.07, 1.0);

    this.canvas.addEventListener('webglcontextlost', this.onContextLost, false);
  }

  resize(size: { w: number; h: number }): void {
    if (size.w === this.state.size.w && size.h === this.state.size.h) return;
    this.state.size = size;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.floor(size.w * dpr);
    this.canvas.height = Math.floor(size.h * dpr);
    this.canvas.style.width = `${size.w}px`;
    this.canvas.style.height = `${size.h}px`;
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    if (this.state.videoSize) this.drawCurrentFrame();
  }

  setVideoSize(w: number, h: number): void {
    this.state.videoSize = { w, h };
  }

  setFitMode(mode: VideoFitMode): void {
    this.fitMode = mode;
    if (this.state.videoSize) this.drawCurrentFrame();
  }

  /**
   * Render a VideoFrame (I420 planar).
   * Caller must NOT close the frame — renderer takes ownership for this draw cycle.
   */
  render(frame: VideoFrame): void {
    // VideoFrame 是一次性资源：上传纹理后立即关闭，防止多路播放造成 GPU/解码帧堆积。
    const gl = this.gl;
    if (this.disposed) {
      frame.close();
      return;
    }
    // Let the browser convert the decoded VideoFrame to RGB during upload.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    // The quad UVs already account for WebGL's bottom-left texture origin.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame,
    );

    this.state.videoSize = { w: frame.codedWidth, h: frame.codedHeight };
    this.drawCurrentFrame();

    frame.close();
  }

  private drawCurrentFrame(): void {
    if (this.disposed || !this.state.videoSize) return;
    const gl = this.gl;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const target = fitRect(cw, ch, this.state.videoSize.w, this.state.videoSize.h, this.fitMode);
    gl.viewport(0, 0, cw, ch);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.uniform2f(this.uniforms.offset, target.x, target.y);
    gl.uniform2f(this.uniforms.size, target.width, target.height);
    gl.uniform2f(this.uniforms.canvasSize, cw, ch);
    gl.uniform2f(this.uniforms.videoSize, this.state.videoSize.w, this.state.videoSize.h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Render a placeholder (e.g. waiting / no-signal). */
  renderPlaceholder(message?: string): void {
    const gl = this.gl;
    if (this.disposed) return;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0.05, 0.05, 0.07, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (message) {
      // 2D canvas overlay text via DOM in caller (renderer stays pure GL)
      this.canvas.title = message;
    } else {
      this.canvas.title = '';
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    const gl = this.gl;
    gl.deleteTexture(this.videoTex);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }

  private onContextLost = (e: Event): void => {
    e.preventDefault();
    // caller is expected to re-create the renderer on `webglcontextrestored`
    this.canvas.dispatchEvent(new CustomEvent('renderer-context-lost'));
  };

  // ---------- GL helpers ----------
  private buildProgram(): WebGLProgram {
    const gl = this.gl;
    const vsh = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fsh = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const prog = gl.createProgram();
    if (!prog) throw new Error('Failed to create GL program');
    gl.attachShader(prog, vsh);
    gl.attachShader(prog, fsh);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('GL program link error: ' + gl.getProgramInfoLog(prog));
    }
    gl.deleteShader(vsh);
    gl.deleteShader(fsh);
    return prog;
  }

  private collectUniforms() {
    const gl = this.gl;
    const prog = this.program;
    return {
      offset: reqUniform(gl, prog, 'u_offset'),
      size: reqUniform(gl, prog, 'u_size'),
      canvasSize: reqUniform(gl, prog, 'u_canvasSize'),
      videoSize: reqUniform(gl, prog, 'u_videoSize'),
      sampler: reqUniform(gl, prog, 'u_sampler'),
    };
  }

  private buildQuad(): WebGLVertexArrayObject {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('Failed to create VAO');
    gl.bindVertexArray(vao);

    const positions = new Float32Array([
      -1, -1,
       1, -1,
      -1,  1,
       1,  1,
    ]);
    const uvs = new Float32Array([
      0, 1,
      1, 1,
      0, 0,
      1, 0,
    ]);
    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(this.program, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const uvBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
    const uvLoc = gl.getAttribLocation(this.program, 'a_uv');
    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 0, 0);

    return vao;
  }

  private buildTexture(): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error('Failed to create texture');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Allocate initial dummy so texture units don't read garbage before first frame
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 255]));
    return tex;
  }

  private bindTextureUnits(): void {
    const gl = this.gl;
    gl.useProgram(this.program);
    gl.uniform1i(this.uniforms.sampler, 0);
  }
}

function fitRect(canvasWidth: number, canvasHeight: number, videoWidth: number, videoHeight: number, mode: VideoFitMode): { x: number; y: number; width: number; height: number } {
  if (mode === 'stretch') return { x: 0, y: 0, width: canvasWidth, height: canvasHeight };
  const scale = Math.min(canvasWidth / videoWidth, canvasHeight / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return { x: (canvasWidth - width) / 2, y: (canvasHeight - height) / 2, width, height };
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('Failed to create shader');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error('Shader compile error: ' + info);
  }
  return sh;
}

function reqUniform(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation {
  const loc = gl.getUniformLocation(program, name);
  if (!loc) throw new Error(`Uniform not found: ${name}`);
  return loc;
}

