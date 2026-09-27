/**
 * 项目内部统一的强类型事件发射器。
 *
 * 每次订阅返回取消函数；监听器异常被隔离，避免一个业务回调中断其他监听器。
 */
export type TypedEventListener<T> = (payload: T) => void;

export class TypedEventEmitter<TEvents extends object> {
  private readonly listeners = new Map<keyof TEvents, Set<TypedEventListener<unknown>>>();

  constructor(private readonly logScope = 'emitter') {}

  on<K extends keyof TEvents>(event: K, listener: TypedEventListener<TEvents[K]>): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener as TypedEventListener<unknown>);
    return () => {
      this.listeners.get(event)?.delete(listener as TypedEventListener<unknown>);
    };
  }

  protected emit<K extends keyof TEvents>(event: K, payload: TEvents[K]): void {
    const eventListeners = this.listeners.get(event);
    if (!eventListeners) return;
    for (const listener of eventListeners) {
      try {
        (listener as TypedEventListener<TEvents[K]>)(payload);
      } catch (error) {
        console.error(`[${this.logScope}] listener for ${String(event)} threw`, error);
      }
    }
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}
