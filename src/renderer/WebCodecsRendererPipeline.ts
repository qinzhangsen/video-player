/**
 * WebCodecs (VideoDecoder) 渲染管线。
 *
 * 流程:transport.worker 解复用 → VideoPacket 转发到 DecoderWorkerHub →
 * DecoderWorker 中的 WebCodecsDecoder 解码出 VideoFrame →
 * canvas 分支:WebGL2/1 与 wasm 管线相同的 I420 上传,WebCodecs 解码出来的 VideoFrame 可能是 I420 / BGRA / NV12;
 * video 分支:把 VideoFrame 转换为 captureStream 推给 <video>,对应 jessibuca 的 wcsUseVideoRender 行为。
 *
 * 设计要点:
 * - canvas 分支优先尝试用 VideoFrame 直接上传(VideoFrame → texImage2D 在 WebGL2 中可走 GPU 路径);
 *   如果不支持则回退到 RGBA → I420 软转。
 * - 自动 HW/SW 选择由 DecoderProbe 完成;上层用 decoderMode='hardware'/'software'/'auto' 控制。
 */

import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';
import { DecoderWorkerClient, type DecoderWorkerHandlers } from '../core/DecoderWorkerClient';
import { DecoderWorkerHub } from '../core/DecoderWorkerHub';
import type { DecoderAssetOptions } from '../shared/protocol';
import type { DecoderMode } from '../decoder/IDecoder';
import { AudioEngine } from '../audio/AudioEngine';
import {
  type RenderPipeline,
  type RenderPipelineStats,
  type RenderTarget,
  type RenderStatus,
  RenderPipelineEmitter,
} from './types';
import { ErrorCode, classifyError } from '../shared/error-code';
import { placeholderColor, mapDecoderErrorCode } from './utils/pipeline-utils';
import { LatestFrameScheduler } from './utils/LatestFrameScheduler';
import { MAX_PENDING_AUDIO_PACKETS } from '../shared/defaults';

const VERTEX_SHADER_2 = `#version 300 es
in vec2 a_pos;
in vec2 a_tex;
out vec2 v_uv;
void main() {
  v_uv = a_tex;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// 直接采样 VideoFrame(BGRA/RGBA 8-bit)即可得到 RGB,浏览器内部已经做好 YUV→RGB。
const FRAGMENT_SHADER_2_BGRA = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
void main() {
  outColor = texture(u_tex, v_uv);
}`;

const VERTEX_SHADER_1 = `
attribute vec2 a_pos;
attribute vec2 a_tex;
varying vec2 v_uv;
void main() {
  v_uv = a_tex;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAGMENT_SHADER_1_BGRA = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
void main() {
  gl_FragColor = texture2D(u_tex, v_uv);
}`;

interface PlaceholderState { fill: string }

export interface WebCodecsPipelineOptions {
  slotId: string;
  assets?: DecoderAssetOptions;
  /** 解码模式：'auto' | 'hardware' | 'software'。 */
  decoderMode?: DecoderMode;
  /** 强制使用 video 元素渲染(jessibuca wcsUseVideoRender);否则 canvas */
  useVideoRender?: boolean;
  audio?: AudioEngine;
}

export class WebCodecsRendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'webcodecs-hw' as const;

  private target: RenderTarget | null = null;
  private readonly slotId: string;
  private readonly assets: DecoderAssetOptions;
  private readonly decoderMode: DecoderMode;
  private readonly useVideoRender: boolean;
  private readonly audio: AudioEngine;

  private decoder: DecoderWorkerClient | null = null;
  private audioReady = false;
  private audioGeneration = 0;
  private pendingAudio: AudioPacket[] = [];

  // canvas 渲染
  private gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private tex: WebGLTexture | null = null;
  private buffer: WebGLBuffer | null = null;
  private rgbaBuffer: Uint8Array | null = null;
  private rgbaWidth = 0;
  private rgbaHeight = 0;
  private readonly frameScheduler: LatestFrameScheduler;

  // video 渲染
  private streamCanvas: HTMLCanvasElement | null = null;
  private streamContext: CanvasRenderingContext2D | null = null;
  private captureStream: MediaStream | null = null;

  private canvasWidth = 1;
  private canvasHeight = 1;
  private fitMode: 'contain' | 'stretch' = 'contain';
  private placeholder: PlaceholderState | null = null;

  private dropped = 0;
  private stats: RenderPipelineStats = {
    backend: 'webcodecs-hw',
    fps: 0,
    dropped: 0,
  };

  private disposed = false;

  constructor(opts: WebCodecsPipelineOptions) {
    super();
    this.slotId = opts.slotId;
    this.assets = opts.assets ?? {};
    this.decoderMode = opts.decoderMode ?? 'auto';
    this.useVideoRender = opts.useVideoRender ?? false;
    this.audio = opts.audio ?? new AudioEngine();
    this.frameScheduler = new LatestFrameScheduler(
      async (frame) => {
        await this.drawFrame(frame);
        if (!this.disposed) this.emit('frame', { pts: frame.timestamp / 1000, duration: 0 });
      },
      () => { this.dropped += 1; },
      (error) => {
        const code = ErrorCode.WS_FLV_DECODE_ERROR;
        this.emit('error', {
          code, severity: classifyError(code), fatal: false,
          message: error instanceof Error ? error.message : String(error),
          detail: error,
        });
      },
    );
  }

  // ---------- 生命周期 ----------

  attach(target: RenderTarget): void {
    if (this.disposed) throw new Error('WebCodecsRendererPipeline: disposed');
    if (this.useVideoRender) {
      if (target.kind !== 'video') {
        throw new Error('WebCodecsRendererPipeline(useVideoRender=true) only supports target.kind === "video"');
      }
      this.attachVideoRender(target.video);
    } else {
      if (target.kind !== 'canvas') {
        throw new Error('WebCodecsRendererPipeline only supports target.kind === "canvas" unless useVideoRender is true');
      }
      this.attachCanvasRender(target.canvas);
    }
    this.target = target;
    // WebCodecs 的 video 元素只承载 captureStream 视频轨道，音频仍来自独立 PCM 管线。
    this.audio.setDefaultPath('wasm');
    this.renderPlaceholder('idle');
    this.decoder = new DecoderWorkerClient(this.slotId, this.buildHandlers(), DecoderWorkerHub.instance());
  }

  private attachCanvasRender(canvas: HTMLCanvasElement): void {
    this.canvasWidth = canvas.width || canvas.clientWidth || 1;
    this.canvasHeight = canvas.height || canvas.clientHeight || 1;
    const gl2 = canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: false }) as WebGL2RenderingContext | null;
    if (gl2) {
      this.gl = gl2;
    } else {
      this.gl = canvas.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: false });
    }
    if (!this.gl) {
      throw new Error('WebCodecsRendererPipeline: failed to acquire WebGL context');
    }
    const gl = this.gl;
    const useV2 = gl instanceof WebGL2RenderingContext;
    const vs = compileShader(gl, gl.VERTEX_SHADER, useV2 ? VERTEX_SHADER_2 : VERTEX_SHADER_1);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, useV2 ? FRAGMENT_SHADER_2_BGRA : FRAGMENT_SHADER_1_BGRA);
    const program = gl.createProgram();
    if (!program) throw new Error('createProgram failed');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('program link failed');
    this.program = program;
    gl.useProgram(program);

    this.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 0, 1,
       1, -1, 1, 1,
      -1,  1, 0, 0,
      -1,  1, 0, 0,
       1, -1, 1, 1,
       1,  1, 1, 0,
    ]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(program, 'a_pos');
    const texLoc = gl.getAttribLocation(program, 'a_tex');
    const stride = 4 * 4;
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(texLoc);
    gl.vertexAttribPointer(texLoc, 2, gl.FLOAT, false, stride, 8);

    this.tex = gl.createTexture();
    if (!this.tex) throw new Error('createTexture failed');
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(program, 'u_tex'), 0);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
  }

  private attachVideoRender(video: HTMLVideoElement): void {
    // WebCodecs 的 VideoFrame → video 渲染采用 offscreen canvas + captureStream,
    // 兼容性最好,后续可替换为 VideoFrame 直接转绘 API(Chromium 实验特性)。
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('WebCodecsRendererPipeline: failed to acquire 2D context');
    this.streamCanvas = canvas;
    this.streamContext = ctx;
    const stream = (canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }).captureStream?.(60);
    if (!stream) {
      throw new Error('WebCodecsRendererPipeline: canvas.captureStream() unavailable');
    }
    this.captureStream = stream;
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
  }

  detach(): void {
    if (this.decoder) {
      this.decoder.terminate();
      this.decoder = null;
    }
    this.frameScheduler.clear();
    if (this.streamCanvas || this.streamContext || this.captureStream) {
      const v = this.target && this.target.kind === 'video' ? this.target.video : null;
      if (v) {
        v.srcObject = null;
        v.removeAttribute('src');
        try { v.load(); } catch { /* 忽略 */ }
      }
      if (this.captureStream) {
        for (const track of this.captureStream.getTracks()) track.stop();
      }
      this.captureStream = null;
      this.streamCanvas = null;
      this.streamContext = null;
    }
    this.destroyGL();
    this.target = null;
    this.audio.detachNativeMedia();
    this.audio.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    this.frameScheduler.dispose();
    this.removeAllListeners();
  }

  // ---------- 输入 ----------

  feedVideoConfig(config: VideoConfig): void {
    if (this.disposed) return;
    if (this.decoder) {
      this.decoder.configure(config, this.decoderMode, this.assets);
    }
    if (this.streamCanvas && config.codedWidth > 0 && config.codedHeight > 0) {
      this.streamCanvas.width = config.codedWidth;
      this.streamCanvas.height = config.codedHeight;
    }
  }

  feedVideoPacket(packet: VideoPacket): void {
    if (this.disposed) return;
    if (!this.decoder) {
      this.dropped++;
      return;
    }
    this.audio.setVideoClock(packet.pts);
    this.decoder.decode(packet);
  }

  feedAudioConfig(config: AudioConfig): void {
    if (this.disposed || !this.decoder) return;
    void this.configureAudio(config);
  }

  feedAudioPacket(packet: AudioPacket): void {
    if (this.disposed || !this.decoder) return;
    if (!this.audioReady) {
      this.pendingAudio.push(packet);
      if (this.pendingAudio.length > MAX_PENDING_AUDIO_PACKETS) this.pendingAudio.shift();
      return;
    }
    this.decoder.decodeAudio(packet);
  }

  resize(size: { w: number; h: number }): void {
    this.canvasWidth = Math.max(1, size.w);
    this.canvasHeight = Math.max(1, size.h);
    if (this.target && this.target.kind === 'canvas') {
      this.target.canvas.width = this.canvasWidth;
      this.target.canvas.height = this.canvasHeight;
    }
    if (this.target && this.target.kind === 'video') {
      this.target.video.style.width = `${this.canvasWidth}px`;
      this.target.video.style.height = `${this.canvasHeight}px`;
      this.applyObjectFit(this.target.video);
    }
    this.placeholder = null;
    this.renderPlaceholder('buffering');
  }

  setFitMode(mode: 'contain' | 'stretch'): void {
    this.fitMode = mode;
    if (this.target && this.target.kind === 'video') {
      this.applyObjectFit(this.target.video);
    }
  }

  renderPlaceholder(status: RenderStatus): void {
    if (this.streamCanvas && this.streamContext) {
      const fill = placeholderColor(status);
      if (this.placeholder?.fill === fill) return;
      this.placeholder = { fill };
      this.streamContext.fillStyle = fill;
      this.streamContext.fillRect(0, 0, this.streamCanvas.width, this.streamCanvas.height);
      return;
    }
    if (!this.gl) return;
    const fill = placeholderColor(status);
    if (this.placeholder?.fill === fill) return;
    this.placeholder = { fill };
    const gl = this.gl;
    const r = parseInt(fill.slice(1, 3), 16) / 255;
    const g = parseInt(fill.slice(3, 5), 16) / 255;
    const b = parseInt(fill.slice(5, 7), 16) / 255;
    gl.clearColor(r, g, b, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  getStats(): RenderPipelineStats {
    return { ...this.stats, dropped: this.dropped };
  }

  // ---------- 内部实现 ----------

  private destroyGL(): void {
    const gl = this.gl;
    if (!gl) return;
    if (this.tex) gl.deleteTexture(this.tex);
    if (this.buffer) gl.deleteBuffer(this.buffer);
    if (this.program) gl.deleteProgram(this.program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.gl = null;
    this.program = null;
    this.tex = null;
    this.buffer = null;
  }

  private async drawFrame(frame: VideoFrame): Promise<void> {
    if (this.streamCanvas && this.streamContext) {
      this.streamContext.drawImage(frame, 0, 0, this.streamCanvas.width, this.streamCanvas.height);
      return;
    }
    if (!this.gl || !this.target || this.target.kind !== 'canvas') {
      return;
    }
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    try {
      // texImage2D 直接接受 VideoFrame,Chromium / Firefox 均支持。
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    } catch {
      // 极少数驱动不支持 VideoFrame 直传,回退到 copyTo + BGRA 上传。
      try {
        const w = frame.codedWidth;
        const h = frame.codedHeight;
        const requiredSize = w * h * 4;
        if (!this.rgbaBuffer || this.rgbaBuffer.byteLength !== requiredSize
          || this.rgbaWidth !== w || this.rgbaHeight !== h) {
          this.rgbaBuffer = new Uint8Array(requiredSize);
          this.rgbaWidth = w;
          this.rgbaHeight = h;
        }
        const buf = this.rgbaBuffer;
        // 部分浏览器实现支持 format，但旧版 dom-webcodecs 类型未声明该字段。
        await frame.copyTo(buf, { format: 'RGBA' } as never);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      } catch {
        return;
      }
    }
    gl.viewport(0, 0, this.canvasWidth, this.canvasHeight);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  private applyObjectFit(v: HTMLVideoElement): void {
    v.style.objectFit = this.fitMode === 'stretch' ? 'fill' : 'contain';
  }

  // ---------- DecoderWorker 连接 ----------

  private buildHandlers(): DecoderWorkerHandlers {
    return {
      onConfigured: (backend) => {
        this.stats.backend = backend as RenderPipelineStats['backend'];
        this.emit('configured', { backend: backend as RenderPipelineStats['backend'] });
      },
      onFrame: (frame) => {
        this.audio.setVideoClock(frame.timestamp / 1000);
        this.frameScheduler.enqueue(frame);
      },
      onAudio: (frame) => this.audio.enqueue(frame),
      onStats: (info) => {
        this.stats.fps = info.fps;
        this.dropped = info.dropped;
      },
      onError: (err) => {
        if (err.code.startsWith('AUDIO_')) {
          const code = ErrorCode.WS_FLV_DECODE_ERROR;
          const severity = classifyError(code);
          this.emit('error', { code, severity, fatal: false, message: err.message, detail: { originalCode: err.code } });
          return;
        }
        // 将解码器自由格式的 `code` 字符串桥接为结构化的 ErrorCode 枚举。
        // 无法识别的值回退为 WS_FLV_DECODE_ERROR（语义最接近）。
        const code = mapDecoderErrorCode(err.code);
        const detail = { originalCode: err.code };
        const severity = classifyError(code);
        this.emit('state', { status: 'error' as RenderStatus, error: { code, severity, message: err.message, detail } });
        this.emit('error', { code, severity, fatal: err.fatal, message: err.message, detail });
      },
    };
  }

  private async configureAudio(config: AudioConfig): Promise<void> {
    const generation = ++this.audioGeneration;
    this.audioReady = false;
    const outputSampleRate = await this.audio.configure(config);
    if (this.disposed || generation !== this.audioGeneration || !this.decoder) return;
    if (this.audio.currentPath !== 'wasm') {
      this.audioReady = true;
      this.pendingAudio = [];
      return;
    }
    this.decoder.configureAudio(config, outputSampleRate, this.assets);
    this.audioReady = true;
    const queued = this.pendingAudio;
    this.pendingAudio = [];
    for (const packet of queued) this.decoder.decodeAudio(packet);
  }
}

/** 尽力将解码器报告的字符串错误码映射为 ErrorCode 枚举(已在 utils/pipeline-utils 中共享实现) */

function compileShader(gl: WebGL2RenderingContext | WebGLRenderingContext, type: number, source: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('compileShader failed');
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? '';
    gl.deleteShader(sh);
    throw new Error(`compileShader failed: ${log}`);
  }
  return sh;
}

/** 占位背景色已迁至 utils/pipeline-utils 中的 placeholderColor() */
