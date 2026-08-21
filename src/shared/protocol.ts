/**
 * Source protocol definitions.
 */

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
