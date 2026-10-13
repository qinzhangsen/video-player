// 传输层统一接口，屏蔽 WebSocket、HTTP 等来源的差异。
import type { TransportStats } from '../shared/stats';
import type { ErrorCode } from '../shared/error-code';
import { TypedEventEmitter } from '../shared/TypedEventEmitter';

/**
 * 传输层使用的最小事件发射器接口。
 * 每次调用 `on()` 都会返回取消订阅函数。
 *
 * `data` 携带从网络收到的原始字节(FLV / TS / 裸 H.264 等),由 demuxer 在
 * transport.worker 内部消费。
 */
type Listener<T> = (data: T) => void;

/**
 * 结构化传输错误。调用方可以根据 `code` 分支执行告警和恢复；
 * `detail` 携带协议相关上下文（HTTP 状态、WebSocket 关闭码等）。
 */
export interface TransportErrorPayload {
  code: ErrorCode;
  message: string;
  detail?: unknown;
}

export interface ITransportEvents {
  data: Uint8Array;
  stats: TransportStats;
  error: TransportErrorPayload;
  open: void;
  close: {
    reason: string;
    code: number;
    wasClean: boolean;
    willReconnect: boolean;
  };
}

export interface ITransport {
  readonly url: string;
  /** 稳定的播放实例标识；用于计算确定性的重连抖动。 */
  readonly playerId: string;

  connect(): Promise<void>;
  close(reason?: string): Promise<void>;

  on<E extends keyof ITransportEvents>(event: E, listener: Listener<ITransportEvents[E]>): () => void;

}

export class TypedEmitter<TEvents extends object> extends TypedEventEmitter<TEvents> {
  constructor() {
    super('transport');
  }
}
