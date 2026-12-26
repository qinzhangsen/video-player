/**
 * 数据源协议定义。
 */
import type { WebRtcDataChannelControlOptions } from './webrtc-control';
import type { WebRtcSignalingOption } from './webrtc-signaling';
import type { RawPacketParser, MediaFrameOptions } from '../demuxer/RawPacketDemuxer';

// 协议类型是播放入口的唯一输入。
// WebRTC 由渲染管线自管连接；FLV 和裸 Annex-B 使用共享 Transport Worker。

export type SourceProtocol =
  | 'ws-flv'
  | 'ws-h264'
  | 'ws-h265'
  | 'http-flv'
  | 'mp4'
  | 'webrtc';

/** 输入内容为 FLV 字节流，可交给 MSE Player 的 FLV demuxer。 */
export function isMseFlvProtocol(protocol: string): protocol is 'ws-flv' | 'http-flv' {
  return protocol === 'ws-flv'
    || protocol === 'http-flv';
}

/** WebSocket 直接承载 H.264/H.265 Annex-B 裸码流。 */
export function isRawAnnexBProtocol(protocol: string): protocol is 'ws-h264' | 'ws-h265' {
  return protocol === 'ws-h264' || protocol === 'ws-h265';
}

/** 可以输出 fMP4 并由 MSE 播放的视频协议。 */
export function isMseProtocol(protocol: string): protocol is Exclude<SourceProtocol, 'webrtc'> {
  return isMseFlvProtocol(protocol) || isRawAnnexBProtocol(protocol);
}

export type WebRtcAudioCodec = 'opus' | 'pcma' | 'pcmu';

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
  /** WebRTC 的 ICE 服务器。使用结构化类型以保持本模块不依赖 DOM 库。 */
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  /** WebRTC 通用 DataChannel 控制配置；业务命令由管理平台通过控制句柄自行封装。 */
  dataChannelControl?: WebRtcDataChannelControlOptions;
  /** 关闭时自动重连。 */
  autoReconnect?: boolean;
  /** 最大重连次数（0 = 无限）。 */
  maxReconnectAttempts?: number;
  /** 初始重连延迟（毫秒）。 */
  reconnectDelayMs?: number;
  /**
   * WebRTC 信令方式，默认为 ZLM SDK 端点：
   * - `'zlm-sdk'`：向 url 指向的 ZLM `/index/api/webrtc` 交换 SDP；
   * - `'whep'`：向 url 指向的 WHEP 端点交换 SDP；
   * - 适配器对象：由应用接管业务信令，播放器只生成 Offer 并设置 Answer。
   *
   * 注入适配器时不使用 Trickle ICE，需等待 ICE 收集完成后再提交完整 SDP。
   */
  signaling?: WebRtcSignalingOption;
  /** WebRTC 数据源的预期编码格式。播放前会探测 H265 能力。 */
  preferredCodec?: 'h264' | 'h265';
  /** 优先尝试 WebRTC，不支持时使用此处指定的 WS-FLV 数据源。 */
  fallback?: SourceOptions;
  receiveAudio?: boolean;
  /** WebRTC 音频优先编码。需启用 receiveAudio，保留其他可协商编码。 */
  preferredAudioCodec?: WebRtcAudioCodec;
  /**
   * 裸 Annex-B 流没有容器时间戳时交给 JMuxer 使用的名义帧率，默认 25。
   * 如果码流 SPS 中包含可靠帧率且未显式设置，JMuxer 可从码流更新帧率。
   */
  frameRate?: number;
  /**
   * ws-h264/ws-h265 每个 WebSocket 二进制消息前需要跳过的私有协议头字节数。
   * 默认 28；设置为 0 表示消息从 Annex-B 起始码开始，不剥离协议头。
   */
  rawPacketHeaderBytes?: number;
  /** 每条 WS 消息解析一次，启用时优先于 rawPacketHeaderBytes。 */
  rawPacketParser?: MediaFrameOptions | RawPacketParser;
  /** 临时 WebRTC 断开后开始恢复前的宽限期，默认为 5000 毫秒。 */
  iceDisconnectGraceMs?: number;
  /** 回退或重建 PeerConnection 前的 SDP ICE 重启尝试次数，默认为 2。 */
  maxIceRestartAttempts?: number;
  firstFrameTimeoutMs?: number;
  /** WebRTC 信令请求超时，单位毫秒，默认 8000。 */
  signalingTimeoutMs?: number;
  headers?: Record<string, string>;
}

export interface DecoderAssetOptions {
  decoderUrl?: string;
  wasmUrl?: string;
}
