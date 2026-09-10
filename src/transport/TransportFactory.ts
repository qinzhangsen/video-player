/**
 * 传输工厂:按 SourceOptions.protocol 派发到具体实现。
 *
 * 已实现:
 * - ws-flv / ws-h264 / ws-h265 → WebSocketFlvTransport(三者都走 FLV demuxer,差异在 sequence header)
 *
 * 占位:
 * - webrtc → WebRtcTransport(实现尚未完成,connect() 会立即抛出明确错误)
 *
 * 待实现:
 * - http-flv → HttpFlvTransport(fetch + ReadableStream)
 * - hls → HlsTransport(HLS.js 适配)
 * - webtransport → WebTransportTransport
 */

import type { ITransport } from './ITransport';
import { WebSocketFlvTransport } from './ws/WebSocketFlvTransport';
import { WebRtcTransport } from './webrtc/WebRtcTransport';
import type { SourceOptions, SourceProtocol } from '../shared/protocol';

export class TransportFactory {
  /**
   * @param slotId Stable per-slot identifier. Used by transports to derive
   *               deterministic reconnect jitter so 32 channels don't
   *               reconnect in lock-step after a server hiccup.
   */
  static create(opts: SourceOptions, slotId: string): ITransport {
    switch (opts.protocol) {
      case 'ws-flv':
      case 'ws-h264':
      case 'ws-h265':
        return new WebSocketFlvTransport(opts.url, slotId, opts);
      case 'webrtc':
        return new WebRtcTransport(opts.url, slotId, opts);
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
