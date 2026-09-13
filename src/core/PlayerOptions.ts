/**
 * PlayerOptions:实例化 Player 的全部可配置字段。
 *
 * 设计目标:与 jessibuca 兼容的主字段(useMSE / useWCS / wcsUseVideoRender / isLive /
 * videoBuffer / heartbeat / timeout / showBandwidth / rotate / debug)加上本包扩展字段
 * (decoderMode、loadingText、controls、watermark、keyboard 等)。
 *
 * 字段说明:
 * - container:必填,接受 CSS selector 字符串或 HTMLElement(jessibuca 也强制要求)。
 * - useMSE/useWCS:用于协议选择,均映射到 RenderBackend(auto 探测链路)。
 * - wcsUseVideoRender:true 时 WebCodecs 后端输出走 <video> 元素,代替 canvas。
 * - decoder:wasm-ffmpeg 后端的 decoderUrl/wasmUrl。
 * - source:可选,初始播放源;也可用 `player.play(url)` 后续切换。
 * - controls:控制条 UI 开关(默认 true)。
 * - hasAudio/muted/volume/initialVolume:音频控制。
 * - watermark:启动时显示的水印(可后续 setWatermark 改写)。
 * - keyboard:true 时绑定空格/m/f/方向键快捷键(默认 true)。
 *
 * 共享的 Transport/Decoder Worker 由 Player 内部经 TransportWorkerHub.instance() /
 * DecoderWorkerHub.instance() 获取,N 个 Player 实例共享 1 个 Worker 资源开销。
 */

import type { SourceOptions } from '../shared/protocol';
import type { DecoderMode } from '../decoder/IDecoder';
import type { VideoFitMode } from '../core/wall-types';
import type { AudioMode } from '../audio/types';

export type PlayerContainer = string | HTMLElement;

export interface PlayerWatermarkOptions {
  text?: string;
  url?: string;            // 远程图片(可选,优先级高于 text)
  fontSize?: number;       // px
  color?: string;          // 默认 rgba(255,255,255,0.7)
  alpha?: number;          // 0..1
  posx?: number;           // 0..1,默认 0.02
  posy?: number;           // 0..1,默认 0.96
  /** ms;>0 时开启文字定时刷新(播报时间等) */
  intervalMs?: number;
  /** 自定义文本生成器,intervalMs>0 时使用 */
  textGenerator?: () => string;
}

/**
 * jessibuca 兼容字段 + 本包扩展字段的并集。
 * 字段尽量保持 jessibuca 的命名风格(useMSE / useWCS 等),但兼容本包的原生命名(decoderBackend)。
 */
export interface PlayerOptions {
  // ---------- 容器 / 形态 ----------
  container: PlayerContainer;
  /** 视频窗口宽;不传则跟随容器。 */
  width?: number;
  /** 视频窗口高;不传则跟随容器。 */
  height?: number;
  /** 视频适配模式;默认 'contain'。 */
  fitMode?: VideoFitMode;

  // ---------- 协议 / 后端选择(jessibuca-compat)----------
  /**
   * 是否启用 MSE(mpegts.js)后端。等价于 `decoderBackend === 'mse'`。
   * 与 `useWCS` 同时为 true 时退化为 'auto',按 MSE → WebCodecs HW → ... 探测。
   */
  useMSE?: boolean;
  /** 是否启用 WebCodecs(WCS)后端。等价于 `decoderBackend === 'webcodecs-hw' | 'webcodecs-sw'`。 */
  useWCS?: boolean;
  /** WebCodecs 内部 'auto' | 'hardware' | 'software';默认 'auto'。 */
  decoderMode?: DecoderMode;
  /** 强制覆盖 jessibuca 字段组合出的后端选择;优先级最高。 */
  decoderBackend?: 'mse' | 'webrtc' | 'wasm-ffmpeg' | 'webcodecs-hw' | 'webcodecs-sw' | 'auto';
  /** WebCodecs 专用:把 VideoFrame 推给 <video>(jessibuca `wcsUseVideoRender`)。 */
  wcsUseVideoRender?: boolean;

  // ---------- 媒体行为 ----------
  /** 是否按直播模式配置 MSE 后端。默认 true。 */
  isLive?: boolean;
  /** MSE 直播延迟目标(秒);默认 0.2。 */
  videoBuffer?: number;
  /** 注入初始播放源;若提供,Player 构造后立即调用 play()。 */
  source?: SourceOptions | string;
  /** 自动播放(很多浏览器会拦截自动播放有声音的视频)。默认 false(用户须手动 play)。 */
  autoplay?: boolean;
  /** 初始静音;默认 true(jessibuca 默认静音)。 */
  muted?: boolean;
  /** 初始音量 0..1;默认 1。 */
  volume?: number;
  /** 音频路径：auto 按管线选择，native/wasm/disabled 可显式覆盖。 */
  audioMode?: AudioMode;

  // ---------- 心跳 / 超时 ----------
  /** 心跳间隔(ms);0 表示禁用。默认 2000。 */
  heartbeat?: number;
  /** 心跳超时(ms);超时后切换为 no-signal。默认 5000。 */
  timeout?: number;
  /** 顶部叠加一段小字显示带宽/fps;默认 false(避免覆盖 jessibuca 默认 UI)。 */
  showBandwidth?: boolean;

  // ---------- 旋转 / 缩放 ----------
  /** 视频旋转角度(0/90/180/270);默认 0。 */
  rotate?: number;
  /** 视频缩放(1 表示原始;1.5 表示放大 1.5 倍)。默认 1。 */
  scale?: number;

  // ---------- UI 控制条 ----------
  /** 是否显示控制条;默认 true。 */
  controls?: boolean;
  /** 是否自动隐藏控制条(mouseout 后);默认 true(>0 时才隐藏)。 */
  autoHideControls?: boolean;
  /** 鼠标离开多少毫秒后自动隐藏控制条;默认 2500。 */
  controlAutoHideDelayMs?: number;
  /** 启动时叠加的 logo;false 时不显示。默认 false。 */
  showLogo?: boolean;
  /** 自定义 logo URL;为空时不显示 logo。 */
  logoUrl?: string;

  // ---------- 加载 / 缓冲 / 错误 文案 ----------
  /** 加载中旋转文字;默认 '加载中' / 'Loading...'。 */
  loadingText?: string;
  /** 自定义错误文案生成器;返回 null 时显示默认结构化错误文本。 */
  errorFormatter?: (err: { code: string; message: string }) => string | null;

  // ---------- 解码器资源 ----------
  /** wasm-ffmpeg 后端的 decoder.js / decoder.wasm 路径。 */
  decoder?: {
    decoderUrl?: string;
    wasmUrl?: string;
  };

  // ---------- 水印 ----------
  watermark?: PlayerWatermarkOptions;

  // ---------- 行为开关 ----------
  /** 绑定键盘快捷键(空格/m/f/方向键);默认 true。 */
  keyboard?: boolean;
  /** 调试日志;默认 false。 */
  debug?: boolean;
  /** CSS z-index;默认 100。 */
  zIndex?: number;
}

/**
 * Player 与 MonitorSlot 之间的"内部规范化"形态:
 * - PlayerOptions 各种 jessibuca 命名(useMSE/useWCS)被翻译为 decoderBackend。
 * - decoderMode 也整理。
 * 这个对象可以直接喂给 MonitorSlot。
 */
export interface ResolvedPlayerCoreOptions {
  container: HTMLElement;
  width: number;
  height: number;
  fitMode: VideoFitMode;
  decoderBackend: NonNullable<PlayerOptions['decoderBackend']>;
  decoderMode: DecoderMode;
  useVideoRender: boolean;
  isLive: boolean;
  videoBuffer: number;
  heartbeat: number;
  timeout: number;
  showBandwidth: boolean;
  rotate: number;
  scale: number;
  controls: boolean;
  autoHideControls: boolean;
  controlAutoHideDelayMs: number;
  showLogo: boolean;
  logoUrl: string;
  loadingText: string;
  muted: boolean;
  volume: number;
  audioMode: AudioMode;
  keyboard: boolean;
  debug: boolean;
  zIndex: number;
  errorFormatter?: PlayerOptions['errorFormatter'];
  decoder?: NonNullable<PlayerOptions['decoder']>;
  source?: SourceOptions;
}

/** 解析 container 选择器或 HTMLElement,返回已绑定的根 div。 */
export function resolveContainer(container: PlayerContainer, zIndex: number): HTMLElement {
  if (typeof container === 'string') {
    const el = document.querySelector(container);
    if (!(el instanceof HTMLElement)) {
      throw new Error(`Player: container selector "${container}" did not match any element`);
    }
    return wrapRoot(el, zIndex);
  }
  if (!(container instanceof HTMLElement)) {
    throw new Error('Player: container must be a CSS selector string or HTMLElement');
  }
  return wrapRoot(container, zIndex);
}

function wrapRoot(el: HTMLElement, zIndex: number): HTMLElement {
  // 允许复用已绑定的容器:若已带 [data-hq-player-root] 标记,直接返回。
  if (el.dataset['hqPlayerRoot'] === '1') return el;
  // 找到或创建一个 root <div class="hq-player"> 包在外部,保留挂载点。
  let root: HTMLElement;
  if (el.children.length === 0 && el.tagName !== 'DIV') {
    root = el;
  } else {
    root = document.createElement('div');
    // 记录由播放器创建的包装节点。destroy() 时必须移除它，否则在同一宿主中
    // 重新创建 Player 会不断追加 100% 高度的旧节点，新画面最终被宿主裁掉。
    root.dataset['hqPlayerOwned'] = '1';
    el.appendChild(root);
  }
  root.dataset['hqPlayerRoot'] = '1';
  root.classList.add('hq-player');
  root.style.position = 'relative';
  root.style.width = '100%';
  root.style.height = '100%';
  root.style.zIndex = String(zIndex);
  root.style.overflow = 'hidden';
  root.style.background = '#000';
  return root;
}

/**
 * 把 jessibuca 兼容的 useMSE/useWCS/decoderBackend 字段归一为最终的 RenderBackend。
 * 优先级:显式 decoderBackend > (useMSE,useWCS) > 默认 'auto'。
 */
export function resolveDecoderBackend(opts: PlayerOptions): NonNullable<PlayerOptions['decoderBackend']> {
  if (opts.decoderBackend && opts.decoderBackend !== 'auto') return opts.decoderBackend;
  const useMSE = opts.useMSE !== false;       // jessibuca 默认 true
  const useWCS = opts.useWCS !== false;       // jessibuca 默认 true
  if (useMSE && useWCS) return 'auto';
  if (useMSE) return 'mse';
  if (useWCS) return 'webcodecs-hw';
  return 'wasm-ffmpeg';
}
