import type { ErrorCode } from '../shared/error-code';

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
 * ICE 配置应在 prepareCandidate 前获取，negotiate 内原样发送 offerSdp。
 */
export interface WebRtcSignalingAdapter {
  negotiate(input: { offerSdp: string; signal: AbortSignal }): Promise<WebRtcSignalingResult>;
  /** 可选清理通知。具体停止接口、重试和后端超时回收仍由管理端实现。 */
  release?(sessionId: string, reason: WebRtcReleaseReason): Promise<void> | void;
}

/**
 * 即使应用请求忽略 AbortSignal，也要立即结束播放器等待。
 * 迟到的成功应答可能已在设备上创建会话，因此仍需通知应用释放它。
 */
export function negotiateWebRtc(
  adapter: WebRtcSignalingAdapter,
  offerSdp: string,
  signal: AbortSignal,
): Promise<WebRtcSignalingResult> {
  return new Promise((resolve, reject) => {
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      signal.removeEventListener('abort', onAbort);
      // 立即让播放器结束等待；底层 API 即使不支持取消，也会在迟到结果到达时单独清理会话。
      reject(Object.assign(new Error('WebRTC signaling cancelled or timed out'), {
        code: 'WEBRTC_SIGNALING_FAILED' satisfies ErrorCode,
      }));
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    // Promise 边界同时隔离适配器的同步异常和异步拒绝。
    Promise.resolve().then(() => adapter.negotiate({ offerSdp, signal })).then((result) => {
      signal.removeEventListener('abort', onAbort);
      if (cancelled) {
        // 设备可能已根据 Offer 创建会话，忽略迟到 Answer 会泄漏设备侧资源。
        releaseWebRtcSession(adapter, result.sessionId, 'cancelled');
        return;
      }
      if (!result.answerSdp?.trim()) {
        // 空 SDP 无法设置到 PeerConnection；若服务端已分配会话，应先请求释放。
        releaseWebRtcSession(adapter, result.sessionId, 'failed');
        reject(Object.assign(new Error('WebRTC answer SDP is empty'), {
          code: 'WEBRTC_SIGNALING_BAD_SDP' satisfies ErrorCode,
        }));
        return;
      }
      resolve(result);
    }, (error: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

/** 本地清理不可被业务清理请求的同步异常或异步失败打断。 */
export function releaseWebRtcSession(
  adapter: WebRtcSignalingAdapter | null,
  sessionId: string | undefined,
  reason: WebRtcReleaseReason,
): void {
  if (!sessionId || !adapter?.release) return;
  // 本地 PeerConnection 清理不能等待远端接口，也不能被其同步异常或拒绝打断。
  void Promise.resolve().then(() => adapter.release?.(sessionId, reason)).catch(() => undefined);
}
