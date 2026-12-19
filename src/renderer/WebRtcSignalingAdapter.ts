import type { ErrorCode } from '../shared/error-code';
import type {
  WebRtcReleaseReason,
  WebRtcSignalingAdapter,
  WebRtcSignalingOption,
  WebRtcSignalingResult,
} from '../shared/webrtc-signaling';

// 类型定义位于 shared，此处保留同名导出以维持既有导入路径。
export type {
  WebRtcReleaseReason,
  WebRtcSignalingAdapter,
  WebRtcSignalingOption,
  WebRtcSignalingResult,
} from '../shared/webrtc-signaling';

/** 判断 signaling 配置是否为应用注入的适配器对象。 */
export function isWebRtcSignalingAdapter(value: unknown): value is WebRtcSignalingAdapter {
  return typeof value === 'object' && value !== null
    && typeof (value as { negotiate?: unknown }).negotiate === 'function';
}

/**
 * 解析本次播放实际使用的适配器：`SourceOptions.signaling` 显式指定时以其为准，
 * 只有未指定时才回落到管线预置适配器（候选路通过 setSignalingAdapter 注入）。
 */
export function resolveWebRtcSignalingAdapter(
  signaling: WebRtcSignalingOption | undefined,
  preset: WebRtcSignalingAdapter | null = null,
): WebRtcSignalingAdapter | null {
  if (isWebRtcSignalingAdapter(signaling)) return signaling;
  // 'zlm-sdk' / 'whep' 是显式内置端点，不能被预置适配器覆盖。
  if (typeof signaling === 'string') return null;
  return preset;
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
