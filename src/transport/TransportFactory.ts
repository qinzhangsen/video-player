/**
 * 传输工厂:按 SourceOptions.protocol 派发到具体实现。
 *
 * 已实现:
 * - ws-flv / ws-h264 / ws-h265 → WebSocketFlvTransport(三者都走 FLV demuxer,差异在 sequence header)
 *
 * WebRTC 由 WebRtcRendererPipeline 自管理,不会经过本工厂。
 *
 * 待实现:
 * - http-flv → HttpFlvTransport(fetch + ReadableStream)
 * - hls → HlsTransport(HLS.js 适配)
 * - webtransport → WebTransportTransport
 */

import type { ITransport } from './ITransport';
import { WebSocketFlvTransport } from './ws/WebSocketFlvTransport';
import type { SourceOptions, SourceProtocol } from '../shared/protocol';

export class TransportFactory {
  /**
   * @param slotId 稳定的槽位标识。传输层据此计算确定性的重连抖动，
   *               避免 32 路通道在服务器故障后同时重连。
   */
  static create(opts: SourceOptions, slotId: string): ITransport {
    switch (opts.protocol) {
      case 'ws-flv':
      case 'ws-h264':
      case 'ws-h265':
        return new WebSocketFlvTransport(opts.url, slotId, opts);
      case 'webrtc':
        throw new Error('WebRTC must use WebRtcRendererPipeline instead of TransportFactory');
      case 'http-flv':
      case 'hls':
      case 'webtransport':
        throw new Error(`Transport not yet implemented: ${opts.protocol}`);
      default: {
        const _exhaustive: never = opts.protocol;
        throw new Error(`Unknown protocol: ${String(_exhaustive)}`);
      }
    }
  }
}

export type { SourceProtocol };
