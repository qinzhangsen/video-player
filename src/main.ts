/**
 * Browser entry point — 多路共享 Worker 池验证。
 *
 * 本 demo 直接创建 N 个 MonitorSlot，验证 worker 实例化策略改造：
 * 无论开多少路，TransportWorkerHub / DecoderWorkerHub 各自只实例化 1 个 Worker。
 * 每路各有独立 canvas，共享底层的传输/解码 Worker，按 slotId 路由互不串台。
 */

import { MonitorSlot } from '@core/MonitorSlot';
import { TransportWorkerHub } from '@core/TransportWorkerHub';
import { DecoderWorkerHub } from '@core/DecoderWorkerHub';
import type { SourceOptions } from '@shared/protocol';
import type { DecoderMode } from '@decoder/IDecoder';
import './ui/styles/wall.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app missing');

/** 每一路的源配置。默认两路指向同一个 URL 以便快速验证多路共享 Worker。 */
interface ChannelConfig {
  slotId: string;
  url: string;
}

const DEFAULT_URL =
  'ws://172.168.254.175:10002/haiqing/device_2094233187602456576.live.flv?originTypeStr=rtp_push&audioCodec=AAC&videoCodec=H264';

const CHANNELS: ChannelConfig[] = [
  { slotId: 'ch1', url: DEFAULT_URL },
  { slotId: 'ch2', url: DEFAULT_URL },
];

const DECODER_MODE: DecoderMode = 'auto';

app.innerHTML = `
  <header class="topbar">
    <span class="brand">HQ Monitor Wall</span>
    <span class="subtitle">multi-channel · shared Transport/Decoder Worker pool</span>
  </header>
  <main class="stage">
    <div class="viewport" id="grid"></div>
    <aside class="panel">
      <div class="row">
        <label for="channels">通道数（共享同一 Worker 池）</label>
        <input id="channels" type="number" min="1" max="16" value="${CHANNELS.length}" />
      </div>
      <div class="row">
        <label for="url">ws-flv URL（所有通道共用）</label>
        <input id="url" type="text" value="${DEFAULT_URL}" />
      </div>
      <div class="row">
        <label for="render-mode">渲染方式</label>
        <select id="render-mode">
          <option value="canvas">canvas / WebGL</option>
          <option value="video">video / MediaStreamTrackGenerator（需 Chromium）</option>
        </select>
      </div>
      <div class="row">
        <button id="connect">Connect All</button>
        <button id="disconnect">Disconnect All</button>
      </div>
      <div class="stats" id="worker-stats"></div>
      <div class="stats" id="slot-stats"></div>
      <div class="log" id="log"></div>
    </aside>
  </main>
`;

const grid = document.getElementById('grid') as HTMLDivElement;
const channelsInput = document.getElementById('channels') as HTMLInputElement;
const urlInput = document.getElementById('url') as HTMLInputElement;
const renderModeSel = document.getElementById('render-mode') as HTMLSelectElement;
const connectBtn = document.getElementById('connect') as HTMLButtonElement;

// video 渲染依赖 MediaStreamTrackGenerator（Chromium 系）。不支持时隐藏该选项。
const supportsVideoRenderer = 'MediaStreamTrackGenerator' in globalThis;
if (!supportsVideoRenderer) {
  renderModeSel.querySelector('option[value="video"]')?.remove();
}
const disconnectBtn = document.getElementById('disconnect') as HTMLButtonElement;
const workerStatsDiv = document.getElementById('worker-stats') as HTMLDivElement;
const slotStatsDiv = document.getElementById('slot-stats') as HTMLDivElement;
const logDiv = document.getElementById('log') as HTMLDivElement;

// grid 布局：让多路 canvas 平铺。显式覆盖 .viewport 的 align-items:center，
// 并对每路用 1fr 行高，否则 canvas 高度塌缩、第 2+ 行被 overflow:hidden 裁掉。
grid.style.display = 'grid';
grid.style.gap = '4px';
grid.style.padding = '4px';
grid.style.width = '100%';
grid.style.height = '100%';
grid.style.alignItems = 'stretch';
grid.style.justifyItems = 'stretch';
grid.style.justifyContent = 'stretch';

const slots = new Map<string, MonitorSlot>();
const latestStats = new Map<string, string>();

function gridColumns(n: number): number {
  return Math.ceil(Math.sqrt(n));
}

function buildChannels(): ChannelConfig[] {
  const count = Math.max(1, Math.min(16, Number(channelsInput.value) || 1));
  const url = urlInput.value.trim() || DEFAULT_URL;
  return Array.from({ length: count }, (_, i) => ({ slotId: `ch${i + 1}`, url }));
}

function connectAll(): void {
  disconnectAll();
  const channels = buildChannels();
  const useVideo = renderModeSel.value === 'video';
  const cols = gridColumns(channels.length);
  const rows = Math.ceil(channels.length / cols);
  grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  grid.style.gridTemplateRows = `repeat(${rows}, 1fr)`;

  for (const ch of channels) {
    // 按渲染方式创建对应的 DOM：canvas → WebGL 渲染；video → MediaStreamTrackGenerator 渲染。
    const el = useVideo
      ? document.createElement('video')
      : document.createElement('canvas');
    el.style.width = '100%';
    el.style.height = '100%';
    el.style.background = '#05080c';
    el.style.border = '1px solid #1f2733';
    el.title = ch.slotId;
    if (el instanceof HTMLVideoElement) {
      el.autoplay = true;
      el.muted = true;
      el.playsInline = true;
      el.style.objectFit = 'contain';
    } else {
      el.width = 640;
      el.height = 360;
    }
    grid.appendChild(el);

    const source: SourceOptions = {
      protocol: 'ws-flv',
      url: ch.url,
      autoReconnect: true,
      maxReconnectAttempts: 5,
      reconnectDelayMs: 2000,
    };

    const r = el.getBoundingClientRect();
    const slot = new MonitorSlot({
      slotId: ch.slotId,
      ...(el instanceof HTMLVideoElement ? { video: el } : { canvas: el }),
      source,
      decoderMode: DECODER_MODE,
      size: { w: Math.max(r.width, 1), h: Math.max(r.height, 1) },
    });

    slot.on('stats', (s) => {
      const dec = s.decoder
        ? `${s.decoder.backend} fps ${s.decoder.fps.toFixed(0)} drop ${s.decoder.dropped}`
        : '—';
      const tx = s.transport ? `${(s.transport.bitrateBps / 1e6).toFixed(1)}Mbps` : '—';
      latestStats.set(s.slotId, `${s.slotId}: ${s.status} · ${tx} · ${dec}`);
      renderSlotStats();
    });
    slot.on('error', (err) => log('error', `[${ch.slotId}] ${err.message}`));

    slots.set(ch.slotId, slot);
    log('info', `bound ${ch.slotId}`);
  }

  renderWorkerStats();
  log('info', `connected ${channels.length} channels · render=${useVideo ? 'video' : 'canvas'}`);
}

function disconnectAll(): void {
  for (const [id, slot] of slots) {
    slot.destroy();
    log('info', `destroyed ${id}`);
  }
  slots.clear();
  latestStats.clear();
  grid.replaceChildren();
  renderWorkerStats();
  renderSlotStats();
}

function renderWorkerStats(): void {
  // 核心验证点：无论多少路，两个 Hub 各只有 1 个底层 Worker。
  const txCount = TransportWorkerHub.isInstantiated() ? 1 : 0;
  const decCount = DecoderWorkerHub.isInstantiated() ? 1 : 0;
  const txSlots = TransportWorkerHub.isInstantiated() ? TransportWorkerHub.instance().slotCount : 0;
  const decSlots = DecoderWorkerHub.isInstantiated() ? DecoderWorkerHub.instance().slotCount : 0;
  workerStatsDiv.innerHTML = `
    <div><b>Worker 池验证</b></div>
    <div>Transport Worker 实例数: ${txCount}（注册 slot ${txSlots}）</div>
    <div>Decoder Worker 实例数: ${decCount}（注册 slot ${decSlots}）</div>
    <div>活动通道数: ${slots.size}</div>
  `;
}

function renderSlotStats(): void {
  slotStatsDiv.innerHTML = Array.from(latestStats.values())
    .map((line) => `<div>${line}</div>`)
    .join('');
  renderWorkerStats();
}

connectBtn.addEventListener('click', connectAll);
disconnectBtn.addEventListener('click', disconnectAll);

function log(level: 'info' | 'error', msg: string): void {
  const line = document.createElement('div');
  line.className = level;
  line.textContent = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  logDiv.appendChild(line);
  logDiv.scrollTop = logDiv.scrollHeight;
  while (logDiv.children.length > 80) logDiv.removeChild(logDiv.firstChild!);
}

renderWorkerStats();
log('info', '就绪。点击 Connect All 启动多路，观察 Worker 实例数应恒为 1。');