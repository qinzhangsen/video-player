/**
 * WebRTC 信令契约。
 *
 * 播放器负责生成 Offer 并消费 Answer；业务 API、MQTT 往返和设备会话
 * 生命周期由应用实现。契约放在 shared 下，使 `SourceOptions.signaling`
 * 可以直接引用适配器类型，而协议模块不必依赖 renderer。
 */

/** 平台业务会话的释放原因；release 只负责通知应用，不代表设备一定已释放资源。 */
export type WebRtcReleaseReason = 'cancelled' | 'failed' | 'stopped' | 'replaced';

/** 设备 Answer 必须包含完整 ICE 候选；本接口不使用 Trickle ICE。 */
export interface WebRtcSignalingResult {
  answerSdp: string;
  /** 不透明业务 ID：播放器仅在清理时回传，不解析设备/通道信息。 */
  sessionId?: string;
}

/**
 * 播放器生成 Offer，应用闭包携带 channelId/回放参数并完成业务 API 调用。
 * ICE 配置应在 play()/prepareCandidate() 前获取，negotiate 内原样发送 offerSdp。
 */
export interface WebRtcSignalingAdapter {
  negotiate(input: { offerSdp: string; signal: AbortSignal }): Promise<WebRtcSignalingResult>;
  /** 可选清理通知。具体停止接口、重试和后端超时回收仍由管理端实现。 */
  release?(sessionId: string, reason: WebRtcReleaseReason): Promise<void> | void;
}

/** `SourceOptions.signaling` 的完整取值：内置端点或应用注入的适配器。 */
export type WebRtcSignalingOption = 'zlm-sdk' | 'whep' | WebRtcSignalingAdapter;
