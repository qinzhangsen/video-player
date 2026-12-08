import type { DecoderBackendTag } from '../shared/stats';

/** 渲染后端变化原因；候选提交/取消也通过同一事件通知。 */
export type BackendChangeReason =
  | 'initial'
  | 'source-switch'
  | 'candidate-commit'
  | 'candidate-cancel'
  | 'fallback';

export interface BackendChangeEvent {
  backend: DecoderBackendTag;
  previous?: DecoderBackendTag;
  reason: BackendChangeReason;
}

/**
 * 跟踪当前真正生效的渲染后端。
 *
 * 与 `stats.decoder.backend` 不同，它在候选提交/取消时同步更新，
 * 不需要等待 1 Hz 的 stats 轮询；只有实际变化时才返回事件。
 */
export class BackendTracker {
  private current: DecoderBackendTag | null = null;

  get backend(): DecoderBackendTag | null {
    return this.current;
  }

  /** 记录新的生效后端；同一后端重复上报返回 null。 */
  select(backend: DecoderBackendTag, reason: BackendChangeReason): BackendChangeEvent | null {
    if (this.current === backend) return null;
    const previous = this.current;
    this.current = backend;
    return {
      backend,
      previous: previous ?? undefined,
      reason,
    };
  }

  reset(): void {
    this.current = null;
  }
}
