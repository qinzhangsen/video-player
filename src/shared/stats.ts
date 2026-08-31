/**
 * Stats / telemetry types.
 */
// 统计对象只描述运行状态，不参与播放控制，便于 UI 和监控系统独立消费。

export interface TransportStats {
  bytesReceived: number;
  packetsReceived: number;
  reconnectCount: number;
  currentRttMs: number;
  /** Effective transport-level bitrate (bps, exponentially smoothed) */
  bitrateBps: number;
}

export interface DecoderStats {
  backend: 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg';
  hwAccelerated: boolean;
  fps: number;
  dropped: number;
  decodeLatencyMs: number;
  queueDepth: number;
}

export interface SlotStats {
  slotId: string;
  transport?: TransportStats;
  decoder?: DecoderStats;
  lastFramePts: number;
  lastFrameAt: number;
  status: 'idle' | 'connecting' | 'buffering' | 'playing' | 'paused' | 'frozen' | 'error' | 'no-signal';
  health: 'healthy' | 'warning' | 'critical';
}
