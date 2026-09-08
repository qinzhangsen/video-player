import { MonitorWall } from '@core/MonitorWall';
import type { SourceOptions } from '@shared/protocol';
import type { DecoderMode } from '@decoder/IDecoder';
import './ui/styles/wall.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app missing');

const DEFAULT_URL = "ws://172.168.80.238:80/rtp/35020000001320000111_35020000001320000222.live.flv?originTypeStr=rtp_push&videoCodec=H264";
const DECODER_MODE: DecoderMode = 'software';

app.innerHTML = `
  <header class="topbar"><span class="brand">HQ Monitor Wall</span><span class="subtitle">Simplified API Demo</span></header>
  <main class="stage">
    <div class="viewport" id="wall">
      <!-- 用户自己实现布局，这里只是示例 -->
      <div id="video-grid" style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; width: 100%; height: 100%;">
        <video id="slot-0" autoplay muted style="width: 100%; height: 100%; background: #000;"></video>
        <video id="slot-1" autoplay muted style="width: 100%; height: 100%; background: #000;"></video>
        <video id="slot-2" autoplay muted style="width: 100%; height: 100%; background: #000;"></video>
        <video id="slot-3" autoplay muted style="width: 100%; height: 100%; background: #000;"></video>
      </div>
    </div>
    <aside class="panel">
      <div class="row"><label for="fit-mode">画面显示比例</label><select id="fit-mode"><option value="contain">原始比例（默认）</option><option value="stretch">拉伸撑满</option></select></div>
      <div class="row"><label for="url">ws-flv URL</label><input id="url" type="text" value="${DEFAULT_URL}" /></div>
      <div class="row"><button id="connect">Connect All</button><button id="disconnect">Disconnect All</button></div>
      <div class="stats" id="slot-stats"></div>
      <div class="log" id="log"></div>
    </aside>
  </main>
`;

// Configure global options
MonitorWall.configure({
  capacity: 32,
  decoderMode: DECODER_MODE,
  fitMode: 'contain',
  autoStart: false,
});

const fitModeSelect = document.getElementById('fit-mode') as HTMLSelectElement;
const urlInput = document.getElementById('url') as HTMLInputElement;
const connectBtn = document.getElementById('connect') as HTMLButtonElement;
const disconnectBtn = document.getElementById('disconnect') as HTMLButtonElement;
const slotStatsDiv = document.getElementById('slot-stats') as HTMLDivElement;
const logDiv = document.getElementById('log') as HTMLDivElement;

function connectAll(): void {
  const url = urlInput.value.trim() || DEFAULT_URL;
  const source: SourceOptions = { protocol: 'ws-flv', url, autoReconnect: true, maxReconnectAttempts: 5, reconnectDelayMs: 2000 };

  // Bind each video element
  const videoIds = ['slot-0', 'slot-1', 'slot-2', 'slot-3'];
  for (const id of videoIds) {
    const video = document.getElementById(id) as HTMLVideoElement;
    if (video) {
      MonitorWall.bindVideoChannel(video, source, { slotId: id });
    }
  }

  // Start all slots
  MonitorWall.connect();
  renderSlotStats();
  log('info', `connected ${videoIds.length} channels`);
}

function disconnectAll(): void {
  MonitorWall.clear();
  renderSlotStats();
  log('info', 'disconnected all channels');
}

function renderSlotStats(): void {
  const ids = MonitorWall.getSlotIds();
  const lines = ids.map((id) => {
    const slot = MonitorWall.getSlot(id);
    if (!slot) return `${id}: —`;
    const stats = slot.getStats();
    const dec = stats.decoder ? `${stats.decoder.backend} fps ${stats.decoder.fps.toFixed(0)}` : '—';
    return `${id}: ${stats.status} · ${dec}`;
  });
  slotStatsDiv.innerHTML = lines.map((line) => `<div>${line}</div>`).join('');
}

function log(level: 'info' | 'error', message: string): void {
  const line = document.createElement('div');
  line.className = level;
  line.textContent = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
  logDiv.appendChild(line);
  logDiv.scrollTop = logDiv.scrollHeight;
  while (logDiv.children.length > 80) logDiv.removeChild(logDiv.firstChild!);
}

connectBtn.addEventListener('click', connectAll);
disconnectBtn.addEventListener('click', disconnectAll);
fitModeSelect.addEventListener('change', () => {
  MonitorWall.setFitMode(fitModeSelect.value as 'contain' | 'stretch');
  log('info', fitModeSelect.value === 'stretch' ? '画面已切换为拉伸撑满' : '画面已恢复原始比例');
});

log('info', '就绪。点击 Connect All 启动解码。');
