/**
 * PlayerContainer:负责 DOM 布局。
 *
 * 职责:
 * - 在传入的 root 上挂一个"舞台"层（stage），将 video/canvas 元素插入其中。
 * - 提供 requestFullscreen/quitFullscreen():代理浏览器全屏 API。
 * - 销毁:卸载所有 DOM 节点、停止 ResizeObserver、解绑全屏监听。
 */

export interface PlayerContainerOptions {
  root: HTMLElement;
  zIndex: number;
}

export class PlayerContainer {
  readonly root: HTMLElement;
  readonly stage: HTMLDivElement;

  private resizeObserver: ResizeObserver | null = null;
  private fullscreenListeners: Set<() => void> = new Set();
  private fullscreenChangeHandler: (() => void) | null = null;
  private videoElement: HTMLVideoElement | null = null;
  private canvasElement: HTMLCanvasElement | null = null;
  private disposed = false;

  constructor(opts: PlayerContainerOptions) {
    this.root = opts.root;
    this.root.classList.add('hq-player');

    this.stage = document.createElement('div');
    this.stage.className = 'hq-player__stage';
    this.root.appendChild(this.stage);

    this.installResizeObserver();
    this.installFullscreenListeners();
  }

  /** 供 Player 设置 video 元素(用于 attach 到 MonitorSlot);返回旧元素(用于回收)。 */
  setVideoElement(v: HTMLVideoElement | null): HTMLVideoElement | null {
    const prev = this.videoElement;
    if (v && v !== this.videoElement) {
      this.stage.appendChild(v);
    } else if (!v && this.videoElement) {
      this.videoElement.remove();
    }
    this.videoElement = v;
    return prev;
  }

  setCanvasElement(c: HTMLCanvasElement | null): HTMLCanvasElement | null {
    const prev = this.canvasElement;
    if (c && c !== this.canvasElement) {
      this.stage.appendChild(c);
    } else if (!c && this.canvasElement) {
      this.canvasElement.remove();
    }
    this.canvasElement = c;
    return prev;
  }

  getVideoElement(): HTMLVideoElement | null { return this.videoElement; }
  getCanvasElement(): HTMLCanvasElement | null { return this.canvasElement; }

  setRotate(deg: number): void {
    this.root.dataset['rotate'] = String(deg);
  }

  setScale(scale: number): void {
    this.root.dataset['scale'] = String(scale);
    const target = this.videoElement ?? this.canvasElement;
    if (target) {
      target.style.transform = `scale(${scale})`;
    }
  }

  setBandwidth(_text: string | null): void {
    // 带宽显示:如果需要可以在stage上方叠加显示
    // 暂时保留简单实现
  }

  setFullscreen(flag: boolean): void {
    this.root.dataset['fullscreen'] = flag ? 'true' : 'false';
  }

  async requestFullscreen(): Promise<void> {
    const el = this.root as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
      msRequestFullscreen?: () => Promise<void> | void;
      mozRequestFullScreen?: () => Promise<void> | void;
    };
    const req = el.requestFullscreen ?? el.webkitRequestFullscreen ?? el.msRequestFullscreen ?? el.mozRequestFullScreen;
    if (!req) throw new Error('Fullscreen API unsupported');
    await req.call(el);
  }

  async quitFullscreen(): Promise<void> {
    const fn = (document as Document & {
      webkitExitFullscreen?: () => Promise<void> | void;
      msExitFullscreen?: () => Promise<void> | void;
      mozCancelFullScreen?: () => Promise<void> | void;
    }).exitFullscreen
      ?? (document as Document & { webkitExitFullscreen?: () => Promise<void> | void }).webkitExitFullscreen
      ?? (document as Document & { msExitFullscreen?: () => Promise<void> | void }).msExitFullscreen
      ?? (document as Document & { mozCancelFullScreen?: () => Promise<void> | void }).mozCancelFullScreen;
    if (fn) await fn.call(document);
  }

  isFullscreen(): boolean {
    return Boolean(
      document.fullscreenElement === this.root
      || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement === this.root,
    );
  }

  onFullscreenChange(cb: () => void): () => void {
    this.fullscreenListeners.add(cb);
    return () => this.fullscreenListeners.delete(cb);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const ownsRoot = this.root.dataset['hqPlayerOwned'] === '1';
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.fullscreenListeners.clear();
    if (this.fullscreenChangeHandler) {
      document.removeEventListener('fullscreenchange', this.fullscreenChangeHandler);
      document.removeEventListener('webkitfullscreenchange', this.fullscreenChangeHandler as EventListener);
      this.fullscreenChangeHandler = null;
    }
    if (this.videoElement) this.videoElement.remove();
    if (this.canvasElement) this.canvasElement.remove();
    // 保留 root(classList .hq-player)以便上层复用时不报错;但清空所有 hq-player__ 子节点。
    while (this.root.firstChild) this.root.removeChild(this.root.firstChild);
    this.root.classList.remove('hq-player');
    delete this.root.dataset['fullscreen'];
    delete this.root.dataset['rotate'];
    delete this.root.dataset['scale'];
    if (ownsRoot) {
      // resolveContainer() 为普通 DIV 宿主创建的内部包装节点属于 Player。
      // 将它一并移除，确保 destroy() 后可以在同一宿主中干净地重新创建。
      this.root.remove();
    }
  }

  private installResizeObserver(): void {
    if (typeof ResizeObserver === 'undefined') return;
    this.resizeObserver = new ResizeObserver(() => {
      // Stage 总是 100%,由 CSS 控制。这里不用做任何事情,只在 video/canvas
      // 需要重新触发 slot.resize() 时通知调用方。
    });
    this.resizeObserver.observe(this.root);
  }

  private installFullscreenListeners(): void {
    const onChange = () => this.fullscreenListeners.forEach((cb) => cb());
    this.fullscreenChangeHandler = onChange;
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange as EventListener);
  }
}
