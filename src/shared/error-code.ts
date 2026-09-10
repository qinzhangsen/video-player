/**
 * Structured error codes for all transport, pipeline and signaling failures.
 *
 * Goals:
 * - Stable, machine-readable identifiers for alerts, dashboards and auto-recovery.
 * - Aligned by source (WS_FLV_*, WEBRTC_*, generic).
 * - Severity is derived via {@link classifyError} so emit sites stay tiny.
 *
 * Naming convention: SCREAMING_SNAKE_CASE, prefixed by source.
 * Add new codes by appending to the const object — TypeScript will surface them
 * to the `ErrorCode` union automatically.
 */

export const ErrorCode = {
  // ---------- generic / pipeline ----------
  PIPELINE_DISPOSED: 'PIPELINE_DISPOSED',
  TARGET_INVALID: 'TARGET_INVALID',
  PROTOCOL_UNSUPPORTED: 'PROTOCOL_UNSUPPORTED',
  MEDIA_SOURCE_UNSUPPORTED: 'MEDIA_SOURCE_UNSUPPORTED',

  // ---------- WS-FLV / mpegts.js ----------
  WS_FLV_CONNECT_FAILED: 'WS_FLV_CONNECT_FAILED',
  WS_FLV_NETWORK_TIMEOUT: 'WS_FLV_NETWORK_TIMEOUT',
  WS_FLV_HTTP_403: 'WS_FLV_HTTP_403',
  WS_FLV_HTTP_404: 'WS_FLV_HTTP_404',
  WS_FLV_HTTP_4XX: 'WS_FLV_HTTP_4XX',
  WS_FLV_HTTP_5XX: 'WS_FLV_HTTP_5XX',
  WS_FLV_HANDSHAKE_FAILED: 'WS_FLV_HANDSHAKE_FAILED',
  WS_FLV_DECODE_ERROR: 'WS_FLV_DECODE_ERROR',
  WS_FLV_EOF_UNEXPECTED: 'WS_FLV_EOF_UNEXPECTED',
  WS_FLV_RECONNECT_EXHAUSTED: 'WS_FLV_RECONNECT_EXHAUSTED',

  // ---------- WebRTC / ZLM SDK / WHEP ----------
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

/**
 * Severity classification:
 * - 'fatal'    : caller should surface and stop automatic recovery (auth fail, exhausted retries).
 * - 'recoverable': the pipeline / transport will retry; alerts may still be useful.
 * - 'warning'  : degraded but not necessarily recoverable on its own.
 */
export type ErrorSeverity = 'warning' | 'recoverable' | 'fatal';

export interface PipelineError {
  code: ErrorCode;
  severity: ErrorSeverity;
  message: string;
  /** Optional structured payload (HTTP status, ICE state, SDP snippet, etc). */
  detail?: unknown;
}

/**
 * Map a code to its severity. Centralized so callers can opt-out of carrying
 * severity themselves; emits only need to provide `code` + `message`.
 */
export function classifyError(code: ErrorCode): ErrorSeverity {
  switch (code) {
    // Authentication / authorization: never retry, surface to operator.
    case ErrorCode.WS_FLV_HTTP_403:
    case ErrorCode.WS_FLV_HTTP_404:
    case ErrorCode.WS_FLV_HTTP_4XX:
    case ErrorCode.WEBRTC_SIGNALING_AUTH_FAILED:
      return 'fatal';
    // Resource exhaustion: stop, page operator.
    case ErrorCode.WS_FLV_RECONNECT_EXHAUSTED:
    case ErrorCode.WEBRTC_RECONNECT_EXHAUSTED:
      return 'fatal';
    // Environment / capability gaps: not retryable on the same browser.
    case ErrorCode.PIPELINE_DISPOSED:
    case ErrorCode.TARGET_INVALID:
    case ErrorCode.PROTOCOL_UNSUPPORTED:
    case ErrorCode.MEDIA_SOURCE_UNSUPPORTED:
    case ErrorCode.WEBRTC_UNSUPPORTED:
    case ErrorCode.WEBRTC_HEVC_UNSUPPORTED:
    case ErrorCode.WEBRTC_FALLBACK_TARGET_INVALID:
    case ErrorCode.WEBRTC_FALLBACK_PROTOCOL_INVALID:
      return 'fatal';
    // EOF / decode error on a live stream: worth surfacing, retry may help.
    case ErrorCode.WS_FLV_EOF_UNEXPECTED:
    case ErrorCode.WS_FLV_DECODE_ERROR:
      return 'warning';
    // Default: transport / signaling layer will retry on its own.
    default:
      return 'recoverable';
  }
}
