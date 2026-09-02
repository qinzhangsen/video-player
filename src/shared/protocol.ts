/**
 * Source protocol definitions.
 */
// 协议类型是传输工厂的唯一输入，新增协议时需要同步实现 Transport 和 Demuxer。

export type SourceProtocol =
  | 'ws-flv'
  | 'ws-h264'
  | 'ws-h265'
  | 'http-flv'
  | 'hls'
  | 'webrtc'
  | 'webtransport';

export interface SourceOptions {
  protocol: SourceProtocol;
  url: string;
  /** Optional: room id for WebRTC signaling */
  roomId?: string;
  /** ICE servers for WebRTC. We use a structural shape so this module stays DOM-lib-free. */
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  /** Auto-reconnect on close */
  autoReconnect?: boolean;
  /** Max reconnect attempts (0 = infinite) */
  maxReconnectAttempts?: number;
  /** Initial reconnect delay in ms */
  reconnectDelayMs?: number;
}

export interface DecoderAssetOptions {
  decoderUrl?: string;
  wasmUrl?: string;
}
