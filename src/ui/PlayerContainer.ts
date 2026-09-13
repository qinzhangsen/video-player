/**
 * PlayerContainer:负责 DOM 布局。
 *
 * 职责:
 * - 在传入的 root 上挂一个“舞台”层（stage），将 video/canvas 元素插入其中。
 * - 提供 overlayContainer / controlBarContainer / watermarkContainer 三个挂点,
 *   由 PlayerOverlays / PlayerControlBar / PlayerWatermark 自己填充内容。
 * - 自适应 ResizeObserver:容器尺寸变化时把内部 video/canvas 调整到对应大小。
 * - 提供 requestFullscreen/quitFullscreen():代理浏览器全屏 API。
 * - 销毁:卸载所有 DOM 节点、停止 ResizeObserver、解绑键盘事件。
 *
 * 注意:
 * - 内部不再创建"vanilla HTMLVideoElement 后挂在 stage 里"。video 元素的创建/销毁由 Player
 *   持有(slot.video 的 owner),PlayerContainer 只管理 root / overlay 容器。
 * - 但 PlayerContainer 提供一个 adapter:如果 Player 决定使用 canvas 模式,PlayerContainer
 *   会插入一个 canvas 元素供 slot 使用(canvas 也是由 slot 持有)。
 */

import type { PlayerLanguage } from './i18n/player';

export interface PlayerContainerOptions {
  root: HTMLElement;
  controls: boolean;
  showLogo: boolean;
  logoUrl?: string;
  language: PlayerLanguage;
  zIndex: number;
}

export class PlayerContainer {
  readonly root: HTMLElement;
  readonly stage: HTMLDivElement;
  readonly overlayContainer: HTMLDivElement;
  readonly controlBarContainer: HTMLDivElement;
  readonly watermarkContainer: HTMLDivElement;
  readonly logoContainer: HTMLDivElement;
  readonly bandwidthContainer: HTMLDivElement;

  private resizeObserver: ResizeObserver | null = null;
  private fullscreenListeners: Set<() => void> = new Set();
  private fullscreenChangeHandler: (() => void) | null = null;
  private videoElement: HTMLVideoElement | null = null;
  private canvasElement: HTMLCanvasElement | null = null;
  private language: PlayerLanguage;
  private logoUrl: string | null = null;
  private disposed = false;

  constructor(opts: PlayerContainerOptions) {
    this.root = opts.root;
    this.language = opts.language;
    this.root.classList.add('hq-player');
    this.root.dataset['controls'] = opts.controls ? 'auto' : 'hidden';

    this.stage = document.createElement('div');
    this.stage.className = 'hq-player__stage';
    this.root.appendChild(this.stage);

    this.overlayContainer = document.createElement('div');
    this.overlayContainer.className = 'hq-player__overlay';
    this.root.appendChild(this.overlayContainer);

    this.controlBarContainer = document.createElement('div');
    this.controlBarContainer.className = 'hq-player__controlbar';
    // 注:控制条本身的内容由 PlayerControlBar 填充;这里只占位防止最底部出现闪动。
    this.root.appendChild(this.controlBarContainer);

    this.watermarkContainer = document.createElement('div');
    this.watermarkContainer.className = 'hq-player__watermark';
    this.watermarkContainer.style.display = 'none';
    this.root.appendChild(this.watermarkContainer);

    this.logoContainer = document.createElement('div');
    this.logoContainer.className = 'hq-player__logo';
    this.logoContainer.style.display = 'none';
    this.root.appendChild(this.logoContainer);

    this.bandwidthContainer = document.createElement('div');
    this.bandwidthContainer.className = 'hq-player__bandwidth';
    this.bandwidthContainer.style.display = 'none';
    this.root.appendChild(this.bandwidthContainer);

    if (opts.showLogo && opts.logoUrl) {
      this.setLogo(opts.logoUrl);
    }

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

  setControls(visible: boolean, mode: 'auto' | 'always' | 'hidden'): void {
    this.root.dataset['controls'] = mode === 'always' ? 'always' : visible ? 'auto' : 'hidden';
  }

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

  setLogo(url: string | null): void {
    this.logoUrl = url;
    if (!url) {
      this.logoContainer.style.display = 'none';
      this.logoContainer.innerHTML = '';
      return;
    }
    this.logoContainer.style.display = '';
    this.logoContainer.innerHTML = `<img src="${url}" alt="logo" />`;
  }

  setBandwidth(text: string | null): void {
    if (!text) {
      this.bandwidthContainer.style.display = 'none';
      this.bandwidthContainer.textContent = '';
      return;
    }
    this.bandwidthContainer.style.display = '';
    this.bandwidthContainer.textContent = text;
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

  /** 设置语言;子模块(PlayerControlBar / PlayerOverlays)在 mount 时已经看过一次,后续切换请重新 mount。 */
  setLanguage(lang: PlayerLanguage): void {
    this.language = lang;
  }

  getLanguage(): PlayerLanguage { return this.language; }

  getLogoUrl(): string | null { return this.logoUrl; }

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
    delete this.root.dataset['controls'];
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
