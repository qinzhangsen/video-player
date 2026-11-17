/**
 * 传输工厂:按 SourceOptions.protocol 派发到具体实现。
 *
 * 已实现:
 * - ws-flv → WebSocket + FLV 字节流
 * - ws-h264 / ws-h265 → WebSocket + Annex-B 裸码流
 *
 * WebRTC 由 WebRtcRendererPipeline 自管理,不会经过本工厂。
 *
 * 待实现:
 * - http-flv → HttpFlvTransport(fetch + ReadableStream)
 */

import type { ITransport } from './ITransport';
import { WebSocketFlvTransport } from './ws/WebSocketFlvTransport';
import type { SourceOptions } from '../shared/protocol';

export class TransportFactory {
  /**
   * @param playerId 稳定的播放实例标识。传输层据此计算确定性的重连抖动，
   *               避免 32 路通道在服务器故障后同时重连。
   */
  static create(opts: SourceOptions, playerId: string): ITransport {
    switch (opts.protocol) {
      case 'ws-flv':
        return new WebSocketFlvTransport(opts.url, playerId, opts);
      case 'ws-h264':
      case 'ws-h265':
        // 传输层只负责 WebSocket 字节；容器/裸流差异由 DemuxerFactory 处理。
        return new WebSocketFlvTransport(opts.url, playerId, opts);
      case 'webrtc':
        throw new Error('WebRTC must use WebRtcRendererPipeline instead of TransportFactory');
      case 'mp4':
        throw new Error('MP4 must use NativeMp4RendererPipeline instead of TransportFactory');
      case 'http-flv':
        throw new Error(`Transport not yet implemented: ${opts.protocol}`);
      default: {
        const _exhaustive: never = opts.protocol;
        throw new Error(`Unknown protocol: ${String(_exhaustive)}`);
      }
    }
  }
}
