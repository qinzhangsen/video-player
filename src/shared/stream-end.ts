import type { SourceProtocol } from './protocol';

/** 播放输入永久或暂时结束的来源。 */
export type StreamEndReason = 'eof' | 'remote-close' | 'track-ended';

/** `player.on('streamEnd')` 的结构化事件负载。 */
export interface StreamEndPayload {
  reason: StreamEndReason;
  protocol: SourceProtocol;
  /** true 表示收到明确的正常结束信号，例如文件 EOF 或 WebSocket 1000。 */
  graceful: boolean;
  /** WebSocket 关闭码；非 WebSocket 路径为空。 */
  closeCode?: number;
  /** 底层提供的关闭原因或诊断信息。 */
  message?: string;
  /** 传输层是否仍会自动重连。 */
  willReconnect?: boolean;
}
