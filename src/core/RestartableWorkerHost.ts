export interface RestartableWorkerHostOptions<TOutbound> {
  createWorker: () => Worker;
  hasConsumers: () => boolean;
  replayState: (worker: Worker) => void;
  onMessage: (message: TOutbound) => void;
  onStaleMessage?: (message: TOutbound) => void;
  onFailure: (message: string) => void;
  isHealthyMessage?: (message: TOutbound) => boolean;
  maxRestarts?: number;
  restartBaseDelayMs?: number;
  restartMaxDelayMs?: number;
  workerErrorMessage: string;
  messageErrorMessage: string;
}

/**
 * 共享 Worker 的通用生命周期宿主。
 *
 * 只负责 Worker 创建、代际隔离、崩溃通知、指数退避重启和空闲释放；
 * 各 Hub 仍自行维护播放实例状态、消息路由和崩溃后的业务恢复语义。
 */
export class RestartableWorkerHost<TInbound, TOutbound> {
  private worker: Worker | null = null;
  private generation = 0;
  private restartAttempts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: RestartableWorkerHostOptions<TOutbound>) {}

  post(message: TInbound, transfer: Transferable[] = []): void {
    const worker = this.ensureWorker();
    if (!worker) return;
    try {
      worker.postMessage(message, transfer);
    } catch (error) {
      this.handleFailure(worker, error instanceof Error ? error.message : String(error));
    }
  }

  ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    const maxRestarts = this.options.maxRestarts ?? 3;
    if (this.restartTimer !== null || !this.options.hasConsumers()
      || this.restartAttempts >= maxRestarts) return null;
    return this.createWorker();
  }

  release(): void {
    if (this.restartTimer !== null) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.worker?.terminate();
    this.worker = null;
    this.generation += 1;
    this.restartAttempts = 0;
  }

  private createWorker(): Worker {
    const worker = this.options.createWorker();
    const generation = ++this.generation;
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<TOutbound>) => {
      if (generation !== this.generation || this.worker !== worker) {
        this.options.onStaleMessage?.(event.data);
        return;
      }
      if (this.options.isHealthyMessage?.(event.data)) this.restartAttempts = 0;
      this.options.onMessage(event.data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.handleFailure(worker, event.message || this.options.workerErrorMessage);
    };
    worker.onmessageerror = () => {
      this.handleFailure(worker, this.options.messageErrorMessage);
    };
    this.options.replayState(worker);
    return worker;
  }

  private handleFailure(worker: Worker, message: string): void {
    if (this.worker !== worker) return;
    worker.terminate();
    this.worker = null;
    this.generation += 1;
    this.options.onFailure(message);

    const maxRestarts = this.options.maxRestarts ?? 3;
    if (!this.options.hasConsumers() || this.restartAttempts >= maxRestarts) return;
    this.restartAttempts += 1;
    const baseDelay = this.options.restartBaseDelayMs ?? 250;
    const maxDelay = this.options.restartMaxDelayMs ?? 2_000;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.options.hasConsumers()) this.createWorker();
    }, Math.min(baseDelay * 2 ** (this.restartAttempts - 1), maxDelay));
  }
}
