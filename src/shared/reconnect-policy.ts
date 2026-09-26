import { MAX_RECONNECT_DELAY_MS } from './defaults';
import { slotIdJitterMs } from './jitter';

/** `0` 表示无限重连；其余值表示最多尝试次数。 */
export function reconnectExhausted(attempts: number, maximum: number): boolean {
  return maximum !== 0 && attempts >= maximum;
}

/** WS 与 WebRTC 共用有上限的指数退避，避免长期故障后等待时间无限增长。 */
export function reconnectDelayMs(slotId: string, baseDelayMs: number, attempt: number): number {
  const exponential = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(exponential, MAX_RECONNECT_DELAY_MS) + slotIdJitterMs(slotId, 500);
}

