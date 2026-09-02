// 根据协议创建传输实现，避免业务层直接依赖具体网络类。
import type { ITransport } from './ITransport';
import { WebSocketFlvTransport } from './ws/WebSocketFlvTransport';
import type { SourceOptions, SourceProtocol } from '../shared/protocol';

export class TransportFactory {
  static create(opts: SourceOptions): ITransport {
    switch (opts.protocol) {
      case 'ws-flv':
      case 'ws-h264':
      case 'ws-h265':
        return new WebSocketFlvTransport(opts.url, opts);
      case 'http-flv':
      case 'hls':
      case 'webrtc':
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
