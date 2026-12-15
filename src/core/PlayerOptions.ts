/**
 * PlayerOptions:实例化 Player 的全部可配置字段。
 *
 * 设计目标:提供当前实际支持的播放器字段(wcsUseVideoRender / isLive /
 * videoBuffer / heartbeat / timeout / rotate / debug)加上本包扩展字段
 * (decoderMode、muted、volume、audioMode 等)。
 *
 * 字段说明:
 * - container:必填,接受 CSS selector 字符串或 HTMLElement(jessibuca 也强制要求)。
 * - wcsUseVideoRender:true 时 WebCodecs 后端输出走 <video> 元素,代替 canvas。
 * - decoder:wasm-ffmpeg 后端的 decoderUrl/wasmUrl。
 * - source:可选,初始播放源;也可用 `player.play(url)` 后续切换。
 *
 * 共享的 Transport/Decoder Worker 由 Player 内部经 TransportWorkerHub.instance() /
 * DecoderWorkerHub.instance() 获取,N 个 Player 实例共享 1 个 Worker 资源开销。
 */

import type { SourceOptions } from '../shared/protocol';
import type { DecoderMode } from '../decoder/IDecoder';
import type { AudioMode } from '../audio/types';

export type PlayerContainer = string | HTMLElement;

/**
 * MSE 后端的直播缓冲/低延迟策略。
 *
 * 字段直接对应 `@hq-video/mse-player` 的 PlayerConfig；不传时保持
 * MseRendererPipeline 原有行为，避免升级后行为突变。多路监控墙建议显式设置
 * `autoCleanupMaxBackwardDuration` / `autoCleanupMinBackwardDuration`
 * 与 `liveSync`，否则 SourceBuffer 会保留较长的历史缓冲。
 */
export interface MsePlaybackOptions {
  /** 是否自动清理 SourceBuffer 的历史数据；默认 true。 */
  autoCleanupSourceBuffer?: boolean;
  /** 触发清理的历史缓冲上限（秒）；默认 180。 */
  autoCleanupMaxBackwardDuration?: number;
  /** 清理后保留的历史缓冲（秒）；默认 120。 */
  autoCleanupMinBackwardDuration?: number;
  /** 是否通过轻微提高 playbackRate 追赶直播延迟；默认 false。 */
  liveSync?: boolean;
  /** 超过该延迟（秒）开始追赶；默认 1.2。 */
  liveSyncMaxLatency?: number;
  /** 追赶目标延迟（秒）；默认 0.8。 */
  liveSyncTargetLatency?: number;
  /** 追赶时的播放倍率；默认 1.2。 */
  liveSyncPlaybackRate?: number;
  /** 是否通过直接 seek 追赶直播延迟；默认 false，可能跳到非关键帧。 */
  liveBufferLatencyChasing?: boolean;
  /** 直接 seek 时允许的最大延迟（秒）；默认取 videoBuffer。 */
  liveBufferLatencyMaxLatency?: number;
  /** 直接 seek 后距离直播边缘的保留时间（秒）；默认取 videoBuffer / 2。 */
  liveBufferLatencyMinRemain?: number;
  /** IO stash 初始大小（KB）；不传时保持原有默认值。 */
  stashInitialSize?: number;
  /**
   * 是否启用 IO stash 缓冲。默认 true；stash 会把 WebSocket 消息攒到阈值后成批送入
   * 解码管线，低码率流可能因此出现数秒级批量派发，排查卡顿时可置为 false 逐消息送入。
   */
  enableStashBuffer?: boolean;
  /**
   * 是否把 SourceBuffer 写入也放到 Dedicated Worker（依赖 MediaSourceHandle，Chrome 107+）。
   * 上游 mpegts.js 默认 false，本库此前硬编码 true；默认值保持 true，
   * 排查"花屏/卡死"时可显式置为 false 走主线程 MSE 做对照。
   */
  enableWorkerForMSE?: boolean;
}

/**
 * 公共配置只包含当前实际实现的字段；内部归一化类型为 ResolvedPlayerCoreOptions。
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
  /** 是否主动追赶 MSE 直播延迟；默认 false，避免跳到非关键帧造成花屏。 */
  liveBufferLatencyChasing?: boolean;
  /** MSE 后端的直播缓冲/低延迟策略；不传时保持原有默认值。 */
  mse?: MsePlaybackOptions;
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
  // ---------- 旋转 / 缩放 ----------
  /** 视频旋转角度(0/90/180/270);默认 0。 */
  rotate?: number;
  /** 视频缩放(1 表示原始;1.5 表示放大 1.5 倍)。默认 1。 */
  scale?: number;

  // ---------- 解码器资源 ----------
  /** wasm-ffmpeg 后端的 decoder.js / decoder.wasm 路径。 */
  decoder?: {
    decoderUrl?: string;
    wasmUrl?: string;
  };

  // ---------- 调试 ----------
  /** 调试日志;默认 false。 */
  debug?: boolean;
  /** CSS z-index;默认 100。 */
  zIndex?: number;
}

/**
 * 充模式:contain 留黑边 / stretch 撑满
 */
export type VideoFitMode = 'contain' | 'stretch';

/**
 * Player 与 PlaybackEngine 之间的"内部规范化"形态:
 * - 填充默认值并统一内部字段。
 * 这个对象可以直接喂给 PlaybackEngine。
 */
export interface ResolvedPlayerCoreOptions {
  width: number;
  height: number;
  fitMode: VideoFitMode;
  decoderBackend: NonNullable<PlayerOptions['decoderBackend']>;
  decoderMode: DecoderMode;
  useVideoRender: boolean;
  isLive: boolean;
  videoBuffer: number;
  liveBufferLatencyChasing: boolean;
  mse: MsePlaybackOptions;
  audioMode: AudioMode;
  debug: boolean;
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
 * 优先级:显式 decoderBackend 默认 'auto'。
 */
export function resolveDecoderBackend(opts: PlayerOptions): NonNullable<PlayerOptions['decoderBackend']> {
  return opts.decoderBackend ?? 'auto';
}
