// 解复用器工厂，当前 ws-flv 使用 FLV 解复用器。
import { FlvDemuxer } from './flv/FlvDemuxer';
import type { IDemuxer } from './IDemuxer';
import type { SourceProtocol } from '../shared/protocol';

export function createDemuxer(protocol: SourceProtocol): IDemuxer {
  switch (protocol) {
    case 'ws-flv':
      return new FlvDemuxer();
    case 'ws-h264':
    case 'ws-h265':
      // 使用同一个 FLV 解析器，编码格式由序列头决定。
      return new FlvDemuxer();
    case 'http-flv':
      return new FlvDemuxer();
    default:
      throw new Error(`Demuxer not implemented for: ${protocol}`);
  }
}
