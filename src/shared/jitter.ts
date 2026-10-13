/**
 * 基于播放实例的确定性抖动。
 *
 * 原因：当服务器短暂故障后 N（≥32）路通道同时重连时，朴素的指数退避会让它们
 * 在同一时刻再次重试，从而再次压垮服务器。为每个播放实例增加*确定性的*偏移，
 * 可以摊开重连波峰，同时让每个播放实例在多次尝试中保持自己的重试阶段。
 *
 * 相同的 `playerId` 始终产生相同偏移（FNV-1a 32 位哈希），因此不同运行之间的
 * 重试节奏保持稳定。
 *
 * @param playerId 稳定的播放实例标识（例如 `s-12`）。
 * @param max    最大抖动毫秒数（默认 500）。
 */
export function jitterMs(playerId: string, max = 500): number {
  if (max <= 0) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < playerId.length; i++) {
    h ^= playerId.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h % max;
}
