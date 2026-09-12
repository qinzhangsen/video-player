/**
 * hqVideoPlayer (兼容 shim):把 0.3.0 之前"静态类"风格的调用翻译成新的 Player 实例。
 *
 * 历史:
 * - 0.1.x / 0.2.x 的 API 是 `hqVideoPlayer.bindVideoChannel(...)` + `hqVideoPlayer.connect()` /
 *   `pause()` 等全局槽位管理。
 * - 0.3.0 起,推荐使用 `new Player(...)` + `player.play(url)`;每个 Player 独立生命周期。
 *
 * shim 行为:
 * - `hqVideoPlayer.create(opts)` 返回一个新 Player 实例(主路径迁移入口);该方法不保留注册表。
 * - 旧 API:
 *     `bindVideoChannel / bindCanvasChannel / connect / pause / resume / clear /
 *      setFitMode / configure / getSlot / getSlotIds / slotCount`
 *     仍然在底层维护一个 `Map<slotId, Player>` 注册表,逐个转发到 Player 实例方法。
 *     这些方法被标记为 `@deprecated`,但保持工作以便现存调用方平滑迁移。
 *
 * 设计动机:
 * - demo.html / main.ts 的旧代码仍能工作,无需一次性全量重写。
 * - PR diff 控制:保留 = 0 PR 风险,删除 = 必然破坏老客户。
 */

import { MonitorSlot } from './MonitorSlot';
import { Player } from './Player';
import type { SourceOptions, DecoderAssetOptions } from '../shared/protocol';
import type { DecoderMode } from '../decoder/IDecoder';
import type { VideoFitMode } from './wall-types';
import type { RenderBackend } from '../renderer/types';
import type { PlayerOptions } from './PlayerOptions';
import { TransportWorkerHub } from './TransportWorkerHub';
import { resolveContainer } from './PlayerOptions';
import { DecoderWorkerHub } from './DecoderWorkerHub';

/** 兼容 hqVideoPlayer.configure 的可选字段 */
export interface hqVideoPlayerOptions {
  decoderMode?: DecoderMode;
  decoderBackend?: RenderBackend | 'auto';
  autoStart?: boolean;
  fitMode?: VideoFitMode;
  decoder?: DecoderAssetOptions;
}

/** 注册表(由旧 API 共享):slotId → Player */
const playerRegistry = new Map<string, Player>();
const transportHub = TransportWorkerHub.instance();
let globalFitMode: VideoFitMode = 'contain';
let globalDecoderMode: DecoderMode = 'auto';
let globalDecoderBackend: RenderBackend | 'auto' = 'auto';
let globalDecoderAssets: DecoderAssetOptions = {};
let globalAutoStart = true;

export class hqVideoPlayer {
  private constructor() { /* static only */ }

  /**
   * 主路径迁移入口:返回一个新的 Player 实例。
   * 建议在 0.3.0+ 的新代码里直接用 `new Player(opts)`。
   */
  static create(opts: PlayerOptions): Player {
    return new Player(opts);
  }

  /**
   * 旧 API:把 <video> 绑到一个内部槽位。
   * @deprecated 推荐使用 `new Player({ container, source })` + `player.play(url)`。
   *             本方法内部仍可工作,但 path 不再是"全局注册",而是"创建独立 Player"。
   */
  static bindVideoChannel(
    video: HTMLVideoElement,
    source: SourceOptions,
    options?: {
      slotId?: string;
      decoderMode?: DecoderMode;
      decoderBackend?: RenderBackend | 'auto';
      useVideoRender?: boolean;
      fitMode?: VideoFitMode;
      decoderAssets?: DecoderAssetOptions;
    },
  ): MonitorSlot {
    const slotId = options?.slotId ?? `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const existing = playerRegistry.get(slotId);
    if (existing) {
      existing.destroy();
      playerRegistry.delete(slotId);
    }
    const host = document.createElement('div');
    host.style.position = 'absolute';
    host.style.inset = '0';
    host.style.display = 'none'; // 旧 API 路径不主动展示容器。
    let root: HTMLElement = host;
    try {
      root = resolveContainer(host, 1);
    } catch {
      // resolveContainer 内部已校验。
    }
    // video 元素挂到 root 内。
    root.appendChild(video);
    const useVideoRender = Boolean(options?.useVideoRender)
      || (options?.decoderBackend === 'webcodecs-hw' || options?.decoderBackend === 'webcodecs-sw');
    const player = new Player({
      container: root,
      source,
      decoderBackend: options?.decoderBackend && options.decoderBackend !== 'auto'
        ? options.decoderBackend
        : (options?.decoderBackend ?? globalDecoderBackend),
      decoderMode: options?.decoderMode ?? globalDecoderMode,
      wcsUseVideoRender: useVideoRender,
      fitMode: options?.fitMode ?? globalFitMode,
      controls: false,
      autoplay: globalAutoStart,
      decoder: options?.decoderAssets ?? globalDecoderAssets,
      keyboard: false,
    });
    playerRegistry.set(slotId, player);
    return player.slot;
  }

  /**
   * 旧 API:把 <canvas> 绑到一个内部槽位。
   * @deprecated 推荐使用 `new Player({ container, source, wcsUseVideoRender: false })`。
   */
  static bindCanvasChannel(
    canvas: HTMLCanvasElement,
    source: SourceOptions,
    options?: {
      slotId?: string;
      decoderMode?: DecoderMode;
      decoderBackend?: RenderBackend | 'auto';
      fitMode?: VideoFitMode;
      decoderAssets?: DecoderAssetOptions;
    },
  ): MonitorSlot {
    const slotId = options?.slotId ?? `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const existing = playerRegistry.get(slotId);
    if (existing) {
      existing.destroy();
      playerRegistry.delete(slotId);
    }
    const host = document.createElement('div');
    host.style.position = 'absolute';
    host.style.inset = '0';
    host.style.display = 'none';
    let root: HTMLElement = host;
    try { root = resolveContainer(host, 1); } catch { /* ignore */ }
    root.appendChild(canvas);
    const player = new Player({
      container: root,
      source,
      decoderBackend: (options?.decoderBackend && options.decoderBackend !== 'auto')
        ? options.decoderBackend
        : (options?.decoderBackend ?? globalDecoderBackend),
      decoderMode: options?.decoderMode ?? globalDecoderMode,
      wcsUseVideoRender: false,
      fitMode: options?.fitMode ?? globalFitMode,
      controls: false,
      autoplay: globalAutoStart,
      decoder: options?.decoderAssets ?? globalDecoderAssets,
      keyboard: false,
    });
    playerRegistry.set(slotId, player);
    return player.slot;
  }

  /** 启动所有已注册的 Player。 */
  static connect(): void {
    for (const player of playerRegistry.values()) {
      player.resume();
    }
  }

  /** 暂停所有已注册的 Player。 */
  static pause(): void {
    for (const player of playerRegistry.values()) {
      player.pause();
    }
  }

  /** connect 的别名。 */
  static resume(): void {
    hqVideoPlayer.connect();
  }

  /** 销毁所有已注册的 Player。 */
  static clear(): void {
    for (const player of playerRegistry.values()) {
      player.destroy();
    }
    playerRegistry.clear();
  }

  /** 修改所有 Player 的 fitMode;新注册的 Player 也用此默认值。 */
  static setFitMode(mode: VideoFitMode): void {
    globalFitMode = mode;
    for (const player of playerRegistry.values()) {
      // 当前 Player 暂未暴露 setFitMode,但底层 slot 可用:
      try {
        player.slot.setFitMode(mode);
      } catch { /* ignore */ }
    }
  }

  /** 设置全局默认值。 */
  static configure(options: hqVideoPlayerOptions): void {
    if (options.decoderMode !== undefined) globalDecoderMode = options.decoderMode;
    if (options.decoderBackend !== undefined) globalDecoderBackend = options.decoderBackend;
    if (options.fitMode !== undefined) hqVideoPlayer.setFitMode(options.fitMode);
    if (options.autoStart !== undefined) globalAutoStart = options.autoStart;
    if (options.decoder !== undefined) globalDecoderAssets = options.decoder;
  }

  /** 通过 slotId 获取对应的 Player 实例。 */
  static getPlayer(slotId: string): Player | undefined {
    return playerRegistry.get(slotId);
  }

  /** 通过 slotId 获取 MonitorSlot(旧 API)。 */
  static getSlot(slotId: string): MonitorSlot | undefined {
    return playerRegistry.get(slotId)?.slot;
  }

  static getSlotIds(): string[] {
    return [...playerRegistry.keys()];
  }

  static get slotCount(): number {
    return playerRegistry.size;
  }

  /** 直接访问 TransportWorkerHub(老 API 曾经提供) */
  static get transportSlotCount(): number {
    return transportHub.slotCount;
  }
  /** 直接访问 DecoderWorkerHub(老 API 曾经提供) */
  static get decoderSlotCount(): number {
    return DecoderWorkerHub.instance().slotCount;
  }
}

export default hqVideoPlayer;
