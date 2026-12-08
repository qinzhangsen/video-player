/**
 * WebRTC 通用 DataChannel 控制配置。
 *
 * 放在 shared 下，使 SourceOptions 可以直接引用，避免协议层重复声明字段。
 */
export interface WebRtcDataChannelControlOptions {
  /** 是否启用通用 DataChannel 控制层；未配置时保持原有 WebRTC 行为。 */
  enabled?: boolean;
  /**
   * 控制通道 label，默认 `hq-video-control`。
   * 设备固件的 label 不一致时通过此字段覆盖。
   */
  label?: string;
  /**
   * 控制通道子协议，默认 `hq-video-control.v1`。
   * 设备固件只接受固定子协议时通过此字段覆盖。
   */
  protocol?: string;
  /** 单次请求等待设备响应的时间，默认 5000 毫秒。 */
  requestTimeoutMs?: number;
  /** 超时后允许使用相同 requestId 重发的时间窗口，默认 60000 毫秒。 */
  retryWindowMs?: number;
  /** 每个请求最多重发次数，默认 1 次。 */
  maxRetryCount?: number;
}
