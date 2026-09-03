import { MonitorWall } from '@core/MonitorWall';
import type { WallChannel } from '@core/wall-types';
import type { SourceOptions } from '@shared/protocol';
import type { DecoderMode } from '@decoder/IDecoder';
import './ui/styles/wall.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app missing');

const DEFAULT_URL = 'ws://172.168.80.238:80/rtp/35020000001320000111_35020000001320000222.live.flv?originTypeStr=rtp_push&videoCodec=H265';
// Keep the monitor wall usable with camera streams that advertise a codec
// profile/level Chromium cannot decode. `auto` still prefers hardware
// WebCodecs, then falls back to the bundled FFmpeg-WASM decoder when needed.
const DECODER_MODE: DecoderMode = 'auto';

app.innerHTML = `
  <header class="topbar"><span class="brand">HQ Monitor Wall</span><span class="subtitle">single WebGL canvas · DOM overlays</span></header>
  <main class="stage">
      <div class="viewport" id="wall">
      <canvas id="wall-canvas" aria-label="Video monitor wall"></canvas>
      <div class="wall-overlay-layer" id="wall-overlays"></div>
    </div>
    <aside class="panel">
      <div class="row"><label for="matrix">右侧矩阵布局</label><select id="matrix"><option value="4x4">4 × 4（16 路）</option><option value="6x4">6 × 4（24 路）</option></select></div>
      <div class="row"><label for="fit-mode">画面显示比例</label><select id="fit-mode"><option value="contain">原始比例（默认）</option><option value="stretch">拉伸撑满</option></select></div>
      <div class="row"><label for="url">ws-flv URL（所有通道共用）</label><input id="url" type="text" value="${DEFAULT_URL}" /></div>
      <div class="row"><button id="connect">Connect All</button><button id="disconnect">Disconnect All</button></div>
      <div class="stats" id="worker-stats"></div><div class="stats" id="slot-stats"></div><div class="log" id="log"></div>
    </aside>
  </main>
`;

const wallElement = document.getElementById('wall') as HTMLDivElement;
const canvas = document.getElementById('wall-canvas') as HTMLCanvasElement;
const overlay = document.getElementById('wall-overlays') as HTMLDivElement;
const matrixSelect = document.getElementById('matrix') as HTMLSelectElement;
const fitModeSelect = document.getElementById('fit-mode') as HTMLSelectElement;
const urlInput = document.getElementById('url') as HTMLInputElement;
const connectBtn = document.getElementById('connect') as HTMLButtonElement;
const disconnectBtn = document.getElementById('disconnect') as HTMLButtonElement;
const workerStatsDiv = document.getElementById('worker-stats') as HTMLDivElement;
const slotStatsDiv = document.getElementById('slot-stats') as HTMLDivElement;
const logDiv = document.getElementById('log') as HTMLDivElement;
const overlayNodes = new Map<string, HTMLDivElement>();
const overlayStates = new Map<string, { title: string; status: string; selected: boolean; muted: boolean; alarm?: { level: 'warning' | 'critical'; message: string } }>();

const wall = new MonitorWall({
  canvas,
  container: wallElement,
  capacity: 32,
  decoderMode: DECODER_MODE,
  fitMode: 'contain',
  layout: {
    gridTemplateAreas: buildGridAreas(4, 4),
    gridTemplateColumns: '1fr repeat(4, 1fr)',
    gridTemplateRows: 'repeat(4, 1fr)',
    gap: 8,
    borderRadius: 6,
  },
  onLayout: (layout) => renderOverlayLayout(layout),
});

function renderOverlayLayout(layout: ReadonlyMap<string, { x: number; y: number; width: number; height: number; visible: boolean }>): void {
  const active = new Set(layout.keys());
  for (const [slotId, node] of overlayNodes) {
    if (!active.has(slotId)) { node.remove(); overlayNodes.delete(slotId); }
  }
  for (const [slotId, rect] of layout) {
    const node = overlayNodes.get(slotId) ?? createOverlayNode(slotId);
    node.hidden = !rect.visible;
    node.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
    node.style.width = `${rect.width}px`;
    node.style.height = `${rect.height}px`;
    updateOverlayNode(slotId);
  }
}

function createOverlayNode(slotId: string): HTMLDivElement {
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
  fullscreen.textContent = '[]';
  fullscreen.title = 'Focus channel';
  fullscreen.addEventListener('click', (event) => {
    event.stopPropagation();
    wall.setFocusedSlot(wall.getLayout().get(slotId)?.visible ? slotId : undefined);
    void wall.requestFullscreen();
  });
  header.append(title, status, fullscreen);
  const alarm = document.createElement('div');
  alarm.className = 'slot-overlay__alarm';
  alarm.hidden = true;
  root.append(header, alarm);
  overlay.appendChild(root);
  overlayNodes.set(slotId, root);
  return root;
}

function updateOverlayNode(slotId: string): void {
  const node = overlayNodes.get(slotId);
  const state = overlayStates.get(slotId);
  if (!node || !state) return;
  node.classList.toggle('is-selected', state.selected);
  node.classList.toggle('has-warning', state.alarm?.level === 'warning');
  node.classList.toggle('has-critical', state.alarm?.level === 'critical');
  node.querySelector<HTMLElement>('.slot-overlay__title')!.textContent = state.title;
  const status = node.querySelector<HTMLElement>('.slot-overlay__status')!;
  status.textContent = state.status;
  status.dataset.status = state.status;
  const alarm = node.querySelector<HTMLElement>('.slot-overlay__alarm')!;
  alarm.hidden = !state.alarm;
  alarm.textContent = state.alarm?.message ?? '';
}

const latestStats = new Map<string, string>();
wall.on('slotStats', (stats) => {
  const dec = stats.decoder ? `${stats.decoder.backend} fps ${stats.decoder.fps.toFixed(0)} drop ${stats.decoder.dropped}` : '—';
  const tx = stats.transport ? `${(stats.transport.bitrateBps / 1e6).toFixed(1)}Mbps` : '—';
  latestStats.set(stats.slotId, `${stats.slotId}: ${stats.status} · ${tx} · ${dec}`);
  renderSlotStats();
});
wall.on('slotState', ({ slotId, state }) => {
  overlayStates.set(slotId, state);
  updateOverlayNode(slotId);
});
wall.on('slotError', ({ slotId, error }) => log('error', `[${slotId}] ${error.message}`));

function buildChannels(): WallChannel[] {
  const [columns = 4, rows = 4] = matrixSelect.value.split('x').map(Number);
  const count = columns * rows;
  const url = urlInput.value.trim() || DEFAULT_URL;
  const source = (): SourceOptions => ({ protocol: 'ws-flv', url, autoReconnect: true, maxReconnectAttempts: 5, reconnectDelayMs: 2000 });
  return [
    { slotId: 'main', title: 'Main Channel (high)', gridArea: 'main', renderProfile: 'high' as const, renderPriority: 100, source: source() },
    ...Array.from({ length: count }, (_, index) => {
      const slotId = `r${index + 1}`;
      return { slotId, title: `Channel ${index + 1} (wall)`, gridArea: slotId, renderProfile: 'wall' as const, source: source() };
    }),
  ];
}

function buildGridAreas(columns: number, rows: number): string[] {
  return Array.from({ length: rows }, (_, row) => {
    const names = Array.from({ length: columns }, (_, column) => `r${row * columns + column + 1}`);
    return `"main ${names.join(' ')}"`;
  });
}

function applyMatrixLayout(): void {
  const [columns = 2, rows = 2] = matrixSelect.value.split('x').map(Number);
  wall.setLayoutOptions({
    gridTemplateAreas: buildGridAreas(columns, rows),
    gridTemplateColumns: `1fr repeat(${columns}, 1fr)`,
    gridTemplateRows: `repeat(${rows}, 1fr)`,
    gap: 8,
    borderRadius: 6,
  });
}

function connectAll(): void {
  applyMatrixLayout();
  const channels = buildChannels();
  wall.bindChannels(channels);
  log('info', `bound ${channels.length} channels · one WebGL context`);
  renderWorkerStats();
}

function disconnectAll(): void {
  wall.clear();
  latestStats.clear();
  renderWorkerStats(); renderSlotStats();
  log('info', 'destroyed all channels');
}

function renderWorkerStats(): void {
  const txCount = wall.slotCount > 0 ? 1 : 0;
  const decCount = wall.slotCount > 0 ? 1 : 0;
  const txSlots = wall.transportSlotCount;
  const decSlots = wall.decoderSlotCount;
  workerStatsDiv.innerHTML = `<div><b>共享资源</b></div><div>Transport Worker: ${txCount}（${txSlots} slots）</div><div>Decoder Worker: ${decCount}（${decSlots} slots）</div><div>活动通道数: ${wall.slotCount}</div>`;
}

function renderSlotStats(): void {
  slotStatsDiv.innerHTML = [...latestStats.values()].map((line) => `<div>${line}</div>`).join('');
}

function log(level: 'info' | 'error', message: string): void {
  const line = document.createElement('div'); line.className = level; line.textContent = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
  logDiv.appendChild(line); logDiv.scrollTop = logDiv.scrollHeight;
  while (logDiv.children.length > 80) logDiv.removeChild(logDiv.firstChild!);
}

connectBtn.addEventListener('click', connectAll);
disconnectBtn.addEventListener('click', disconnectAll);
matrixSelect.addEventListener('change', applyMatrixLayout);
fitModeSelect.addEventListener('change', () => {
  wall.setFitMode(fitModeSelect.value as 'contain' | 'stretch');
  log('info', fitModeSelect.value === 'stretch' ? '画面已切换为拉伸撑满' : '画面已恢复原始比例');
});
renderWorkerStats();
log('info', '就绪。点击 Connect All 启动多路。双击墙体可进入浏览器全屏，点击每路右上角可聚焦。');
