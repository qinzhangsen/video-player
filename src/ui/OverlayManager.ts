import type { SlotId, SlotOverlayState, SlotRect } from '../core/wall-types';

interface OverlayNode {
  root: HTMLDivElement;
  title: HTMLSpanElement;
  status: HTMLSpanElement;
  alarm: HTMLDivElement;
  fullscreen: HTMLButtonElement;
}

/** Maintains low-frequency DOM status and controls above the shared canvas. */
export class OverlayManager {
  private readonly nodes = new Map<SlotId, OverlayNode>();

  constructor(
    private readonly layer: HTMLElement,
    private readonly onFullscreen: (slotId: SlotId) => void,
  ) {}

  ensure(slotId: SlotId): void {
    if (this.nodes.has(slotId)) return;
    const root = document.createElement('div');
    root.className = 'slot-overlay';
    root.dataset.slotId = slotId;
    const header = document.createElement('header');
    header.className = 'slot-overlay__header';
    const title = document.createElement('span');
    title.className = 'slot-overlay__title';
    const status = document.createElement('span');
    status.className = 'slot-overlay__status';
    const fullscreen = document.createElement('button');
    fullscreen.className = 'slot-overlay__fullscreen';
    fullscreen.type = 'button';
    fullscreen.title = 'Focus channel';
    fullscreen.setAttribute('aria-label', 'Focus channel');
    fullscreen.textContent = '[]';
    fullscreen.addEventListener('click', (event) => {
      event.stopPropagation();
      this.onFullscreen(slotId);
    });
    const alarm = document.createElement('div');
    alarm.className = 'slot-overlay__alarm';
    alarm.hidden = true;
    header.append(title, status, fullscreen);
    root.append(header, alarm);
    this.layer.appendChild(root);
    this.nodes.set(slotId, { root, title, status, alarm, fullscreen });
  }

  remove(slotId: SlotId): void {
    const node = this.nodes.get(slotId);
    if (!node) return;
    node.root.remove();
    this.nodes.delete(slotId);
  }

  setLayout(layout: Map<SlotId, SlotRect>, borderRadius = 0): void {
    for (const [slotId, node] of this.nodes) {
      const rect = layout.get(slotId);
      if (!rect || !rect.visible) {
        node.root.hidden = true;
        continue;
      }
      node.root.hidden = false;
      node.root.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
      node.root.style.width = `${rect.width}px`;
      node.root.style.height = `${rect.height}px`;
      node.root.style.borderRadius = `${Math.max(0, borderRadius)}px`;
    }
  }

  setState(slotId: SlotId, state: SlotOverlayState): void {
    this.ensure(slotId);
    const node = this.nodes.get(slotId)!;
    node.root.classList.toggle('is-selected', state.selected);
    node.root.classList.toggle('has-warning', state.alarm?.level === 'warning');
    node.root.classList.toggle('has-critical', state.alarm?.level === 'critical');
    node.title.textContent = state.title;
    node.status.textContent = state.status;
    node.status.dataset.status = state.status;
    node.alarm.hidden = !state.alarm;
    node.alarm.textContent = state.alarm?.message ?? '';
    node.fullscreen.title = state.selected ? 'Exit focus' : 'Focus channel';
    node.fullscreen.setAttribute('aria-label', node.fullscreen.title);
  }

  clear(): void {
    for (const slotId of this.nodes.keys()) this.remove(slotId);
  }
}
