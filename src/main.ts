/**
 * Browser entry point.
 * Boots a single-channel MonitorWall on the root canvas.
 * Future iterations replace this with multi-slot rendering.
 */
// 页面入口只负责组装 UI 和播放器实例，媒体处理全部由核心类及 Worker 完成。

import { MonitorWall } from '@core/MonitorWall';
import type { SourceOptions } from '@shared/protocol';
import type { DecoderMode } from '@decoder/IDecoder';
import './ui/styles/wall.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app missing');

app.innerHTML = `
  <header class="topbar">
    <span class="brand">HQ Monitor Wall</span>
    <span class="subtitle">single-channel WS-FLV / H264 / H265 · HW + SW decoder</span>
  </header>
  <main class="stage">
    <div class="viewport">
      <canvas id="wall-canvas" width="1280" height="720"></canvas>
      <div id="overlay" class="overlay"></div>
    </div>
    <aside class="panel">
      <div class="row">
        <label for="decoder-mode">decoder</label>
        <select id="decoder-mode">
          <option value="auto">auto (hardware then software)</option>
          <option value="hardware">hardware (WebCodecs)</option>
          <option value="software">software (FFmpeg WASM)</option>
        </select>
      </div>
      <div class="row">
        <label for="url">ws-flv URL</label>
        <!--        <input id="url" type="text" value="ws://172.168.254.175:10002/rtsp/device_2090738268643229696.live.flv?originTypeStr=pull&videoCodec=H264" />-->
        <input id="url" type="text" value="ws://172.168.254.175:10002/haikang/device_2094233992288067584.live.flv?originTypeStr=rtp_push&audioCodec=AAC&videoCodec=H264" />
      </div>
      <div class="row">
        <label for="codec">codec hint</label>
        <select id="codec">
          <option value="auto">auto (sequence header)</option>
          <option value="h264">H264</option>
          <option value="h265">H265</option>
        </select>
      </div>
      <div class="row">
        <button id="connect">Connect</button>
        <button id="disconnect">Disconnect</button>
      </div>
      <div class="stats" id="stats"></div>
      <div class="log" id="log"></div>
    </aside>
  </main>
`;

const canvas = document.getElementById('wall-canvas') as HTMLCanvasElement;
const urlInput = document.getElementById('url') as HTMLInputElement;
const codecSel = document.getElementById('codec') as HTMLSelectElement;
const decoderModeSel = document.getElementById('decoder-mode') as HTMLSelectElement;
const connectBtn = document.getElementById('connect') as HTMLButtonElement;
const disconnectBtn = document.getElementById('disconnect') as HTMLButtonElement;
const statsDiv = document.getElementById('stats') as HTMLDivElement;
const overlay = document.getElementById('overlay') as HTMLDivElement;
const logDiv = document.getElementById('log') as HTMLDivElement;

// 调试开关：软解链路验证完成后，将此值改为 auto 即可恢复硬解优先策略。
const DEBUG_DECODER_MODE: DecoderMode = 'software';
const wall = new MonitorWall({ capacity: 1, decoderMode: DEBUG_DECODER_MODE });
decoderModeSel.value = DEBUG_DECODER_MODE;
decoderModeSel.disabled = true;

let bound = false;

connectBtn.addEventListener('click', () => {
  const url = urlInput.value.trim();
  if (!url) return;
  const source: SourceOptions = {
    protocol: 'ws-flv',
    url,
    autoReconnect: true,
    maxReconnectAttempts: 5,
    reconnectDelayMs: 2000,
  };
  // dispose previous
  wall.destroy();
  bound = true;
  const slot = wall.bindChannel('ch1', canvas, source, DEBUG_DECODER_MODE);
  wall.on('slotStats', (s) => {
    const dec = s.decoder
      ? `<div>decoder: ${s.decoder.backend} · fps ${s.decoder.fps.toFixed(1)} · drop ${s.decoder.dropped} · q ${s.decoder.queueDepth} · ${s.decoder.decodeLatencyMs.toFixed(1)} ms</div>`
      : '';
    const tx = s.transport
      ? `<div>transport: ${(s.transport.bitrateBps / 1e6).toFixed(2)} Mbps · rec ${s.transport.reconnectCount} · ${s.transport.bytesReceived} bytes</div>`
      : '';
    statsDiv.innerHTML = `
      <div>slot: ${s.slotId} · ${s.status} · health ${s.health}</div>
      ${tx}
      ${dec}
      <div>lastPts: ${s.lastFramePts.toFixed(0)} · age ${((performance.now() - s.lastFrameAt) / 1000).toFixed(1)}s</div>
    `;
    overlay.textContent = `${s.status}${s.decoder ? ' · ' + s.decoder.backend : ''}`;
  });
  wall.on('slotError', ({ error }) => {
    log('error', error.message);
  });
  // void to suppress no-unused
  void slot;
});

disconnectBtn.addEventListener('click', () => {
  wall.destroy();
  bound = false;
  log('info', 'disconnected');
});

window.addEventListener('resize', () => {
  if (!bound) return;
  // we don't have direct access to the slot here; rebuild bind on resize for MVP
  // (later, wall should expose slots and re-emit resize)
});

// initial bind so canvas shows placeholder
wall.bindChannel('ch1', canvas, { protocol: 'ws-flv', url: '' });

function log(level: 'info' | 'error', msg: string): void {
  const line = document.createElement('div');
  line.className = level;
  line.textContent = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  logDiv.appendChild(line);
  logDiv.scrollTop = logDiv.scrollHeight;
  while (logDiv.children.length > 50) logDiv.removeChild(logDiv.firstChild!);
}

(window as unknown as { MonitorWall: typeof MonitorWall }).MonitorWall = MonitorWall;
void codecSel;
