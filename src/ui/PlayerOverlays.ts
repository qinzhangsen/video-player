/**
 * PlayerOverlays:loading / buffering / error / no-signal 浮层。
 *
 * 每次状态变化调用一次 show(level, payload),内部互斥显示对应浮层。
 * - loading:中间 spinner + 加载中文案(由 PlayerOptions.loadingText 覆盖)
 * - buffering:中间透明 spinner + '缓冲中'
 * - error:错误码 + 错误消息 + "重新连接" 按钮(回调由 Player 提供)
 * - no-signal:'无信号'
 *
 * 所有浮层节点直接挂在 PlayerContainer.overlayContainer;卸载时 dispose 即可。
 */

import type { PlayerLanguage } from './i18n/player';
import { getText } from './i18n/player';
import { loadingSpinner } from './icons/player-svg';

export type OverlayLevel = 'none' | 'loading' | 'buffering' | 'error' | 'no-signal';

export interface OverlayErrorPayload {
  code: string;
  message: string;
  /** 是否显示"重新连接"按钮 */
  reconnectable?: boolean;
}

export interface PlayerOverlaysOptions {
  container: HTMLElement;
  language: PlayerLanguage;
  loadingText?: string;
  onReconnect: () => void;
}

export class PlayerOverlays {
  private readonly container: HTMLElement;
  private language: PlayerLanguage;
  private readonly loadingText: string;
  private readonly onReconnect: () => void;

  private loadingEl: HTMLDivElement | null = null;
  private bufferingEl: HTMLDivElement | null = null;
  private errorEl: HTMLDivElement | null = null;
  private noSignalEl: HTMLDivElement | null = null;
  private currentLevel: OverlayLevel = 'none';

  constructor(opts: PlayerOverlaysOptions) {
    this.container = opts.container;
    this.language = opts.language;
    this.loadingText = opts.loadingText || getText(opts.language, 'loading');
    this.onReconnect = opts.onReconnect;
  }

  /** 设置当前浮层级别;'none' 时收起所有浮层。 */
  show(level: OverlayLevel, err?: OverlayErrorPayload): void {
    if (this.currentLevel === level) {
      // error 文本变了也要更新
      if (level === 'error' && err) this.updateErrorContent(err);
      return;
    }
    this.currentLevel = level;
    this.hideAll();
    if (level === 'loading') this.showLoading();
    else if (level === 'buffering') this.showBuffering();
    else if (level === 'error') this.showError(err);
    else if (level === 'no-signal') this.showNoSignal();
  }

  setLanguage(lang: PlayerLanguage): void {
    this.language = lang;
    // 重渲染当前层级
    if (this.currentLevel === 'loading') this.showLoading();
    else if (this.currentLevel === 'buffering') this.showBuffering();
  }

  dispose(): void {
    this.hideAll();
    this.container.innerHTML = '';
    this.loadingEl = null;
    this.bufferingEl = null;
    this.errorEl = null;
    this.noSignalEl = null;
    this.currentLevel = 'none';
  }

  // ---------- internals ----------

  private hideAll(): void {
    this.loadingEl?.remove();
    this.bufferingEl?.remove();
    this.errorEl?.remove();
    this.noSignalEl?.remove();
    this.loadingEl = this.bufferingEl = this.errorEl = this.noSignalEl = null;
  }

  private showLoading(): void {
    const el = document.createElement('div');
    el.className = 'hq-player__loading';
    el.innerHTML = `${loadingSpinner(38, '#4ad6ff')}<div class="hq-loading-text">${escapeHtml(this.loadingText)}</div>`;
    this.container.appendChild(el);
    this.loadingEl = el;
  }

  private showBuffering(): void {
    const el = document.createElement('div');
    el.className = 'hq-player__buffering';
    el.innerHTML = `${loadingSpinner(28, 'rgba(255,255,255,.5)')}<div>${escapeHtml(getText(this.language, 'buffering'))}</div>`;
    this.container.appendChild(el);
    this.bufferingEl = el;
  }

  private showError(err?: OverlayErrorPayload): void {
    const el = document.createElement('div');
    el.className = 'hq-player__error';
    el.innerHTML = `
      <div class="hq-error-title">${escapeHtml(getText(this.language, 'error'))}</div>
      <div class="hq-error-code">${escapeHtml(err?.code ?? 'UNKNOWN')}</div>
      <div class="hq-error-message">${escapeHtml(err?.message ?? '')}</div>
      <button type="button" class="hq-error-reconnect">
        <span>↻</span>
        <span>${escapeHtml(getText(this.language, 'reconnectButton'))}</span>
      </button>
    `;
    const btn = el.querySelector('.hq-error-reconnect') as HTMLButtonElement | null;
    if (btn) btn.addEventListener('click', () => this.onReconnect());
    if (err && err.reconnectable === false && btn) {
      btn.style.display = 'none';
    }
    this.container.appendChild(el);
    this.errorEl = el;
  }

  private updateErrorContent(err: OverlayErrorPayload): void {
    if (!this.errorEl) return;
    const codeEl = this.errorEl.querySelector('.hq-error-code');
    const msgEl = this.errorEl.querySelector('.hq-error-message');
    if (codeEl) codeEl.textContent = err.code;
    if (msgEl) msgEl.textContent = err.message;
  }

  private showNoSignal(): void {
    const el = document.createElement('div');
    el.className = 'hq-player__no-signal';
    el.innerHTML = `
      <div class="hq-nosignal-title">⚠ ${escapeHtml(getText(this.language, 'noSignal'))}</div>
      <div class="hq-nosignal-sub">${escapeHtml(getText(this.language, 'reconnect'))}</div>
    `;
    this.container.appendChild(el);
    this.noSignalEl = el;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c);
}
