/**
 * 覆盖传输、管线和信令故障的结构化错误码。
 *
 * 目标：
 * - 提供稳定且机器可读的标识，用于告警、监控面板和自动恢复。
 * - 按来源归类（WS_FLV_*、WEBRTC_*、通用错误）。
 * - 通过 {@link classifyError} 推导严重级别，让事件发出点保持简洁。
 *
 * 命名约定：SCREAMING_SNAKE_CASE，并以来源作为前缀。
 * 新错误码追加到 const 对象末尾，TypeScript 会自动将其加入 `ErrorCode` 联合类型。
 */

export const ErrorCode = {
  // ---------- 通用 / 管线 ----------
  PIPELINE_DISPOSED: 'PIPELINE_DISPOSED',
  TARGET_INVALID: 'TARGET_INVALID',
  PROTOCOL_UNSUPPORTED: 'PROTOCOL_UNSUPPORTED',
  MEDIA_SOURCE_UNSUPPORTED: 'MEDIA_SOURCE_UNSUPPORTED',
  WORKER_CRASHED: 'WORKER_CRASHED',
  WORKER_INTERNAL: 'WORKER_INTERNAL',
  TRANSPORT_ERROR: 'TRANSPORT_ERROR',
  DEMUXER_ERROR: 'DEMUXER_ERROR',
  RECORDING_UNSUPPORTED: 'RECORDING_UNSUPPORTED',
  RECORDING_START_FAILED: 'RECORDING_START_FAILED',

  // ---------- WS-FLV / MSE Player 错误 ----------
  WS_FLV_CONNECT_FAILED: 'WS_FLV_CONNECT_FAILED',
  WS_FLV_NETWORK_TIMEOUT: 'WS_FLV_NETWORK_TIMEOUT',
  WS_FLV_HANDSHAKE_FAILED: 'WS_FLV_HANDSHAKE_FAILED',
  WS_FLV_DECODE_ERROR: 'WS_FLV_DECODE_ERROR',
  WS_FLV_EOF_UNEXPECTED: 'WS_FLV_EOF_UNEXPECTED',
  WS_FLV_RECONNECT_EXHAUSTED: 'WS_FLV_RECONNECT_EXHAUSTED',

  // ---------- WebRTC / ZLM SDK / WHEP 错误 ----------
  WEBRTC_UNSUPPORTED: 'WEBRTC_UNSUPPORTED',
  WEBRTC_HEVC_UNSUPPORTED: 'WEBRTC_HEVC_UNSUPPORTED',
  WEBRTC_SIGNALING_FAILED: 'WEBRTC_SIGNALING_FAILED',
  WEBRTC_SIGNALING_AUTH_FAILED: 'WEBRTC_SIGNALING_AUTH_FAILED',
  WEBRTC_SIGNALING_BAD_SDP: 'WEBRTC_SIGNALING_BAD_SDP',
  WEBRTC_NEGOTIATION_FAILED: 'WEBRTC_NEGOTIATION_FAILED',
  WEBRTC_TRACK_TIMEOUT: 'WEBRTC_TRACK_TIMEOUT',
  WEBRTC_FIRST_FRAME_TIMEOUT: 'WEBRTC_FIRST_FRAME_TIMEOUT',
  WEBRTC_ICE_DISCONNECTED: 'WEBRTC_ICE_DISCONNECTED',
  WEBRTC_ICE_FAILED: 'WEBRTC_ICE_FAILED',
  WEBRTC_ICE_RESTART_TIMEOUT: 'WEBRTC_ICE_RESTART_TIMEOUT',
  WEBRTC_ICE_RESTART_FAILED: 'WEBRTC_ICE_RESTART_FAILED',
  WEBRTC_CONNECTION_FAILED: 'WEBRTC_CONNECTION_FAILED',
  WEBRTC_CONNECTION_DISCONNECTED: 'WEBRTC_CONNECTION_DISCONNECTED',
  WEBRTC_FALLBACK_FAILED: 'WEBRTC_FALLBACK_FAILED',
  WEBRTC_FALLBACK_PROTOCOL_INVALID: 'WEBRTC_FALLBACK_PROTOCOL_INVALID',
  WEBRTC_FALLBACK_TARGET_INVALID: 'WEBRTC_FALLBACK_TARGET_INVALID',
  WEBRTC_RECONNECT_EXHAUSTED: 'WEBRTC_RECONNECT_EXHAUSTED',
} as const;

export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode];

export function isErrorCode(value: string): value is ErrorCode {
  return (Object.values(ErrorCode) as string[]).includes(value);
}

/**
 * 严重级别分类：
 * - 'fatal'      ：调用方应提示并停止自动恢复（认证失败、重试耗尽）。
 * - 'recoverable'：管线或传输层会重试，仍可发出告警。
 * - 'warning'    ：功能降级，但不一定能自行恢复。
 */
export type ErrorSeverity = 'warning' | 'recoverable' | 'fatal';

export interface PipelineError {
  code: ErrorCode;
  severity: ErrorSeverity;
  message: string;
  /** 可选的结构化负载（HTTP 状态、ICE 状态、SDP 片段等）。 */
  detail?: unknown;
}

/**
 * 将错误码映射为严重级别。统一处理后，调用方无需自行携带 severity，
 * 发出事件时只需提供 `code` + `message`。
 */
export function classifyError(code: ErrorCode): ErrorSeverity {
  switch (code) {
    // 认证/授权失败：不重试，直接提示操作员。
    case ErrorCode.WEBRTC_SIGNALING_AUTH_FAILED:
      return 'fatal';
    // 资源耗尽：停止并通知操作员。
    case ErrorCode.WS_FLV_RECONNECT_EXHAUSTED:
    case ErrorCode.WEBRTC_RECONNECT_EXHAUSTED:
      return 'fatal';
    // 环境或能力不足：在同一浏览器中无法通过重试解决。
    case ErrorCode.PIPELINE_DISPOSED:
    case ErrorCode.TARGET_INVALID:
    case ErrorCode.PROTOCOL_UNSUPPORTED:
    case ErrorCode.MEDIA_SOURCE_UNSUPPORTED:
    case ErrorCode.WEBRTC_UNSUPPORTED:
    case ErrorCode.WEBRTC_HEVC_UNSUPPORTED:
    case ErrorCode.WEBRTC_FALLBACK_TARGET_INVALID:
    case ErrorCode.WEBRTC_FALLBACK_PROTOCOL_INVALID:
      return 'fatal';
    // 直播流 EOF / 解码错误：值得提示，重试可能有效。
    case ErrorCode.WS_FLV_EOF_UNEXPECTED:
    case ErrorCode.WS_FLV_DECODE_ERROR:
      return 'warning';
    // 默认：由传输或信令层自行重试。
    default:
      return 'recoverable';
  }
}
