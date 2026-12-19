/**
 * WebRTC DataChannel 通用控制传输层。
 *
 * 本模块只负责通道生命周期、请求关联、超时重发和响应校验，
 * 不实现 switchStream 等具体业务命令。具体命令由管理平台调用 request() 自行封装。
 */

import type { WebRtcDataChannelControlOptions } from '../shared/webrtc-control';

// 类型定义位于 shared，此处保留同名导出以维持既有导入路径。
export type { WebRtcDataChannelControlOptions } from '../shared/webrtc-control';

export const WEBRTC_CONTROL_LABEL = 'hq-video-control';
export const WEBRTC_CONTROL_PROTOCOL = 'hq-video-control.v1';

export type WebRtcControlStatus = 'connecting' | 'open' | 'closed' | 'error';

/** DataChannel label/protocol 必须是不超过 65535 字节的非空字符串。 */
function resolveChannelValue(value: string | undefined, fallback: string, field: 'label' | 'protocol'): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length === 0) {
    throw new WebRtcControlError(`Invalid WebRTC control channel ${field}`);
  }
  if (new TextEncoder().encode(value).byteLength > 65_535) {
    throw new WebRtcControlError(`WebRTC control channel ${field} exceeds 65535 bytes`);
  }
  return value;
}

/** 解析控制通道 label；未配置时保持与旧版本一致的默认值。 */
export function resolveWebRtcControlLabel(label?: string): string {
  return resolveChannelValue(label, WEBRTC_CONTROL_LABEL, 'label');
}

/** 解析控制通道子协议；未配置时保持与旧版本一致的默认值。 */
export function resolveWebRtcControlProtocol(protocol?: string): string {
  return resolveChannelValue(protocol, WEBRTC_CONTROL_PROTOCOL, 'protocol');
}

export interface WebRtcControlRequest {
  command: string;
  params?: Record<string, unknown>;
}

export interface WebRtcControlResponse<T = unknown> {
  type: 'response';
  requestId: string;
  command: string;
  code: number;
  msg?: string;
  data: T | null;
}

export interface WebRtcControlState {
  status: WebRtcControlStatus;
  lastError?: WebRtcControlError;
  /** 本地正在等待结果的请求；不作为业务消息字段发送给设备。 */
  pendingRequestId?: string;
  /** 已发送但结果未确认时阻止后续请求，避免设备并发执行变更。 */
  outcomeUnknown?: boolean;
}

export interface WebRtcControlEvent {
  type: 'event';
  event: string;
  data: unknown;
}

export interface WebRtcControlResult {
  response: WebRtcControlResponse;
  /** 请求 Promise 已超时后才收到的响应，管理平台仍应按实际结果更新业务状态。 */
  late: boolean;
}

export interface WebRtcControl {
  readonly state: WebRtcControlState;
  request<T = unknown>(request: WebRtcControlRequest): Promise<WebRtcControlResponse<T>>;
  onStateChange(listener: (state: WebRtcControlState) => void): () => void;
  onResponse(listener: (result: WebRtcControlResult) => void): () => void;
  onEvent(listener: (event: WebRtcControlEvent) => void): () => void;
}

interface PendingRequest {
  requestId: string;
  command: string;
  payload: string;
  resolve: (response: WebRtcControlResponse) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
  retryCount: number;
  startedAt: number;
  sent: boolean;
  timedOut: boolean;
}

/** 控制传输层错误；设备业务 code 保留在正常 response 中，由管理平台自行判断。 */
export class WebRtcControlError extends Error {
  readonly outcomeUnknown: boolean;

  constructor(message: string, outcomeUnknown = false) {
    super(message);
    this.name = 'WebRtcControlError';
    this.outcomeUnknown = outcomeUnknown;
  }
}

/** 一个 DataChannel 对应一个 PeerConnection 播放实例。 */
export class WebRtcControlChannel implements WebRtcControl {
  readonly label: string;
  readonly protocol: string;

  private readonly channel: RTCDataChannel;
  private readonly options: Required<Pick<
    WebRtcDataChannelControlOptions,
    'requestTimeoutMs' | 'retryWindowMs' | 'maxRetryCount'
  >>;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<(state: WebRtcControlState) => void>();
  private readonly responseListeners = new Set<(result: WebRtcControlResult) => void>();
  private readonly eventListeners = new Set<(event: WebRtcControlEvent) => void>();
  private operationQueue: Promise<void> = Promise.resolve();
  private currentState: WebRtcControlState = { status: 'connecting' };
  private disposed = false;

  constructor(channel: RTCDataChannel, options: WebRtcDataChannelControlOptions = {}) {
    this.channel = channel;
    // 以实际创建的通道为准，支持按设备固件覆盖 label/protocol。
    this.label = channel.label || WEBRTC_CONTROL_LABEL;
    this.protocol = channel.protocol || WEBRTC_CONTROL_PROTOCOL;
    this.options = {
      requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
      retryWindowMs: options.retryWindowMs ?? 60_000,
      maxRetryCount: options.maxRetryCount ?? 1,
    };
    if (!Number.isFinite(this.options.requestTimeoutMs) || this.options.requestTimeoutMs <= 0
      || this.options.requestTimeoutMs > 2_147_483_647
      || !Number.isFinite(this.options.retryWindowMs) || this.options.retryWindowMs <= 0
      || this.options.retryWindowMs > 60_000
      || !Number.isSafeInteger(this.options.maxRetryCount) || this.options.maxRetryCount < 0) {
      throw new WebRtcControlError('Invalid WebRTC control timeout or retry options');
    }

    channel.onopen = () => this.setState({ status: 'open' });
    channel.onmessage = (event) => this.handleMessage(event.data);
    channel.onerror = () => this.terminate('error', new WebRtcControlError('WebRTC DataChannel error'));
    channel.onclose = () => this.terminate('closed', new WebRtcControlError('WebRTC DataChannel closed'));

    if (channel.readyState === 'open') this.setState({ status: 'open' });
    else if (channel.readyState === 'closed' || channel.readyState === 'closing') this.setState({ status: 'closed' });
  }

  get state(): WebRtcControlState {
    return { ...this.currentState };
  }

  onStateChange(listener: (state: WebRtcControlState) => void): () => void {
    if (this.disposed) { this.notify(listener, this.state); return () => undefined; }
    this.listeners.add(listener);
    this.notify(listener, this.state);
    return () => this.listeners.delete(listener);
  }

  onResponse(listener: (result: WebRtcControlResult) => void): () => void {
    if (!this.disposed) this.responseListeners.add(listener);
    return () => this.responseListeners.delete(listener);
  }

  onEvent(listener: (event: WebRtcControlEvent) => void): () => void {
    if (!this.disposed) this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  request<T = unknown>(request: WebRtcControlRequest): Promise<WebRtcControlResponse<T>> {
    if (this.disposed) return Promise.reject(new WebRtcControlError('WebRTC control channel disposed'));
    if (!request || typeof request.command !== 'string' || !request.command.trim()) {
      return Promise.reject(new WebRtcControlError('Control command is required'));
    }

    // 入队时冻结消息，防止等待前一个操作期间外部修改 params，导致发出的目标发生变化。
    const requestId = createRequestId();
    const command = request.command;
    let payload: string;
    try {
      if (request.params !== undefined && (!request.params || typeof request.params !== 'object'
        || Array.isArray(request.params))) throw new Error('Control params must be an object');
      payload = JSON.stringify({ type: 'request', requestId, command, params: request.params ?? {} });
      if (new TextEncoder().encode(payload).byteLength > 16 * 1024) {
        throw new Error('WebRTC control message exceeds 16 KiB');
      }
    } catch (error) {
      return Promise.reject(new WebRtcControlError(error instanceof Error ? error.message : String(error)));
    }

    // 协议要求同一个播放会话最多执行一个变更操作；队列保证连续调用不会并发发送。
    const run = this.operationQueue.then(() => this.executeRequest<T>(requestId, command, payload));
    this.operationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminate('closed', new WebRtcControlError('WebRTC control channel disposed'));
    this.listeners.clear();
    this.responseListeners.clear();
    this.eventListeners.clear();
    this.channel.onopen = null;
    this.channel.onmessage = null;
    this.channel.onerror = null;
    this.channel.onclose = null;
    if (this.channel.readyState === 'open' || this.channel.readyState === 'connecting') {
      try { this.channel.close(); } catch { /* 忽略关闭异常 */ }
    }
  }

  private async executeRequest<T>(requestId: string, command: string, payload: string): Promise<WebRtcControlResponse<T>> {
    if (this.pending.size > 0) {
      throw new WebRtcControlError('Previous control request result is unconfirmed', true);
    }
    await this.waitUntilOpen();

    return new Promise<WebRtcControlResponse<T>>((resolve, reject) => {
      const pending: PendingRequest = {
        requestId,
        command,
        payload,
        resolve: resolve as (response: WebRtcControlResponse) => void,
        reject,
        timer: null,
        retryCount: 0,
        startedAt: performance.now(),
        sent: false,
        timedOut: false,
      };
      this.pending.set(requestId, pending);
      this.sendPending(pending);
    });
  }

  private async waitUntilOpen(): Promise<void> {
    if (this.disposed || this.currentState.status === 'closed' || this.currentState.status === 'error') {
      throw new WebRtcControlError('WebRTC control channel is not available');
    }
    if (this.channel.readyState === 'open') return;
    if (this.channel.readyState === 'closed' || this.channel.readyState === 'closing') {
      throw new WebRtcControlError('WebRTC DataChannel is not available');
    }

    await new Promise<void>((resolve, reject) => {
      const finish = (error?: WebRtcControlError) => {
        clearTimeout(timer);
        this.listeners.delete(onState);
        if (error) reject(error);
        else resolve();
      };
      const onState = (state: WebRtcControlState) => {
        if (state.status === 'open') finish();
        else if (state.status === 'closed' || state.status === 'error') {
          finish(new WebRtcControlError('WebRTC DataChannel closed before opening'));
        }
      };
      const timer = setTimeout(() => finish(new WebRtcControlError('WebRTC DataChannel open timeout')),
        this.options.requestTimeoutMs);
      this.listeners.add(onState);
    });
  }

  private sendPending(pending: PendingRequest): void {
    if (this.disposed || this.currentState.status === 'error' || this.currentState.status === 'closed'
      || this.channel.readyState !== 'open') {
      this.failSend(pending, 'WebRTC DataChannel is not open');
      return;
    }
    if (this.channel.bufferedAmount + new TextEncoder().encode(pending.payload).byteLength > 64 * 1024) {
      this.failSend(pending, 'WebRTC DataChannel send buffer is full');
      return;
    }
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => this.handleTimeout(pending), this.options.requestTimeoutMs);
    try {
      this.channel.send(pending.payload);
      pending.sent = true;
      if (this.pending.has(pending.requestId)) this.setState({ ...this.state, pendingRequestId: pending.requestId });
    } catch (error) {
      this.failSend(pending, error instanceof Error ? error.message : String(error));
    }
  }

  private failSend(pending: PendingRequest, message: string): void {
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.timer = null;
    if (pending.sent) this.markUncertain(pending, message);
    else {
      this.pending.delete(pending.requestId);
      pending.reject(new WebRtcControlError(message));
    }
  }

  private markUncertain(pending: PendingRequest, message: string): void {
    pending.timedOut = true;
    const error = new WebRtcControlError(message, true);
    // 保留原请求关联用于接收迟到响应；确认前不允许队列继续向设备发送变更。
    this.setState({ ...this.state, pendingRequestId: pending.requestId, outcomeUnknown: true, lastError: error });
    pending.reject(error);
  }

  private handleTimeout(pending: PendingRequest): void {
    if (!this.pending.has(pending.requestId)) return;
    pending.timer = null;
    const elapsed = performance.now() - pending.startedAt;
    if (pending.retryCount < this.options.maxRetryCount && elapsed < this.options.retryWindowMs) {
      pending.retryCount += 1;
      // 重发原始字符串，保证 requestId 和请求参数完全一致，设备可以安全去重。
      this.sendPending(pending);
      return;
    }
    this.markUncertain(pending, 'WebRTC control request timed out: ' + pending.command);
  }

  private handleMessage(raw: unknown): void {
    if (this.disposed || typeof raw !== 'string' || new TextEncoder().encode(raw).byteLength > 16 * 1024) return;
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (isControlEvent(message)) {
      for (const listener of this.eventListeners) this.notify(listener, message);
      return;
    }
    if (!isControlResponse(message)) return;
    const pending = this.pending.get(message.requestId);
    if (!pending || pending.command !== message.command) return;
    this.pending.delete(message.requestId);
    if (pending.timer !== null) clearTimeout(pending.timer);
    this.setState({ status: this.currentState.status });
    // code 是后端业务结果，通用传输层原样交给管理平台处理。
    pending.resolve(message);
    for (const listener of this.responseListeners) this.notify(listener, { response: message, late: pending.timedOut });
  }

  private rejectPending(error: WebRtcControlError): void {
    for (const pending of this.pending.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new WebRtcControlError(error.message, pending.sent));
    }
    this.pending.clear();
  }

  private setState(state: WebRtcControlState): void {
    this.currentState = state;
    for (const listener of this.listeners) this.notify(listener, this.state);
  }

  private terminate(status: 'error' | 'closed', error: WebRtcControlError): void {
    this.rejectPending(error);
    this.setState({ status, lastError: error });
  }

  private notify<T>(listener: (value: T) => void, value: T): void {
    try { listener(value); } catch { /* 监听方异常不影响控制通道 */ }
  }
}

function isControlResponse(value: unknown): value is WebRtcControlResponse {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<WebRtcControlResponse>;
  return message.type === 'response'
    && typeof message.requestId === 'string'
    && typeof message.command === 'string'
    && Number.isSafeInteger(message.code)
    && (message.msg === undefined || typeof message.msg === 'string')
    && Object.prototype.hasOwnProperty.call(message, 'data');
}

function isControlEvent(value: unknown): value is WebRtcControlEvent {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<WebRtcControlEvent>;
  return message.type === 'event' && typeof message.event === 'string'
    && Object.prototype.hasOwnProperty.call(message, 'data');
}

function createRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'r-' + crypto.randomUUID();
  }
  return 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}
