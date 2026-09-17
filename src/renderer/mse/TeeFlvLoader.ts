import mpegts from 'mpegts.js';

export type FlvChunkObserver = (bytes: Uint8Array) => void;

/**
 * 创建 mpegts.js 自定义 Loader 构造器。Loader 只建立一次网络连接，并在把原始
 * FLV 字节交给 mpegts.js 前同步通知音频旁路，实现 MSE 视频与 G.711 音频共用连接。
 *
 * 返回的类捕获当前播放器实例的 observer，因此调用方必须关闭 `enableWorker`；函数和
 * 闭包不能通过 postMessage 被结构化克隆到 mpegts 的 transmux Worker。
 */
export function createTeeFlvLoader(observer: FlvChunkObserver): mpegts.CustomLoaderConstructor {
  return class TeeFlvLoader extends mpegts.BaseLoader {
    private socket: WebSocket | null = null;
    private abortController: AbortController | null = null;
    private receivedLength = 0;
    private requestAborted = false;
    private readonly config: mpegts.Config;

    constructor(_seekHandler: mpegts.SeekHandler, config: mpegts.Config) {
      super('tee-flv-loader');
      this.config = config;
      this._needStash = true;
    }

    open(dataSource: mpegts.MediaSegment): void {
      const url = dataSource.url;
      if (!url) {
        this.fail(mpegts.LoaderErrors.EXCEPTION, -1, 'TeeFlvLoader requires a source URL');
        return;
      }
      this.requestAborted = false;
      this.receivedLength = 0;
      if (/^wss?:/i.test(url)) {
        this.openWebSocket(url);
      } else {
        void this.openFetch(url, dataSource);
      }
    }

    abort(): void {
      this.requestAborted = true;
      const socket = this.socket;
      this.socket = null;
      if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) {
        socket.close(1000, 'loader-abort');
      }
      this.abortController?.abort();
      this.abortController = null;
      this._status = mpegts.LoaderStatus.kComplete;
    }

    destroy(): void {
      this.abort();
      super.destroy();
    }

    private openWebSocket(url: string): void {
      try {
        const socket = new WebSocket(url);
        socket.binaryType = 'arraybuffer';
        this.socket = socket;
        this._status = mpegts.LoaderStatus.kConnecting;
        socket.onopen = () => {
          if (!this.requestAborted) this._status = mpegts.LoaderStatus.kBuffering;
        };
        socket.onmessage = (event) => {
          if (this.requestAborted) return;
          if (!(event.data instanceof ArrayBuffer)) {
            this.fail(mpegts.LoaderErrors.EXCEPTION, -1, 'WS-FLV returned a non-binary message');
            return;
          }
          this.dispatch(event.data);
        };
        socket.onerror = () => {
          if (!this.requestAborted) {
            this.fail(mpegts.LoaderErrors.EXCEPTION, -1, `WebSocket error: ${url}`);
          }
        };
        socket.onclose = () => {
          this.socket = null;
          if (this.requestAborted) return;
          this._status = mpegts.LoaderStatus.kComplete;
          this.onComplete?.(0, Math.max(0, this.receivedLength - 1));
        };
      } catch (error) {
        this.fail(
          mpegts.LoaderErrors.EXCEPTION,
          -1,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    private async openFetch(url: string, dataSource: mpegts.MediaSegment): Promise<void> {
      const controller = new AbortController();
      // mpegts 运行时会把顶层请求选项复制到 segment，但 1.8.2 的声明文件未包含这两个字段。
      const requestOptions = dataSource as mpegts.MediaSegment & {
        cors?: boolean;
        withCredentials?: boolean;
      };
      this.abortController = controller;
      this._status = mpegts.LoaderStatus.kConnecting;
      try {
        const response = await fetch(url, {
          method: 'GET',
          mode: requestOptions.cors === false ? 'same-origin' : 'cors',
          credentials: requestOptions.withCredentials ? 'include' : 'same-origin',
          headers: this.config.headers,
          referrerPolicy: this.config.referrerPolicy,
          signal: controller.signal,
        });
        if (!response.ok) {
          this.fail(
            mpegts.LoaderErrors.HTTP_STATUS_CODE_INVALID,
            response.status,
            `HTTP-FLV request failed (${response.status})`,
          );
          return;
        }
        const length = Number(response.headers.get('content-length'));
        if (Number.isFinite(length) && length > 0) this.onContentLengthKnown?.(length);
        this._status = mpegts.LoaderStatus.kBuffering;

        if (!response.body) {
          this.dispatch(await response.arrayBuffer());
        } else {
          const reader = response.body.getReader();
          while (!this.requestAborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            // ReadableStream 的 Uint8Array 可能只是更大 ArrayBuffer 的一个视图。
            const chunk = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
            this.dispatch(chunk);
          }
        }
        if (!this.requestAborted) {
          this._status = mpegts.LoaderStatus.kComplete;
          this.onComplete?.(0, Math.max(0, this.receivedLength - 1));
        }
      } catch (error) {
        if (!this.requestAborted && !(error instanceof DOMException && error.name === 'AbortError')) {
          this.fail(
            mpegts.LoaderErrors.EXCEPTION,
            -1,
            error instanceof Error ? error.message : String(error),
          );
        }
      } finally {
        if (this.abortController === controller) this.abortController = null;
      }
    }

    private dispatch(buffer: ArrayBuffer): void {
      const byteStart = this.receivedLength;
      this.receivedLength += buffer.byteLength;
      try {
        // observer 内部会保留未完整的 FLV Tag，因此必须在 mpegts 消费前同步调用。
        observer(new Uint8Array(buffer));
      } catch (error) {
        // 音频旁路是非关键路径；解码异常不能阻断视频 SourceBuffer。
        console.error('[mse-g711] audio side-channel failed', error);
      }
      this.onDataArrival?.(buffer, byteStart, this.receivedLength);
    }

    private fail(errorType: string, code: number, msg: string): void {
      this._status = mpegts.LoaderStatus.kError;
      this.onError?.(errorType as unknown as mpegts.LoaderErrors, { code, msg });
    }
  };
}
