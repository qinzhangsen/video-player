/**
 * WASM 渲染管线。
 *
 * 流程:transport.worker 解复用 → VideoPacket 转发到 DecoderWorkerHub →
 * DecoderWorker 中的 WasmDecoder 解码出 I420 VideoFrame →
 * 上传到 canvas(WebGL2 I420→RGB shader,UNPACK_ALIGNMENT=1 避免 540x960 等 U/V 宽度不能
 * 4 字节对齐时的绿屏 —— 参考 jessibuca openWebglAlignment)。
 *
 * 设计要点:
 * - 每个 slot 用一个 slotId 注册到共享 DecoderWorkerHub;hub 持有唯一 Worker 实例。
 * - I420 上传使用 LUMINANCE + UNSIGNED_BYTE 三平面,兼容所有 WebGL2/WebGL1 浏览器,
 *   避免 I420 packed 扩展带来的兼容性问题。
 * - placeholder 维持单一颜色填充,resize 时保持最后一帧(由 drawLastFrame 重画 placeholder)。
 */

import type { AudioConfig, AudioPacket, VideoConfig, VideoPacket } from '../shared/media';
import { DecoderWorkerClient, type DecoderWorkerHandlers } from '../core/DecoderWorkerClient';
import { DecoderWorkerHub } from '../core/DecoderWorkerHub';
import type { DecoderAssetOptions } from '../shared/protocol';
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

const FRAGMENT_SHADER_2 = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_y;
uniform sampler2D u_u;
uniform sampler2D u_v;
void main() {
  float y = texture(u_y, v_uv).r;
  float u = texture(u_u, v_uv).r - 0.5;
  float v = texture(u_v, v_uv).r - 0.5;
  // BT.601 limited range(与 FFmpeg 默认输出一致)
  float r = y + 1.402 * v;
  float g = y - 0.344136 * u - 0.714136 * v;
  float b = y + 1.772 * u;
  outColor = vec4(clamp(r, 0.0, 1.0), clamp(g, 0.0, 1.0), clamp(b, 0.0, 1.0), 1.0);
}`;

const VERTEX_SHADER_1 = `
attribute vec2 a_pos;
attribute vec2 a_tex;
varying vec2 v_uv;
void main() {
  v_uv = a_tex;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAGMENT_SHADER_1 = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_y;
uniform sampler2D u_u;
uniform sampler2D u_v;
void main() {
  float y = texture2D(u_y, v_uv).r;
  float u = texture2D(u_u, v_uv).r - 0.5;
  float v = texture2D(u_v, v_uv).r - 0.5;
  float r = y + 1.402 * v;
  float g = y - 0.344136 * u - 0.714136 * v;
  float b = y + 1.772 * u;
  gl_FragColor = vec4(clamp(r, 0.0, 1.0), clamp(g, 0.0, 1.0), clamp(b, 0.0, 1.0), 1.0);
}`;

interface PlaceholderState { fill: string }

export class WasmRendererPipeline extends RenderPipelineEmitter implements RenderPipeline {
  readonly backend = 'wasm-ffmpeg' as const;

  private target: RenderTarget | null = null;
  private readonly slotId: string;
  private readonly assets: DecoderAssetOptions;
  private readonly audio: AudioEngine;
  private decoder: DecoderWorkerClient | null = null;
  private audioReady = false;
  private audioGeneration = 0;
  private pendingAudio: AudioPacket[] = [];

  private gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private yTex: WebGLTexture | null = null;
  private uTex: WebGLTexture | null = null;
  private vTex: WebGLTexture | null = null;
  private buffer: WebGLBuffer | null = null;
  private i420Buffer: Uint8Array | null = null;
  private i420Width = 0;
  private i420Height = 0;
  private readonly frameScheduler: LatestFrameScheduler;

  private canvasWidth = 1;
  private canvasHeight = 1;
  private placeholder: PlaceholderState | null = null;

  private dropped = 0;
  private stats: RenderPipelineStats = {
    backend: 'wasm-ffmpeg',
    fps: 0,
    dropped: 0,
  };

  private disposed = false;

  constructor(slotId: string, assets: DecoderAssetOptions = {}, audio = new AudioEngine()) {
    super();
    this.slotId = slotId;
    this.assets = assets;
    this.audio = audio;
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
    if (this.disposed) throw new Error('WasmRendererPipeline: disposed');
    if (target.kind !== 'canvas') {
      throw new Error('WasmRendererPipeline only supports target.kind === "canvas"');
    }
    this.target = target;
    this.audio.setDefaultPath('wasm');
    this.initGL(target.canvas);
    this.canvasWidth = target.canvas.width || target.canvas.clientWidth || 1;
    this.canvasHeight = target.canvas.height || target.canvas.clientHeight || 1;
    this.renderPlaceholder('idle');
    this.decoder = new DecoderWorkerClient(this.slotId, this.buildHandlers(), DecoderWorkerHub.instance());
  }

  detach(): void {
    if (this.decoder) {
      this.decoder.terminate();
      this.decoder = null;
    }
    this.target = null;
    this.frameScheduler.clear();
    this.audio.reset();
    this.destroyGL();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    this.frameScheduler.dispose();
    this.removeAllListeners();
  }

  /**
   * 软暂停：通过 DecoderWorkerClient.flush() 让 worker 清空待解码队列,管线本身
   * 保持挂载、可被 resume() 唤醒;MpegtsRendererPipeline.pause() / WebCodecsRendererPipeline.pause()
   * 同样思想,这里补齐以避免 MonitorSlot.pause() 在三个后端上行为不一致。
   */
  pause(): void {
    if (this.disposed || !this.decoder) return;
    try {
      this.decoder.flush();
      this.emit('state', { status: 'paused' as RenderStatus });
    } catch {
      // pause 是软操作,worker 已经在重置等异常态时也允许继续走后续路径
    }
  }

  /**
   * 软恢复:通知 DecoderWorker 恢复解码,WASM 解码不像 MSE 有固定缓冲,这里仅恢复
   * heartbeat + 监听;MonitorSlot.resume() 必要时也会重新 attach/load。
   */
  async resume(): Promise<void> {
    // WASM 解码器无独立暂停状态,decoder.flush() 已清队列,下一帧自动恢复解码。
    // 保留 Promise<void> 签名以满足 RenderPipeline 接口。
  }

  /**
   * 硬销毁(decode worker 端)。MonitorSlot 仅在 destroy()/dispose() 调用,
   * pause() 不会触发;此处仅 forward 给 decoder 客户端,本类自己仍由 dispose() 管。
   */
  unload(): void {
    // WASM 管线无独立的 unload 语义;资源由 dispose() 统一清理。
  }

  // ---------- 输入 ----------

  feedVideoConfig(config: VideoConfig): void {
    if (this.disposed) return;
    if (this.decoder) {
      this.decoder.configure(config, 'software', this.assets);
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
    // 视口变更后重新绘制(若曾有画面则保留占位色,实际帧由下一帧 drawFrame 重画)
    this.placeholder = null;
    this.renderPlaceholder('buffering');
  }

  setFitMode(_mode: 'contain' | 'stretch'): void {
    // canvas 模式下画面由 canvas 尺寸 + 浏览器 CSS 决定,fitMode 只对 video 元素生效。
    // 保留实现以满足 RenderPipeline 接口,但当前后端无操作。
  }

  renderPlaceholder(status: RenderStatus): void {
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

  // ---------- WebGL 初始化 ----------

  private initGL(canvas: HTMLCanvasElement): void {
    const gl2 = canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: false }) as WebGL2RenderingContext | null;
    if (gl2) {
      this.gl = gl2;
    } else {
      this.gl = canvas.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: false });
    }
    if (!this.gl) {
      throw new Error('WasmRendererPipeline: failed to acquire WebGL context');
    }
    const gl = this.gl;
    const useV2 = gl instanceof WebGL2RenderingContext;
    const vsSource = useV2 ? VERTEX_SHADER_2 : VERTEX_SHADER_1;
    const fsSource = useV2 ? FRAGMENT_SHADER_2 : FRAGMENT_SHADER_1;

    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
    const program = gl.createProgram();
    if (!program) throw new Error('WasmRendererPipeline: failed to create GL program');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('WasmRendererPipeline: program link failed');
    }
    this.program = program;
    gl.useProgram(program);

    this.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    const vertices = new Float32Array([
      -1, -1, 0, 1,
       1, -1, 1, 1,
      -1,  1, 0, 0,
      -1,  1, 0, 0,
       1, -1, 1, 1,
       1,  1, 1, 0,
    ]);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(program, 'a_pos');
    const texLoc = gl.getAttribLocation(program, 'a_tex');
    const stride = 4 * 4;
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(texLoc);
    gl.vertexAttribPointer(texLoc, 2, gl.FLOAT, false, stride, 8);

    this.yTex = createLuminanceTexture(gl);
    this.uTex = createLuminanceTexture(gl);
    this.vTex = createLuminanceTexture(gl);

    gl.uniform1i(gl.getUniformLocation(program, 'u_y'), 0);
    gl.uniform1i(gl.getUniformLocation(program, 'u_u'), 1);
    gl.uniform1i(gl.getUniformLocation(program, 'u_v'), 2);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
  }

  private destroyGL(): void {
    const gl = this.gl;
    if (!gl) return;
    if (this.yTex) gl.deleteTexture(this.yTex);
    if (this.uTex) gl.deleteTexture(this.uTex);
    if (this.vTex) gl.deleteTexture(this.vTex);
    if (this.buffer) gl.deleteBuffer(this.buffer);
    if (this.program) gl.deleteProgram(this.program);
    const ext = gl.getExtension('WEBGL_lose_context');
    ext?.loseContext();
    this.gl = null;
    this.program = null;
    this.yTex = this.uTex = this.vTex = null;
    this.buffer = null;
  }

  private async drawFrame(frame: VideoFrame): Promise<void> {
    if (!this.gl || !this.target) {
      return;
    }
    const gl = this.gl;
    const w = frame.codedWidth;
    const h = frame.codedHeight;
    if (w <= 0 || h <= 0) {
      return;
    }

    // WebCodecs VideoFrame.copyTo 的规则:
    //   - 显式 format 只能传 RGBA/RGBX/BGRA/BGRX 这几个 RGB 系列;
    //   - 传 I420 / NV12 / I422 / I444 这类 YUV 格式会直接抛 NotSupportedError
    //     （copyTo() 不支持显式复制到非 RGB 格式）。
    //   - 不传 format 时,copyTo 使用 VideoFrame 自身的像素格式(本路径下由 WasmDecoder
    //     new VideoFrame(..., { format: 'I420' }) 创建,天然就是 I420 平面布局)。
    // 旧的写法传了 format: 'I420',导致 copyTo 抛错 → Y 平面没拷完或整帧没拷完 →
    // U/V 全 0,shader 把 Y≈0.5 当成纯绿 → 解码绿屏。修法是去掉 format。
    const fmt = frame.format;
    if (fmt !== 'I420' && fmt !== 'I420A') {
      // 理论上不该发生:WasmDecoder 永远是 I420。这里兜底防 NV12 / I422 出现。
      console.warn(
        `[${this.slotId}] WasmRendererPipeline.drawFrame: unexpected VideoFrame.format="${fmt ?? '<null>'}", expected I420`,
      );
      this.dropped++;
      frame.close();
      return;
    }

    const uvW = (w + 1) >> 1;
    const uvH = (h + 1) >> 1;
    const ySize = w * h;
    const uvSize = uvW * uvH;

    const requiredSize = ySize + uvSize * 2;
    if (!this.i420Buffer || this.i420Buffer.byteLength !== requiredSize
      || this.i420Width !== w || this.i420Height !== h) {
      this.i420Buffer = new Uint8Array(requiredSize);
      this.i420Width = w;
      this.i420Height = h;
    }
    const buf = this.i420Buffer;
    await frame.copyTo(buf, {
      // 故意不传 format:让 VideoFrame 用自身像素格式(I420)。
      layout: [
        { offset: 0, stride: w },
        { offset: ySize, stride: uvW },
        { offset: ySize + uvSize, stride: uvW },
      ],
    });

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, this.yTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, w, h, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, buf.subarray(0, ySize));

    gl.bindTexture(gl.TEXTURE_2D, this.uTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, uvW, uvH, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, buf.subarray(ySize, ySize + uvSize));

    gl.bindTexture(gl.TEXTURE_2D, this.vTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, uvW, uvH, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, buf.subarray(ySize + uvSize, ySize + uvSize * 2));

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.yTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.uTex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.vTex);

    gl.viewport(0, 0, this.canvasWidth, this.canvasHeight);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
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
  if (!sh) throw new Error('compileShader: createShader failed');
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? '';
    gl.deleteShader(sh);
    throw new Error(`compileShader failed: ${log}`);
  }
  return sh;
}

function createLuminanceTexture(gl: WebGL2RenderingContext | WebGLRenderingContext): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('createTexture failed');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

/** 占位背景色已迁至 utils/pipeline-utils 中的 placeholderColor() */
