/**
 * Deterministic per-slot jitter.
 *
 * Why: when N (≥32) channels reconnect after a server hiccup, a naïve
 * exponential backoff causes them to retry at the same wall-clock moment,
 * overwhelming the server again. Adding a *deterministic* per-slot offset
 * spreads the reconnect wave while still allowing each slot to maintain its
 * own retry phase across attempts.
 *
 * Same `slotId` always yields the same offset (FNV-1a 32-bit hash), so the
 * retry cadence stays stable between runs.
 *
 * @param slotId Stable slot identifier (e.g. `s-12`).
 * @param max    Maximum jitter in milliseconds (default 500).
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
