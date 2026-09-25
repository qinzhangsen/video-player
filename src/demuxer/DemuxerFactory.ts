/**
 * 容器解复用器工厂。
 *
 * ws-h264/ws-h265 裸 Annex-B 由 JMuxer 直接解析，不再进入此工厂；
 * 这里仅负责需要先拆容器的 FLV 输入。
 */
import { FlvDemuxer } from './flv/FlvDemuxer';
import type { IDemuxer } from './IDemuxer';
import type { SourceProtocol } from '../shared/protocol';

export function createDemuxer(protocol: SourceProtocol): IDemuxer {
  switch (protocol) {
    case 'ws-flv':
    case 'http-flv':
      return new FlvDemuxer();
    default:
      throw new Error(`Demuxer not implemented for: ${protocol}`);
  }
}
