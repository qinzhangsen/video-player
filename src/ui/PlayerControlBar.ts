/**
 * PlayerControlBar：控制条（播放/暂停/静音/音量/截图/录像/全屏，另有旋转/缩放/水印/销毁）。
 *
 * 行为:
 * - 出现/隐藏:由 host(传入的 HTMLElement)的 :hover / 控制条自身决定;
 *   -- data-controls="auto"(默认):mouseenter/mousemove 时显示,mouseleave 2500ms 后自动隐藏;
 *   -- data-controls="always":始终显示;
 *   -- data-controls="hidden":始终隐藏。
 * - hover 之后 100ms 之内显示,避免点击 player 时控制条先消失。
 * - 按钮按下时向调用方抛事件:`onCommand('play' | 'pause' | 'mute' | ... )`。
 *
 * 状态显示:`state === 'playing' | 'buffering' | 'error' | ...` 时控制条左侧的徽章会变色。
 */

import type { PlayerLanguage } from './i18n/player';
import { getText } from './i18n/player';
import { icon } from './icons/player-svg';
import type { SlotStatus } from '../shared/stats';

export type ControlCommand =
  | 'play'
  | 'pause'
  | 'mute-toggle'
  | 'volume'
  | 'screenshot'
  | 'record-toggle'
  | 'fullscreen-toggle'
  | 'rotate'
  | 'scale'
  | 'watermark'
  | 'clear-watermark'
  | 'destroy';

export interface PlayerControlBarOptions {
  container: HTMLElement;
  language: PlayerLanguage;
  showRotate?: boolean;
  showScale?: boolean;
  showWatermark?: boolean;
  showDestroy?: boolean;
  autoHide?: boolean;
  autoHideMs?: number;
  onCommand: (cmd: ControlCommand, value?: unknown) => void;
  /** 外部修改显示字段(state/volume/muted/recording) 的方法 */
  initial?: { muted?: boolean; volume?: number; state?: SlotStatus; recording?: boolean };
}

export class PlayerControlBar {
  private readonly container: HTMLElement;
  private language: PlayerLanguage;
  private readonly onCommand: (cmd: ControlCommand, value?: unknown) => void;
  private readonly options: Required<Omit<PlayerControlBarOptions, 'container' | 'language' | 'onCommand' | 'initial'>> & { initial: PlayerControlBarOptions['initial'] };

  private playBtn: HTMLButtonElement = document.createElement('button');
  private muteBtn: HTMLButtonElement = document.createElement('button');
  private volumeSlider: HTMLInputElement = document.createElement('input');
  private screenshotBtn: HTMLButtonElement = document.createElement('button');
  private recordBtn: HTMLButtonElement = document.createElement('button');
  private fullscreenBtn: HTMLButtonElement = document.createElement('button');
  private rotateBtn: HTMLButtonElement | null = null;
  private scaleBtn: HTMLButtonElement | null = null;
  private watermarkBtn: HTMLButtonElement | null = null;
  private clearWatermarkBtn: HTMLButtonElement | null = null;
  private destroyBtn: HTMLButtonElement | null = null;
  private statusBadge: HTMLElement = document.createElement('span');

  private autoHideTimer: number | null = null;
  private hoverHost: HTMLElement;
  private recording = false;
  private currentState: SlotStatus = 'idle';

  constructor(opts: PlayerControlBarOptions) {
    this.container = opts.container;
    this.language = opts.language;
    this.onCommand = opts.onCommand;
    const initial = opts.initial;
    this.options = {
      showRotate: opts.showRotate ?? false,
      showScale: opts.showScale ?? false,
      showWatermark: opts.showWatermark ?? false,
      showDestroy: opts.showDestroy ?? false,
      autoHide: opts.autoHide ?? true,
      autoHideMs: opts.autoHideMs ?? 2500,
      initial,
    };
    this.hoverHost = this.container.parentElement ?? this.container;
    this.buildUI();
    this.installHoverBehavior();
  }

  setLanguage(lang: PlayerLanguage): void {
    this.language = lang;
    this.updateLabels();
  }

  setState(state: SlotStatus): void {
    this.currentState = state;
    this.statusBadge.dataset['state'] = state;
    this.statusBadge.textContent = state;
    this.playBtn.innerHTML = state === 'playing' ? icon('pause') : icon('play');
    this.playBtn.setAttribute('aria-label', state === 'playing' ? getText(this.language, 'pause') : getText(this.language, 'play'));
  }

  setMuted(muted: boolean): void {
    this.muteBtn.innerHTML = icon(muted ? 'mute' : 'volume');
    this.muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    this.muteBtn.setAttribute('aria-label', muted ? getText(this.language, 'unmute') : getText(this.language, 'mute'));
  }

  setVolume(volume: number): void {
    this.volumeSlider.value = String(Math.round(volume * 100));
  }

  setRecording(active: boolean): void {
    this.recording = active;
    this.recordBtn.innerHTML = `${active ? `<span class="hq-player__ctrl-record-dot"></span>` : ''}${icon(active ? 'record-stop' : 'record')}`;
    this.recordBtn.dataset['active'] = active ? 'record' : '';
    this.recordBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    this.recordBtn.setAttribute('aria-label', active ? getText(this.language, 'stopRecord') : getText(this.language, 'record'));
  }

  setFullscreen(flag: boolean): void {
    this.fullscreenBtn.innerHTML = icon(flag ? 'fullscreen-exit' : 'fullscreen');
    this.fullscreenBtn.setAttribute('aria-label', flag ? getText(this.language, 'exitFullscreen') : getText(this.language, 'fullscreen'));
  }

  dispose(): void {
    this.uninstallHoverBehavior();
    if (this.autoHideTimer != null) {
      window.clearTimeout(this.autoHideTimer);
      this.autoHideTimer = null;
    }
    this.container.innerHTML = '';
  }

  // ---------- 内部实现 ----------

  private buildUI(): void {
    const opts = this.options;
    const createBtn = (label: string, svg: string, action: ControlCommand, opts2?: { pressed?: boolean; ariaLabel?: string }): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hq-player__ctrl-btn';
      btn.innerHTML = svg;
      btn.dataset['cmd'] = action;
      btn.setAttribute('aria-label', opts2?.ariaLabel ?? label);
      if (opts2?.pressed) btn.setAttribute('aria-pressed', 'true');
      btn.addEventListener('click', () => this.onCommand(action));
      return btn;
    };

    this.container.innerHTML = '';
    this.statusBadge = document.createElement('span');
    this.statusBadge.className = 'hq-player__ctrl-status';
    this.statusBadge.dataset['state'] = 'idle';
    this.statusBadge.textContent = 'idle';
    this.container.appendChild(this.statusBadge);

    this.playBtn = createBtn('pause', icon('pause'), 'play', { ariaLabel: getText(this.language, 'pause') });
    this.container.appendChild(this.playBtn);

    this.muteBtn = createBtn('mute', icon('volume'), 'mute-toggle');
    this.container.appendChild(this.muteBtn);
    this.setMuted(this.options.initial?.muted ?? true);

    const vol = document.createElement('span');
    vol.className = 'hq-player__ctrl-volume';
    this.volumeSlider = document.createElement('input');
    this.volumeSlider.type = 'range';
    this.volumeSlider.min = '0';
    this.volumeSlider.max = '100';
    this.volumeSlider.value = String(Math.round((this.options.initial?.volume ?? 1) * 100));
    this.volumeSlider.addEventListener('input', () => {
      const v = Number(this.volumeSlider.value) / 100;
      this.onCommand('volume', v);
    });
    vol.appendChild(this.volumeSlider);
    this.container.appendChild(vol);

    this.screenshotBtn = createBtn('screenshot', icon('screenshot'), 'screenshot', { ariaLabel: getText(this.language, 'screenshot') });
    this.container.appendChild(this.screenshotBtn);

    this.recordBtn = createBtn('record', icon('record'), 'record-toggle', { ariaLabel: getText(this.language, 'record') });
    this.container.appendChild(this.recordBtn);

    // 占位
    const spacer = document.createElement('span');
    spacer.style.flex = '1';
    this.container.appendChild(spacer);

    if (opts.showRotate) {
      this.rotateBtn = createBtn('rotate', icon('rotate'), 'rotate', { ariaLabel: getText(this.language, 'rotate') });
      this.container.appendChild(this.rotateBtn);
    }
    if (opts.showScale) {
      this.scaleBtn = createBtn('scale', icon('scale'), 'scale', { ariaLabel: getText(this.language, 'scale') });
      this.container.appendChild(this.scaleBtn);
    }
    if (opts.showWatermark) {
      this.watermarkBtn = createBtn('watermark', icon('watermark'), 'watermark', { ariaLabel: getText(this.language, 'watermark') });
      this.container.appendChild(this.watermarkBtn);
      this.clearWatermarkBtn = createBtn('clear-watermark', icon('watermark-clear'), 'clear-watermark', { ariaLabel: getText(this.language, 'clearWatermark') });
      this.container.appendChild(this.clearWatermarkBtn);
    }
    if (opts.showDestroy) {
      this.destroyBtn = createBtn('destroy', icon('destroy'), 'destroy', { ariaLabel: getText(this.language, 'destroy') });
      this.container.appendChild(this.destroyBtn);
    }

    this.fullscreenBtn = createBtn('fullscreen', icon('fullscreen'), 'fullscreen-toggle', { ariaLabel: getText(this.language, 'fullscreen') });
    this.container.appendChild(this.fullscreenBtn);

    this.setState(this.options.initial?.state ?? 'idle');
  }

  private updateLabels(): void {
    // 重新应用所有按钮的 aria-label。
    this.setState(this.currentState);
    if (this.rotateBtn) this.rotateBtn.setAttribute('aria-label', getText(this.language, 'rotate'));
    if (this.scaleBtn) this.scaleBtn.setAttribute('aria-label', getText(this.language, 'scale'));
    if (this.watermarkBtn) this.watermarkBtn.setAttribute('aria-label', getText(this.language, 'watermark'));
    if (this.clearWatermarkBtn) this.clearWatermarkBtn.setAttribute('aria-label', getText(this.language, 'clearWatermark'));
    if (this.destroyBtn) this.destroyBtn.setAttribute('aria-label', getText(this.language, 'destroy'));
  }

  private installHoverBehavior(): void {
    const onEnter = () => {
      const root = this.container.parentElement;
      if (!root) return;
      root.dataset['controls'] = this.options.autoHide ? 'auto' : 'always';
      if (this.autoHideTimer != null) {
        window.clearTimeout(this.autoHideTimer);
        this.autoHideTimer = null;
      }
    };
    const onLeave = () => {
      const root = this.container.parentElement;
      if (!root) return;
      if (!this.options.autoHide) {
        root.dataset['controls'] = 'always';
        return;
      }
      // 录制中常驻显示
      if (this.recording) {
        root.dataset['controls'] = 'always';
        return;
      }
      if (this.autoHideTimer != null) window.clearTimeout(this.autoHideTimer);
      this.autoHideTimer = window.setTimeout(() => {
        if (root.dataset['controls'] !== 'always') {
          root.dataset['controls'] = 'auto';
        }
      }, this.options.autoHideMs);
    };
    this.hoverHost.addEventListener('mouseenter', onEnter);
    this.hoverHost.addEventListener('mousemove', onEnter);
    this.hoverHost.addEventListener('mouseleave', onLeave);
    this.hoverHost.addEventListener('touchstart', onEnter, { passive: true });
    this.disposeHoverBehavior = () => {
      this.hoverHost.removeEventListener('mouseenter', onEnter);
      this.hoverHost.removeEventListener('mousemove', onEnter);
      this.hoverHost.removeEventListener('mouseleave', onLeave);
      this.hoverHost.removeEventListener('touchstart', onEnter);
    };
  }

  private uninstallHoverBehavior(): void {
    if (this.disposeHoverBehavior) this.disposeHoverBehavior();
  }

  private disposeHoverBehavior: (() => void) | null = null;
}
