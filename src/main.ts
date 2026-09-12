/**
 * hq-video-player demo:多 Player 实例 N 路监控墙压力测试。
 *
 * 主题:用 0.3.0 的实例化 Player API 同时跑 32 路。
 * - 每个 grid cell 持有独立的 Player 实例(Player.slotId = s-<index>);
 * - 每个 Player 内部创建一个 <video> + 控制条 + 浮层;
 * - Player → MonitorSlot → RenderPipeline 的链路不变,但 host 现在由 Player 管理 DOM 而非 <video> 节点;
 * - 共享 TransportWorkerHub / DecoderWorkerHub 实例保持不变(N 个 Player 共享 1 个 transport.worker
 *   + 1 个 decoder.worker,资源开销不会爆炸)。
 *
 * 控制:
 *   - 网格规模:4×4 (16) / 8×4 (32) / 8×8 (64)
 *   - 协议:ws-flv / http-flv / webrtc
 *   - URL:同一来源默认给所有通道复用
 *   - 启动:步进模式(每 250 ms 启动 step 路)
 *   - 暂停/恢复:遍历 players map 调 pause/resume
 */

import type { SourceOptions } from '@shared/protocol';
import { Player } from '@core/Player';
import type { SourceProtocol } from '@shared/protocol';
import './ui/styles/wall.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app missing');

const DEFAULT_URL = 'ws://172.168.80.238:80/rtp/34020000001320000001_34020000001320000010.live.flv?originTypeStr=rtp_push&audioCodec=G711A&videoCodec=H264';
const DEFAULT_ZLM_WEBRTC_URL = 'http://172.168.80.238:80/index/api/webrtc?app=rtp&stream=34020000001320000001_34020000001320000010&type=play&originTypeStr=rtp_push&audioCodec=G711A&videoCodec=H264';

// 网格规格
type LayoutSpec = { cols: number; rows: number; count: number; label: string };
const LAYOUTS: LayoutSpec[] = [
  { cols: 4, rows: 4, count: 16, label: '4×4 = 16' },
  { cols: 8, rows: 4, count: 32, label: '8×4 = 32' },
  { cols: 8, rows: 8, count: 64, label: '8×8 = 64' },
];
let currentLayout: LayoutSpec = LAYOUTS[1]!;

// ---------- HTML 骨架 ----------

app.innerHTML = `
  <header class="topbar">
    <span class="brand">HQ Monitor Wall</span>
    <span class="subtitle" id="mode-subtitle">32 Player 实例 · 共享 transport/decoder worker · 观察 main-thread / heap / 帧率</span>
  </header>
  <main class="stage stress-stage">
    <div class="viewport stress-viewport" id="wall">
      <div id="video-grid" class="stress-grid"></div>
    </div>
    <aside class="panel stress-panel">
      <div class="row">
        <label for="url">WS-FLV URL (所有通道复用)</label>
        <input id="url" type="text" value="${DEFAULT_URL}" />
      </div>
      <div class="row">
        <label for="protocol">播放协议</label>
        <select id="protocol">
          <option value="ws-flv" selected>ws-flv</option>
          <option value="http-flv">http-flv</option>
          <option value="webrtc">ZLM WebRTC</option>
        </select>
      </div>
      <div id="webrtc-options" hidden>
        <div class="row">
          <label for="webrtc-url">ZLM WebRTC SDP URL</label>
          <input id="webrtc-url" type="text" value="${DEFAULT_ZLM_WEBRTC_URL}" />
        </div>
        <div class="row">
          <label for="webrtc-signaling">信令格式</label>
          <select id="webrtc-signaling">
            <option value="zlm-sdk" selected>ZLM SDK: /index/api/webrtc</option>
            <option value="whep">WHEP: /index/api/whep</option>
          </select>
        </div>
        <div class="row">
          <label for="webrtc-codec">优先视频编码</label>
          <select id="webrtc-codec">
            <option value="h264" selected>H.264 (标准 ZLM WebRTC)</option>
            <option value="h265">H.265 / HEVC (失败回退 WS-FLV/MSE)</option>
          </select>
        </div>
      </div>
      <div class="row">
        <label for="layout">网格规模</label>
        <select id="layout">
          ${LAYOUTS.map((l, i) => `<option value="${i}" ${i === 1 ? 'selected' : ''}>${l.label}</option>`).join('')}
        </select>
      </div>
      <div class="row">
        <label for="stagger">步进启动 (每 250 ms 启动 N 路)</label>
        <select id="stagger">
          <option value="0">不步进</option>
          <option value="4" selected>4 路 / 250ms</option>
          <option value="8">8 路 / 250ms</option>
          <option value="16">16 路 / 250ms</option>
        </select>
      </div>
      <div class="row">
        <label for="rotate">视频旋转 (0 = 不显示旋转按钮)</label>
        <select id="rotate">
          <option value="0" selected>0° (隐藏旋转按钮)</option>
          <option value="90">90° (显示旋转按钮 + 旋转视频)</option>
          <option value="180">180°</option>
          <option value="270">270°</option>
        </select>
      </div>
      <div class="row">
        <label for="scale">视频缩放 (1 = 不显示缩放按钮)</label>
        <select id="scale">
          <option value="1" selected>1.0× (隐藏缩放按钮)</option>
          <option value="1.5">1.5× (显示缩放按钮 + 放大视频)</option>
          <option value="2">2.0×</option>
        </select>
      </div>
      <div class="row btn-row">
        <button id="connect">Connect All</button>
        <button id="disconnect">Disconnect All</button>
      </div>

      <hr class="sep" />

      <div class="kv"><span>总通道</span><b id="m-count">—</b></div>
      <div class="kv"><span>playing</span><b id="m-playing" class="ok">0</b></div>
      <div class="kv"><span>buffering</span><b id="m-buffering" class="warn">0</b></div>
      <div class="kv"><span>error / no-signal</span><b id="m-error" class="err">0</b></div>

      <hr class="sep" />

      <div class="kv"><span>累计 decoded 帧 (sum)</span><b id="m-frames-total">0</b></div>
      <div class="kv"><span>聚合解码 fps (sum)</span><b id="m-aggregate-fps">0.0</b></div>
      <div class="kv"><span>长任务 (longtask) 累计</span><b id="m-longtasks">0</b></div>
      <div class="kv"><span>长任务最坏一次</span><b id="m-longtask-worst">0 ms</b></div>
      <div class="kv"><span>JS heap used</span><b id="m-heap">— MB</b></div>
      <div class="kv"><span id="m-connection-label">连接数 (估计)</span><b id="m-ws-count">—</b></div>

      <hr class="sep" />

      <div class="row">
        <label>聚合 fps 历史 (60 s)</label>
        <canvas id="chart" width="320" height="100"></canvas>
      </div>

      <div class="log" id="log"></div>
    </aside>
  </main>
`;

// 注入 stress 专用样式 (不动 wall.css)
const style = document.createElement('style');
style.textContent = `
  .stress-stage { grid-template-columns: 1fr 340px; }
  .stress-grid {
    display: grid;
    gap: 4px;
    padding: 6px;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    background: #05080c;
  }
  .stress-slot {
    position: relative;
    background: #000;
    border: 1px solid #1f2733;
    border-radius: 4px;
    overflow: hidden;
    min-width: 0;
    min-height: 0;
  }
  .stress-slot__tag {
    position: absolute;
    top: 0;
    left: 0;
    font: 11px ui-monospace, 'Cascadia Code', monospace;
    color: #c0d2e8;
    background: rgba(15, 22, 33, 0.78);
    padding: 2px 6px;
    border-bottom-right-radius: 4px;
    pointer-events: none;
    z-index: 5;
  }
  .stress-slot__live {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    font: 11px ui-monospace, 'Cascadia Code', monospace;
    background: rgba(5, 8, 12, 0.78);
    color: #7a8696;
    padding: 2px 6px;
    display: flex;
    justify-content: space-between;
    pointer-events: none;
    z-index: 5;
  }
  .stress-slot__live .ok  { color: #65d69a; }
  .stress-slot__live .warn { color: #e8b34a; }
  .stress-slot__live .err  { color: #ff7e7e; }
  .stress-slot[data-status="playing"]      { border-color: #2c5d44; }
  .stress-slot[data-status="buffering"]    { border-color: #6b5218; }
  .stress-slot[data-status="reconnecting"] { border-color: #6b5218; animation: stress-pulse 1.4s ease-in-out infinite; }
  .stress-slot[data-status="frozen"]       { border-color: #6b5218; }
  .stress-slot[data-status="connecting"]   { border-color: #2c5d44; }
  .stress-slot[data-status="error"],
  .stress-slot[data-status="no-signal"]    { border-color: #5a2a2a; }
  .stress-slot[data-status="paused"]       { border-color: #2a3a4a; }
  /* Player 内部 <video> 由 Player 自管,这里只覆盖 max 缩放。 */
  .stress-slot .hq-player { width: 100% !important; height: 100% !important; }
  .stress-slot .hq-player__stage video { width: 100%; height: 100%; }
  /* 隐藏每路 Player 的控制条,避免控制条叠加;保留 overlays */
  .stress-slot .hq-player__watermark,
  .stress-slot .hq-player__logo,
  .stress-slot__tag::after {
    content: attr(data-code);
    display: none;
    margin-left: 6px;
    padding: 0 4px;
    background: rgba(232, 79, 79, 0.18);
    color: #ffb1b1;
    border-radius: 2px;
    font-size: 10px;
    letter-spacing: 0.04em;
    text-transform: none;
  }
  .stress-slot[data-code] .stress-slot__tag::after {
    display: inline-block;
  }
  @keyframes stress-pulse {
    0%, 100% { border-color: #6b5218; }
    50% { border-color: #b58a3a; }
  }
  .kv {
    display: flex;
    justify-content: space-between;
    font-family: ui-monospace, 'Cascadia Code', monospace;
    font-size: 12px;
    color: #c0d2e8;
    padding: 2px 0;
  }
  .kv b { color: #d4dbe5; font-weight: 600; }
  .kv b.ok   { color: #65d69a; }
  .kv b.warn { color: #e8b34a; }
  .kv b.err  { color: #ff7e7e; }
  hr.sep { border: none; border-top: 1px solid #1f2733; margin: 8px 0; }
  #chart { width: 100%; height: 100px; background: #05080c; border: 1px solid #1f2733; border-radius: 4px; }
`;
document.head.appendChild(style);

// ---------- DOM 引用 ----------

const urlInput = document.getElementById('url') as HTMLInputElement;
const protocolSelect = document.getElementById('protocol') as HTMLSelectElement;
const webRtcOptions = document.getElementById('webrtc-options') as HTMLDivElement;
const webRtcUrlInput = document.getElementById('webrtc-url') as HTMLInputElement;
const webRtcSignalingSelect = document.getElementById('webrtc-signaling') as HTMLSelectElement;
const webRtcCodecSelect = document.getElementById('webrtc-codec') as HTMLSelectElement;
const layoutSelect = document.getElementById('layout') as HTMLSelectElement;
const staggerSelect = document.getElementById('stagger') as HTMLSelectElement;
const rotateSelect = document.getElementById('rotate') as HTMLSelectElement;
const scaleSelect = document.getElementById('scale') as HTMLSelectElement;
const connectBtn = document.getElementById('connect') as HTMLButtonElement;
const disconnectBtn = document.getElementById('disconnect') as HTMLButtonElement;
const grid = document.getElementById('video-grid') as HTMLDivElement;
const chart = document.getElementById('chart') as HTMLCanvasElement;
const logDiv = document.getElementById('log') as HTMLDivElement;

const mCount = document.getElementById('m-count') as HTMLElement;
const mPlaying = document.getElementById('m-playing') as HTMLElement;
const mBuffering = document.getElementById('m-buffering') as HTMLElement;
const mError = document.getElementById('m-error') as HTMLElement;
const mFramesTotal = document.getElementById('m-frames-total') as HTMLElement;
const mAggregateFps = document.getElementById('m-aggregate-fps') as HTMLElement;
const mLongTasks = document.getElementById('m-longtasks') as HTMLElement;
const mLongTaskWorst = document.getElementById('m-longtask-worst') as HTMLElement;
const mHeap = document.getElementById('m-heap') as HTMLElement;
const mWsCount = document.getElementById('m-ws-count') as HTMLElement;
const mConnectionLabel = document.getElementById('m-connection-label') as HTMLElement;
const modeSubtitle = document.getElementById('mode-subtitle') as HTMLElement;

// ---------- 全局状态 ----------

interface SlotMeter {
  index: number;
  player: Player | null;
  video: HTMLVideoElement | null;
  /** requestVideoFrameCallback handle */
  rvfcHandle: number | null;
  cancelRvfc: boolean;
  container: HTMLElement;
  tag: HTMLElement;
  statusLabel: HTMLElement;
  fpsEl: HTMLElement;
  frames: number;
  lastSnapshotFrames: number;
  lastSnapshotAt: number;
}

let meters: SlotMeter[] = [];
let totalFrames = 0;
let totalLongTasks = 0;
let worstLongTask = 0;
let wsEstimated = 0;
let aggregateFramesBaseline = 0;
let aggregateFpsTickAt = performance.now();
let aggregateFps = 0;
let fpsHistory: { t: number; fps: number }[] = [];
let connectionInProgress = false;
let stopped = false;

function isWebRtcMode(): boolean {
  return protocolSelect.value === 'webrtc';
}

function updateProtocolUi(): void {
  const webRtc = isWebRtcMode();
  webRtcOptions.hidden = !webRtc;
  mConnectionLabel.textContent = webRtc ? 'PeerConnection 数 (估计)' : '连接数 (估计)';
  modeSubtitle.textContent = webRtc
    ? '多 Player 实例 · ZLM WebRTC + 共享 worker'
    : '多 Player 实例 · MSE 后端 + 共享 worker';
}

// ---------- grid 构建 ----------

function destroyAllMeters(): void {
  for (const m of meters) {
    m.cancelRvfc = true;
    if (m.player) try { m.player.destroy(); } catch { /* ignore */ }
  }
  meters = [];
  grid.innerHTML = '';
}

function rebuildGrid(): void {
  destroyAllMeters();
  grid.style.gridTemplateColumns = `repeat(${currentLayout.cols}, 1fr)`;
  grid.style.gridTemplateRows = `repeat(${currentLayout.rows}, 1fr)`;

  for (let i = 0; i < currentLayout.count; i++) {
    const slot = document.createElement('div');
    slot.className = 'stress-slot';
    slot.dataset.status = 'idle';
    slot.dataset.index = String(i);
    const tag = document.createElement('div');
    tag.className = 'stress-slot__tag';
    tag.textContent = `#${i.toString().padStart(2, '0')} ${isWebRtcMode() ? 'webrtc' : 'mse'}`;
    slot.appendChild(tag);

    const host = document.createElement('div');
    host.style.position = 'absolute';
    host.style.inset = '0';
    slot.appendChild(host);

    const live = document.createElement('div');
    live.className = 'stress-slot__live';
    live.innerHTML = `<span class="status" data-status="">idle</span><span class="fps">0.0 fps</span>`;
    slot.appendChild(live);

    grid.appendChild(slot);

    meters.push({
      index: i,
      player: null,
      video: null,
      rvfcHandle: null,
      cancelRvfc: false,
      container: host,
      tag,
      statusLabel: live.querySelector('.status') as HTMLElement,
      fpsEl: live.querySelector('.fps') as HTMLElement,
      frames: 0,
      lastSnapshotFrames: 0,
      lastSnapshotAt: performance.now(),
    });
  }
  mCount.textContent = String(currentLayout.count);
}

// ---------- requestVideoFrameCallback 计每路 fps ----------

function attachRvfc(meter: SlotMeter): void {
  const video = meter.video;
  if (!video || typeof video.requestVideoFrameCallback !== 'function') return;
  meter.cancelRvfc = false;
  const tick = () => {
    if (meter.cancelRvfc || stopped) return;
    meter.frames += 1;
    totalFrames += 1;
    meter.rvfcHandle = video.requestVideoFrameCallback(tick);
  };
  meter.rvfcHandle = video.requestVideoFrameCallback(tick);
}

// ---------- 通道连接 ----------

function buildSource(): SourceOptions {
  if (isWebRtcMode()) {
    const preferredCodec = webRtcCodecSelect.value as 'h264' | 'h265';
    return {
      protocol: 'webrtc',
      url: webRtcUrlInput.value.trim() || DEFAULT_ZLM_WEBRTC_URL,
      signaling: webRtcSignalingSelect.value as 'zlm-sdk' | 'whep',
      preferredCodec,
      receiveAudio: false,
      autoReconnect: true,
      maxReconnectAttempts: 5,
      reconnectDelayMs: 2000,
      firstFrameTimeoutMs: 8000,
      fallback: preferredCodec === 'h265'
        ? { protocol: 'ws-flv', url: urlInput.value.trim() || DEFAULT_URL }
        : undefined,
    };
  }
  return {
    protocol: protocolSelect.value as SourceProtocol,
    url: urlInput.value.trim() || DEFAULT_URL,
    autoReconnect: true,
    maxReconnectAttempts: 5,
    reconnectDelayMs: 2000,
  };
}

function connectOne(meter: SlotMeter, source: SourceOptions): void {
  meter.cancelRvfc = false;
  const protocol = source.protocol;
  const player = new Player({
    container: meter.container,
    source,
    decoderBackend: protocol === 'webrtc' ? 'webrtc' : 'mse',
    decoderMode: 'auto',
    fitMode: 'contain',
    isLive: true,
    autoplay: true,
    muted: true,
    rotate: Number(rotateSelect.value) as 0 | 90 | 180 | 270, // != 0 时控制条出现旋转按钮
    scale: Number(scaleSelect.value),                          // != 1 时控制条出现缩放按钮
    // watermark 配置后控制条出现水印/清空两个按钮
    watermark: { text: 'HQ-Demo', alpha: 0.35, color: '#4ad6ff', fontSize: 18 },
    heartbeat: 2000,
    timeout: 5000,
  });
  meter.player = player;
  meter.video = player.container.getVideoElement();
  meter.lastSnapshotAt = performance.now();
  meter.lastSnapshotFrames = 0;
  attachRvfc(meter);

  // 外层 .stress-slot 节点;Player 内部 host 是 meter.container
  const slotEl = meter.container.parentElement as HTMLElement | null;

  player.on('state', (status) => {
    if (slotEl) {
      slotEl.dataset.status = String(status);
    }
    meter.statusLabel.textContent = String(status);
    meter.statusLabel.className = `status ${statusColorClass(status)}`;
    if (status === 'playing' && slotEl) slotEl.removeAttribute('data-code');
  });
  player.on('stats', (stats) => {
    if (stats.lastError && stats.lastError.code && stats.status !== 'playing') {
      if (slotEl) slotEl.dataset.code = stats.lastError.code;
    } else if (stats.status === 'playing' && slotEl) {
      slotEl.removeAttribute('data-code');
    }
    if (stats.decoder) {
      meter.tag.textContent = `#${meter.index.toString().padStart(2, '0')} ${stats.decoder.backend}`;
    }
  });
  player.on('error', (err) => {
    if (err.code && slotEl) slotEl.dataset.code = err.code;
    if (meter.index === 0) log('error', `[s-${meter.index}] ${err.code}: ${err.message}`);
  });
}

function statusColorClass(status: string): string {
  if (status === 'playing') return 'ok';
  if (status === 'buffering') return 'warn';
  if (status === 'error' || status === 'no-signal') return 'err';
  return '';
}

function connectAll(): void {
  if (connectionInProgress) return;
  if (meters.length === 0 || meters.length !== currentLayout.count) rebuildGrid();

  // 重置全局计数器
  totalFrames = 0;
  totalLongTasks = 0;
  worstLongTask = 0;
  wsEstimated = 0;
  fpsHistory = [];
  aggregateFramesBaseline = 0;
  aggregateFpsTickAt = performance.now();
  aggregateFps = 0;
  stopped = false;

  connectionInProgress = true;
  const source = buildSource();
  const step = Number(staggerSelect.value); // 每 250 ms 启 N 路;0 = 不步进
  const STEP_MS = 250;

  let i = 0;
  const next = () => {
    if (stopped) { connectionInProgress = false; return; }
    if (i >= meters.length) {
      connectionInProgress = false;
      const backend = source.protocol === 'webrtc'
        ? `WebRTC (${source.preferredCodec === 'h265' ? 'H.265 自动 MSE 回退' : 'H.264'})`
        : 'MSE';
      log('info', `${meters.length} 路 ${backend} 通道已启动`);
      return;
    }
    const meter = meters[i] as SlotMeter;
    connectOne(meter, source);
    i += 1;
    if (step === 0) {
      requestAnimationFrame(next);
    } else if (i % step === 0 || i >= meters.length) {
      setTimeout(next, STEP_MS);
    } else {
      requestAnimationFrame(next);
    }
  };
  next();
}

function disconnectAll(): void {
  stopped = true;
  connectionInProgress = false;
  for (const meter of meters) {
    meter.cancelRvfc = true;
  }
  destroyAllMeters();
  rebuildGrid();
  log('info', '已清空全部通道');
}

// ---------- longtask observer ----------

if (typeof PerformanceObserver !== 'undefined') {
  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        totalLongTasks += 1;
        const dur = Math.round(entry.duration);
        if (dur > worstLongTask) worstLongTask = dur;
      }
    });
    obs.observe({ type: 'longtask', buffered: true });
  } catch { /* Safari 等长任务 API 不支持 */ }
}

// ---------- 1 Hz 聚合刷新 + chart ----------

function drawChart(): void {
  const ctx = chart.getContext('2d');
  if (!ctx) return;
  const w = chart.width;
  const h = chart.height;
  ctx.clearRect(0, 0, w, h);

  const now = performance.now();
  fpsHistory = fpsHistory.filter((p) => now - p.t < 60_000);
  if (fpsHistory.length < 2) return;

  const maxFps = Math.max(60, ...fpsHistory.map((p) => p.fps));
  const minFps = 0;
  ctx.strokeStyle = '#1f2733';
  ctx.lineWidth = 1;
  for (let i = 0; i < 4; i++) {
    const y = (h / 4) * i + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  ctx.strokeStyle = '#4ad6ff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  fpsHistory.forEach((p, idx) => {
    const x = ((now - p.t) / 60_000) * w;
    const px = w - x;
    const py = h - ((p.fps - minFps) / (maxFps - minFps)) * h;
    if (idx === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.stroke();
}

function refreshAggregate(): void {
  let playing = 0;
  let buffering = 0;
  let error = 0;
  const now = performance.now();

  for (const meter of meters) {
    const slot = meter.container.parentElement as HTMLElement | null;
    const status = slot?.dataset.status ?? 'idle';
    if (status === 'playing') playing += 1;
    else if (status === 'buffering') buffering += 1;
    else if (status === 'error' || status === 'no-signal') error += 1;

    const snapDt = (now - meter.lastSnapshotAt) / 1000;
    if (snapDt >= 0.5) {
      const fps = (meter.frames - meter.lastSnapshotFrames) / snapDt;
      meter.fpsEl.textContent = `${fps.toFixed(1)} fps · ${meter.frames}f`;
      meter.lastSnapshotFrames = meter.frames;
      meter.lastSnapshotAt = now;
    }
  }

  const framesNow = totalFrames;
  const aggregateDt = (now - aggregateFpsTickAt) / 1000;
  if (aggregateDt >= 0.5) {
    aggregateFps = (framesNow - aggregateFramesBaseline) / aggregateDt;
    aggregateFramesBaseline = framesNow;
    aggregateFpsTickAt = now;
    fpsHistory.push({ t: now, fps: aggregateFps });
    if (fpsHistory.length > 240) fpsHistory.shift();
  }
  wsEstimated = playing + buffering;

  mPlaying.textContent = String(playing);
  mBuffering.textContent = String(buffering);
  mError.textContent = String(error);
  mFramesTotal.textContent = framesNow.toString();
  mAggregateFps.textContent = aggregateFps.toFixed(1);
  mLongTasks.textContent = String(totalLongTasks);
  mLongTaskWorst.textContent = `${worstLongTask} ms`;
  mWsCount.textContent = String(wsEstimated);

  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  if (mem) {
    mHeap.textContent = `${(mem.usedJSHeapSize / 1024 / 1024).toFixed(1)} MB`;
  } else {
    mHeap.textContent = 'unsupported';
  }

  drawChart();
}

setInterval(refreshAggregate, 1000);

// ---------- 日志 ----------

function log(level: 'info' | 'error', message: string): void {
  const line = document.createElement('div');
  line.className = level;
  line.textContent = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
  logDiv.appendChild(line);
  logDiv.scrollTop = logDiv.scrollHeight;
  while (logDiv.children.length > 80) logDiv.removeChild(logDiv.firstChild!);
}

// ---------- 事件 ----------

connectBtn.addEventListener('click', () => {
  if (currentLayout.count > 32) {
    const mode = isWebRtcMode() ? 'WebRTC' : 'MSE';
    log('error', `当前布局 ${currentLayout.label} 超过 32 路;${mode} 多路播放会显著增加网络、解码与浏览器资源压力，请确认带宽和服务端容量`);
  }
  connectAll();
});
disconnectBtn.addEventListener('click', disconnectAll);

layoutSelect.addEventListener('change', () => {
  const idx = Number(layoutSelect.value);
  const next = LAYOUTS[idx];
  if (next) currentLayout = next;
  destroyAllMeters();
  rebuildGrid();
  log('info', `网格已切换为 ${currentLayout.label}`);
});

protocolSelect.addEventListener('change', () => {
  updateProtocolUi();
  destroyAllMeters();
  rebuildGrid();
  log('info', `协议切换为 ${protocolSelect.value};已清空现有连接，请重新 Connect All`);
});

urlInput.addEventListener('change', () => {
  log('info', 'WS-FLV URL 已修改;需 Disconnect → Connect 生效');
});

webRtcUrlInput.addEventListener('change', () => {
  log('info', 'ZLM WebRTC SDP URL 已修改;需 Disconnect → Connect 生效');
});

webRtcSignalingSelect.addEventListener('change', () => {
  log('info', `WebRTC 信令切换为 ${webRtcSignalingSelect.value};需 Disconnect → Connect 生效`);
});

webRtcCodecSelect.addEventListener('change', () => {
  log('info', `WebRTC 优先编码切换为 ${webRtcCodecSelect.value};需 Disconnect → Connect 生效`);
});

// rotate/scale 变化会直接影响 Player 可选按钮 (showRotate/showScale) 和视觉表现,
// 因此需要 destroy 现有 Player 并按新配置重建。
function rebuildPlayersForUiChange(reason: string): void {
  const hadPlayers = meters.some((m) => m.player !== null);
  destroyAllMeters();
  rebuildGrid();
  if (hadPlayers) {
    log('info', `${reason};已重建网格，请重新 Connect All 生效`);
  } else {
    log('info', `${reason};点击 Connect All 启动`);
  }
}

rotateSelect.addEventListener('change', () => {
  rebuildPlayersForUiChange(`旋转角切换为 ${rotateSelect.value}°${rotateSelect.value !== '0' ? ' (启用旋转按钮)' : ' (隐藏旋转按钮)'}`);
});

scaleSelect.addEventListener('change', () => {
  rebuildPlayersForUiChange(`缩放切换为 ${scaleSelect.value}×${scaleSelect.value !== '1' ? ' (启用缩放按钮)' : ' (隐藏缩放按钮)'}`);
});

// 初始化
updateProtocolUi();
rebuildGrid();
log('info', `就绪 ${currentLayout.label}·${protocolSelect.value}·点击 Connect All 启动`);
log('info', '提示:本压测采用 N 个独立 Player 实例;Transport / Decoder Worker 仍共享');

// MSE 模式的环境预检
if (typeof MediaSource === 'undefined') {
  log('error', '当前环境不支持 MediaSource，WS-FLV/MSE 播放与 H.265 回退不可用');
}
