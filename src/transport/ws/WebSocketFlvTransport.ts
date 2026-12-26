// WebSocket 二进制传输：可承载 FLV 或 Annex-B，由上层 demuxer 解释字节。
import type { SourceOptions } from '../../shared/protocol';
import type { ITransport, ITransportEvents, TransportErrorPayload } from '../ITransport';
import { TypedEmitter } from '../ITransport';
import type { TransportStats } from '../../shared/stats';
import { ErrorCode } from '../../shared/error-code';
import { reconnectDelayMs, reconnectExhausted } from '../../shared/reconnect-policy';
import { DEFAULT_RECONNECT_DELAY_MS } from '../../shared/defaults';

export class WebSocketFlvTransport extends TypedEmitter<ITransportEvents> implements ITransport {

  // WebSocket 使用 arraybuffer 接收，避免 Blob 转换带来的额外延迟和内存拷贝。
  readonly url: string;
  /** 稳定的播放实例标识；用于计算确定性的重连抖动。 */
  readonly playerId: string;

  private ws: WebSocket | null = null;
  private opts: Required<Pick<SourceOptions, 'autoReconnect' | 'maxReconnectAttempts' | 'reconnectDelayMs'>>;

  // 统计信息
  private stats: TransportStats = {
    bytesReceived: 0,
    packetsReceived: 0,
    reconnectCount: 0,
    bitrateBps: 0,
  };

  // 重连
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = false;
  private openResolve: (() => void) | null = null;
  private openReject: ((err: TransportErrorPayload) => void) | null = null;

  // 比特率平滑
  private lastBytesSampleAt = 0;
  private lastBytesSample = 0;

  constructor(url: string, playerId: string, opts: SourceOptions) {
    super();
    this.url = url;
    this.playerId = playerId;
    this.opts = {
      autoReconnect: opts.autoReconnect ?? true,
      maxReconnectAttempts: opts.maxReconnectAttempts ?? 5,
      reconnectDelayMs: opts.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS,
    };
  }

  connect(): Promise<void> {
    this.closedByUser = false;
    return new Promise<void>((resolve, reject) => {
      this.rejectPendingOpen('A newer WebSocket connection replaced the pending connection');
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
      };

      ws.onerror = () => {
        // `error` 事件会先于 `close` 发生，且通常没有有用的细节。
        // 这里先报告通用连接失败，后续 `close` 事件再根据重试预算决定进入
        // `reconnecting` 还是 `error`。
        const payload = this.makeError(ErrorCode.WS_FLV_CONNECT_FAILED,
          `WebSocket error: ${this.url}`, { url: this.url });
        this.emit('error', payload);
        this.openReject?.(payload);
        this.openReject = null;
        this.openResolve = null;
      };

      ws.onclose = (e) => {
        const reason = e.reason || `code=${e.code}`;
        if (this.ws !== ws) return;
        const willReconnect = !this.closedByUser
          && this.opts.autoReconnect
          && !reconnectExhausted(this.reconnectAttempts, this.opts.maxReconnectAttempts);
        this.emit('close', {
          reason,
          code: e.code,
          wasClean: e.wasClean,
          willReconnect,
        });
        this.ws = null;
        this.rejectPendingOpen(`WebSocket closed before opening: ${reason}`);
        if (!this.closedByUser && this.opts.autoReconnect) {
          this.scheduleReconnect(e.code, reason);
        }
      };
    });
  }

  async close(reason?: string): Promise<void> {
    this.closedByUser = true;
    this.rejectPendingOpen(reason ?? 'WebSocket connection was closed by the client');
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

  private onBytes(bytes: Uint8Array): void {
    this.stats.bytesReceived += bytes.length;
    this.stats.packetsReceived += 1;
    // 让协议解析器先统计当前帧，保证收包总数与分类计数使用同一采样点。
    this.emit('data', bytes);

    const now = performance.now();
    const dt = now - this.lastBytesSampleAt;
    if (dt >= 1000) {
      const dBytes = this.stats.bytesReceived - this.lastBytesSample;
      const bitrate = (dBytes * 8) / (dt / 1000);
      // 指数平滑
      this.stats.bitrateBps = this.stats.bitrateBps === 0
        ? bitrate
        : 0.8 * this.stats.bitrateBps + 0.2 * bitrate;
      this.lastBytesSample = this.stats.bytesReceived;
      this.lastBytesSampleAt = now;
      this.emit('stats', { ...this.stats });
    }
  }

  private scheduleReconnect(closeCode: number, reason: string): void {
    if (reconnectExhausted(this.reconnectAttempts, this.opts.maxReconnectAttempts)) {
      const payload = this.makeError(ErrorCode.WS_FLV_RECONNECT_EXHAUSTED,
        `Reconnect exhausted after ${this.reconnectAttempts} attempts: ${reason}`,
        { attempts: this.reconnectAttempts, closeCode });
      this.emit('error', payload);
      return;
    }
    this.reconnectAttempts++;
    const delay = reconnectDelayMs(this.playerId, this.opts.reconnectDelayMs, this.reconnectAttempts);
    this.stats.reconnectCount++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => { /* onclose 中会重试 */ });
    }, delay);
  }

  private rejectPendingOpen(message: string): void {
    if (!this.openReject) return;
    const payload = this.makeError(ErrorCode.WS_FLV_CONNECT_FAILED, message, {
      url: this.url,
      aborted: this.closedByUser,
    });
    this.openReject(payload);
    this.openReject = null;
    this.openResolve = null;
  }

  /**
   * 构造结构化传输错误。这里特意不抛出 Error，
   * 以便整个链路保持类型化。
   */
  private makeError(code: ErrorCode, message: string, detail?: unknown): TransportErrorPayload {
    return { code, message, detail };
  }
}
