/**
 * PlayerWatermark:浮层水印。
 *
 * 支持 text(文本)和 url(远程图片,可选);支持位置(posx/posy 0..1)、
 * 字号、颜色、透明度,以及 intervalMs 定时刷新(可配合 textGenerator 实现时间戳播报)。
 *
 * UI 节点挂在 PlayerContainer.watermarkContainer 上;
 * 通过 setWatermark(...) / clearWatermark() 控制。
 */

import type { PlayerWatermarkOptions } from '../core/PlayerOptions';

export class PlayerWatermark {
  private readonly container: HTMLElement;
  private node: HTMLElement | null = null;
  private timer: number | null = null;
  private current: PlayerWatermarkOptions | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  set(options: PlayerWatermarkOptions | null): void {
    if (!options) {
      this.clear();
      return;
    }
    this.current = options;
    this.rebuild();
    if (options.intervalMs && options.intervalMs > 0) {
      if (this.timer != null) window.clearInterval(this.timer);
      this.timer = window.setInterval(() => this.rebuild(), options.intervalMs);
    }
  }

  clear(): void {
    if (this.timer != null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.node) {
      this.node.remove();
      this.node = null;
    }
    this.container.style.display = 'none';
    this.container.innerHTML = '';
    this.current = null;
  }

  get(): PlayerWatermarkOptions | null {
    return this.current;
  }

  dispose(): void {
    this.clear();
  }

  private rebuild(): void {
    if (!this.current) return;
    const opts = this.current;
    const text = opts.textGenerator ? opts.textGenerator() : (opts.text ?? '');
    this.container.innerHTML = '';
    const node = document.createElement('div');
    node.className = 'hq-watermark-node';
    const fontSize = opts.fontSize ?? 14;
    const color = opts.color ?? 'rgba(255,255,255,0.7)';
    const alpha = opts.alpha ?? 1;
    node.style.color = color;
    node.style.opacity = String(alpha);
    node.style.fontSize = `${fontSize}px`;
    node.style.lineHeight = '1.2';
    if (opts.url) {
      const img = document.createElement('img');
      img.src = opts.url;
      img.alt = '';
      node.appendChild(img);
    } else {
      node.textContent = text;
    }
    const posx = opts.posx ?? 0.02;
    const posy = opts.posy ?? 0.96;
    if (posx <= 0.5) {
      node.style.left = `${posx * 100}%`;
    } else {
      node.style.right = `${(1 - posx) * 100}%`;
    }
    if (posy <= 0.5) {
      node.style.top = `${posy * 100}%`;
    } else {
      node.style.bottom = `${(1 - posy) * 100}%`;
    }
    this.container.appendChild(node);
    this.node = node;
    this.container.style.display = '';
  }
}
