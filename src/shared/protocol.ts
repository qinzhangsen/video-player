/**
 * 数据源协议定义。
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
  /** Optional absolute time range for GB28181 or other recorded playback. */
  playback?: {
    /** Unix milliseconds, Unix seconds, or an ISO date string. */
    startTime?: number | string;
    /** Unix milliseconds, Unix seconds, or an ISO date string. */
    endTime?: number | string;
  };
  /** 可选：WebRTC 信令使用的房间 ID。 */
  roomId?: string;
  /** WebRTC 的 ICE 服务器。使用结构化类型以保持本模块不依赖 DOM 库。 */
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  /** 关闭时自动重连。 */
  autoReconnect?: boolean;
  /** 最大重连次数（0 = 无限）。 */
  maxReconnectAttempts?: number;
  /** 初始重连延迟（毫秒）。 */
  reconnectDelayMs?: number;
  /** WebRTC 信令适配器，默认为 ZLM SDK 端点。 */
  signaling?: 'zlm-sdk' | 'whep';
  /** WebRTC 数据源的预期编码格式。播放前会探测 H265 能力。 */
  preferredCodec?: 'h264' | 'h265';
  /** 优先尝试 WebRTC，不支持时使用此处指定的 WS-FLV 数据源。 */
  fallback?: SourceOptions;
  receiveAudio?: boolean;
  /** 临时 WebRTC 断开后开始恢复前的宽限期，默认为 5000 毫秒。 */
  iceDisconnectGraceMs?: number;
  /** 回退或重建 PeerConnection 前的 SDP ICE 重启尝试次数，默认为 2。 */
  maxIceRestartAttempts?: number;
  firstFrameTimeoutMs?: number;
  headers?: Record<string, string>;
}

export interface DecoderAssetOptions {
  decoderUrl?: string;
  wasmUrl?: string;
}
