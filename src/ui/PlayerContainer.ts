/**
 * PlayerContainer:负责 DOM 布局。
 *
 * 职责:
 * - 在传入的 root 上挂一个"舞台"层（stage），将 video/canvas 元素插入其中。
 * - 提供 requestFullscreen/quitFullscreen():代理浏览器全屏 API。
 * - 销毁:卸载所有 DOM 节点、解绑全屏监听。
 */

export interface PlayerContainerOptions {
  root: HTMLElement;
}

export class PlayerContainer {
  readonly root: HTMLElement;
  readonly stage: HTMLDivElement;

  private fullscreenListeners: Set<() => void> = new Set();
  private fullscreenChangeHandler: (() => void) | null = null;
  private videoElement: HTMLVideoElement | null = null;
  private canvasElement: HTMLCanvasElement | null = null;
  private rotate = 0;
  private scale = 1;
  private disposed = false;

  constructor(opts: PlayerContainerOptions) {
    this.root = opts.root;
    this.root.classList.add('hq-player');

    this.stage = document.createElement('div');
    this.stage.className = 'hq-player__stage';
    this.root.appendChild(this.stage);

    this.installFullscreenListeners();
  }

  /** 供 Player 设置 video 元素(用于 attach 到 PlaybackEngine);返回旧元素(用于回收)。 */
  setVideoElement(v: HTMLVideoElement | null): HTMLVideoElement | null {
    const prev = this.videoElement;
    if (v && v !== this.videoElement) {
      this.stage.appendChild(v);
    } else if (!v && this.videoElement) {
      this.videoElement.remove();
    }
    this.videoElement = v;
    this.applyTransform();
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
    this.applyTransform();
    return prev;
  }

  getVideoElement(): HTMLVideoElement | null { return this.videoElement; }
  getCanvasElement(): HTMLCanvasElement | null { return this.canvasElement; }

  setRotate(deg: number): void {
    this.rotate = deg;
    this.root.dataset['rotate'] = String(deg);
    this.applyTransform();
  }

  setScale(scale: number): void {
    this.scale = scale;
    this.root.dataset['scale'] = String(scale);
    this.applyTransform();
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

  private installFullscreenListeners(): void {
    const onChange = () => this.fullscreenListeners.forEach((cb) => cb());
    this.fullscreenChangeHandler = onChange;
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange as EventListener);
  }

  private applyTransform(): void {
    const target = this.videoElement ?? this.canvasElement;
    if (target) target.style.transform = `rotate(${this.rotate}deg) scale(${this.scale})`;
  }
}
