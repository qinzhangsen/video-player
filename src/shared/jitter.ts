/**
 * 基于槽位的确定性抖动。
 *
 * 原因：当服务器短暂故障后 N（≥32）路通道同时重连时，朴素的指数退避会让它们
 * 在同一时刻再次重试，从而再次压垮服务器。为每个槽位增加*确定性的*偏移，
 * 可以摊开重连波峰，同时让每个槽位在多次尝试中保持自己的重试阶段。
 *
 * 相同的 `slotId` 始终产生相同偏移（FNV-1a 32 位哈希），因此不同运行之间的
 * 重试节奏保持稳定。
 *
 * @param slotId 稳定的槽位标识（例如 `s-12`）。
 * @param max    最大抖动毫秒数（默认 500）。
 */
export function slotIdJitterMs(slotId: string, max = 500): number {
  if (max <= 0) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < slotId.length; i++) {
    h ^= slotId.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h % max;
}
