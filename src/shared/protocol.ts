/**
 * Source protocol definitions.
 */
// 协议类型是播放入口的唯一输入；renderer-owned 协议(如 WebRTC/MSE)不经过 worker Transport。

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
  /** WebRTC signaling adapter. Defaults to the ZLM SDK endpoint. */
  signaling?: 'zlm-sdk' | 'whep';
  /** Codec expected from the WebRTC source. H265 is capability-checked before playback. */
  preferredCodec?: 'h264' | 'h265';
  /** Try WebRTC first, then use this explicit WS-FLV source when unsupported. */
  fallback?: SourceOptions;
  receiveAudio?: boolean;
  /** Grace period before recovering a transient WebRTC disconnection. Defaults to 5000 ms. */
  iceDisconnectGraceMs?: number;
  /** SDP ICE-restart attempts before falling back or recreating the PeerConnection. Defaults to 2. */
  maxIceRestartAttempts?: number;
  firstFrameTimeoutMs?: number;
  headers?: Record<string, string>;
}

export interface DecoderAssetOptions {
  decoderUrl?: string;
  wasmUrl?: string;
}
