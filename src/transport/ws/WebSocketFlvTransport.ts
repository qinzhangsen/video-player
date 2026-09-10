// WS-FLV 传输实现：处理连接、二进制数据接收、重连和传输统计。
import type { SourceOptions } from '../../shared/protocol';
import type { ITransport, ITransportEvents, TransportErrorPayload } from '../ITransport';
import { TypedEmitter } from '../ITransport';
import type { TransportStats } from '../../shared/stats';
import { ErrorCode } from '../../shared/error-code';
import { slotIdJitterMs } from '../../shared/jitter';

export class WebSocketFlvTransport extends TypedEmitter<ITransportEvents> implements ITransport {
  readonly type = 'ws-flv' as const;
  readonly latencyHint = 'ultra-low' as const;

  // WebSocket 使用 arraybuffer 接收，避免 Blob 转换带来的额外延迟和内存拷贝。
  readonly url: string;
  /** Stable slot identifier; drives deterministic reconnect jitter. */
  readonly slotId: string;

  private ws: WebSocket | null = null;
  private opts: Required<Pick<SourceOptions, 'autoReconnect' | 'maxReconnectAttempts' | 'reconnectDelayMs'>>;

  // stats
  private stats: TransportStats = {
    bytesReceived: 0,
    packetsReceived: 0,
    reconnectCount: 0,
    currentRttMs: 0,
    bitrateBps: 0,
  };

  // reconnect
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = false;
  private openResolve: (() => void) | null = null;
  private openReject: ((err: TransportErrorPayload) => void) | null = null;

  // bitrate smoothing
  private lastBytesSampleAt = 0;
  private lastBytesSample = 0;

  /** Maximum per-slot reconnect jitter (ms). Each slot gets a stable hash-derived offset. */
  private readonly jitterMaxMs: number;

  constructor(url: string, slotId: string, opts: SourceOptions) {
    super();
    this.url = url;
    this.slotId = slotId;
    this.opts = {
      autoReconnect: opts.autoReconnect ?? true,
      maxReconnectAttempts: opts.maxReconnectAttempts ?? 5,
      reconnectDelayMs: opts.reconnectDelayMs ?? 2000,
    };
    this.jitterMaxMs = 500;
  }

  connect(): Promise<void> {
    this.closedByUser = false;
    return new Promise<void>((resolve, reject) => {
      this.openResolve = resolve;
      this.openReject = reject;

      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        const payload = this.makeError(ErrorCode.WS_FLV_HANDSHAKE_FAILED,
          `Failed to construct WebSocket for ${this.url}`, err);
        this.emit('error', payload);
        reject(payload);
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        this.reconnectAttempts = 0;
        this.lastBytesSampleAt = performance.now();
        this.lastBytesSample = 0;
        this.emit('open', undefined);
        this.openResolve?.();
        this.openResolve = null;
        this.openReject = null;
      };

      ws.onmessage = (e) => {
        if (typeof e.data === 'string') return;
        const buf = new Uint8Array(e.data as ArrayBuffer);
        this.onBytes(buf);
        this.emit('data', buf);
      };

      ws.onerror = () => {
        // The `error` event precedes `close` with no useful detail. Surface a
        // generic connect failure here; the eventual `close` event will
        // decide between `reconnecting` and `error` based on retry budget.
        const payload = this.makeError(ErrorCode.WS_FLV_CONNECT_FAILED,
          `WebSocket error: ${this.url}`, { url: this.url });
        this.emit('error', payload);
        this.openReject?.(payload);
        this.openReject = null;
        this.openResolve = null;
      };

      ws.onclose = (e) => {
        const reason = e.reason || `code=${e.code}`;
        this.emit('close', { reason });
        this.ws = null;
        if (!this.closedByUser && this.opts.autoReconnect) {
          this.scheduleReconnect(e.code, reason);
        }
      };
    });
  }

  async close(reason?: string): Promise<void> {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, reason ?? 'client-close');
      this.ws = null;
    }
    this.removeAllListeners();
  }

  getStats(): TransportStats {
    return { ...this.stats };
  }

  private onBytes(bytes: Uint8Array): void {
    this.stats.bytesReceived += bytes.length;
    this.stats.packetsReceived += 1;

    const now = performance.now();
    const dt = now - this.lastBytesSampleAt;
    if (dt >= 1000) {
      const dBytes = this.stats.bytesReceived - this.lastBytesSample;
      const bitrate = (dBytes * 8) / (dt / 1000);
      // exponential smoothing
      this.stats.bitrateBps = this.stats.bitrateBps === 0
        ? bitrate
        : 0.8 * this.stats.bitrateBps + 0.2 * bitrate;
      this.lastBytesSample = this.stats.bytesReceived;
      this.lastBytesSampleAt = now;
      this.emit('stats', { ...this.stats });
    }
  }

  private scheduleReconnect(closeCode: number, reason: string): void {
    if (this.reconnectAttempts >= this.opts.maxReconnectAttempts) {
      const payload = this.makeError(ErrorCode.WS_FLV_RECONNECT_EXHAUSTED,
        `Reconnect exhausted after ${this.reconnectAttempts} attempts: ${reason}`,
        { attempts: this.reconnectAttempts, closeCode });
      this.emit('error', payload);
      return;
    }
    const baseDelay = this.opts.reconnectDelayMs * Math.pow(2, this.reconnectAttempts);
    const jitter = slotIdJitterMs(this.slotId, this.jitterMaxMs);
    const delay = baseDelay + jitter;
    this.reconnectAttempts++;
    this.stats.reconnectCount++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => { /* will retry via onclose */ });
    }, delay);
  }

  /**
   * Build a structured transport error. We deliberately avoid throwing Error
   * so the chain stays typed end-to-end.
   */
  private makeError(code: ErrorCode, message: string, detail?: unknown): TransportErrorPayload {
    return { code, message, detail };
  }
}
