/**
 * hq-video-player demo: MSE / ZLM WebRTC 视频墙压力测试。
 *
 * 主题:验证 mpegts.js + MediaSource 在 N 路并行播放下的实际表现。
 * - 默认 32 路,8×4 网格;支持 mpegts.js/MSE 与 ZLM WebRTC。
 * - 每路直接接同一个 FLV URL ⇒ mpegts.js 自己开 WebSocket,所以 32 路 = 32 条 ws-flv 连接
 *   (这是 MSE 路径独有的成本;WebCodecs 走共享 transport.worker,只有一条 ws)。
 * - 通过 video.requestVideoFrameCallback 计每路 decoded fps;PerformanceObserver 数 long-task;
 *   Performance.memory 取 JS heap。
 * - 右侧面板汇总 + 小折线图,直观看到步进启动 / 解码抖动 / 内存增长。
 *
 * 控制:
 *   - 网格规模:4×4 (16) / 8×4 (32) / 8×8 (64)
 *   - 协议:ws-flv / http-flv / https-flv(mpegts.js 支持的子集,其他协议会报错)
 *   - URL:同一来源默认给所有通道复用(mpegts.js 内部按 URL 缓存)
 *   - 启动:步进模式(每 250 ms 启动 8 路),便于看负载曲线上升
 *   - 暂停/恢复:hqVideoPlayer.pause / connect
 */

import { hqVideoPlayer } from '@core/hqVideoPlayer';
import type { SourceOptions } from '@shared/protocol';
import './ui/styles/wall.css';

const app = document.getElementById('app');
if (!app) throw new Error('#app missing');

const DEFAULT_URL = 'ws://172.168.80.238:80/rtp/34020000001320000001_34020000001320000010.live.flv?originTypeStr=rtp_push&videoCodec=H265';
const DEFAULT_ZLM_WEBRTC_URL = 'http://172.168.80.238:80/index/api/webrtc?app=rtp&stream=34020000001320000001_34020000001320000010&type=play&originTypeStr=rtp_push&videoCodec=H264';

// 网格规格
type LayoutSpec = { cols: number; rows: number; count: number; label: string };
const LAYOUTS: LayoutSpec[] = [
  { cols: 4, rows: 4, count: 16, label: '4×4 = 16' },
  { cols: 8, rows: 4, count: 32, label: '8×4 = 32' },
  { cols: 8, rows: 8, count: 64, label: '8×8 = 64' },
];
// 1 是 32 路布局 (index 1);非空断言避免 noUncheckedIndexedAccess 报错
let currentLayout: LayoutSpec = LAYOUTS[1]!;

// ---------- HTML 骨架 ----------

app.innerHTML = `
  <header class="topbar">
    <span class="brand">HQ Monitor Wall</span>
    <span class="subtitle" id="mode-subtitle">32ch MSE 压力测试 · mpegts.js + MediaSource · 观察 main-thread / heap / 帧率</span>
  </header>
  <main class="stage stress-stage">
    <div class="viewport stress-viewport" id="wall">
      <div id="video-grid" class="stress-grid"></div>
    </div>
    <aside class="panel stress-panel">
      <div class="row">
        <label for="url">WS-FLV URL (MSE 或 H.265 回退源，所有通道复用)</label>
        <input id="url" type="text" value="${DEFAULT_URL}" />
      </div>
      <div class="row">
        <label for="protocol">播放协议</label>
        <select id="protocol">
          <option value="ws-flv" selected>ws-flv</option>
          <option value="http-flv">http-flv</option>
          <option value="https-flv">https-flv</option>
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
          <option value="0">不步进 (一口气全连)</option>
          <option value="4" selected>4 路 / 250ms</option>
          <option value="8">8 路 / 250ms</option>
          <option value="16">16 路 / 250ms</option>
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
      <div class="kv"><span id="m-connection-label">ws 连接数 (估计)</span><b id="m-ws-count">—</b></div>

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
  .stress-slot video {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: contain;
    background: #000;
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
    z-index: 2;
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
    z-index: 2;
  }
  .stress-slot__live .ok { color: #65d69a; }
  .stress-slot__live .warn { color: #e8b34a; }
  .stress-slot__live .err { color: #ff7e7e; }
  .stress-slot[data-status="playing"] { border-color: #2c5d44; }
  .stress-slot[data-status="buffering"] { border-color: #6b5218; }
  .stress-slot[data-status="reconnecting"] { border-color: #6b5218; animation: stress-pulse 1.4s ease-in-out infinite; }
  .stress-slot[data-status="frozen"] { border-color: #6b5218; }
  .stress-slot[data-status="connecting"] { border-color: #2c5d44; }
  .stress-slot[data-status="error"],
  .stress-slot[data-status="no-signal"] { border-color: #5a2a2a; }
  .stress-slot[data-status="paused"] { border-color: #2a3a4a; }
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
  .kv b.ok { color: #65d69a; }
  .kv b.warn { color: #e8b34a; }
  .kv b.err { color: #ff7e7e; }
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
  video: HTMLVideoElement;
  tag: HTMLElement;
  liveLabel: HTMLElement;
  statusLabel: HTMLElement;
  fpsEl: HTMLElement;
  frames: number;
  lastSnapshotFrames: number;
  lastSnapshotAt: number;
  rvfcHandle: number | null;
  started: boolean;
  /** 取消 rvfc self-rearm (内部挂载,避免 TS private field 与 codegen 冲突) */
  cancelRvfc: boolean;
  slot: ReturnType<typeof hqVideoPlayer.bindVideoChannel> | null;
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

hqVideoPlayer.configure({ decoderBackend: 'mse', decoderMode: 'auto', fitMode: 'contain', autoStart: false });

function isWebRtcMode(): boolean {
  return protocolSelect.value === 'webrtc';
}

function updateProtocolUi(): void {
  const webRtc = isWebRtcMode();
  webRtcOptions.hidden = !webRtc;
  mConnectionLabel.textContent = webRtc ? 'PeerConnection 数 (估计)' : 'ws 连接数 (估计)';
  modeSubtitle.textContent = webRtc
    ? 'ZLM WebRTC 压力测试 · H.265 失败时自动回退 WS-FLV + MSE'
    : 'MSE 压力测试 · mpegts.js + MediaSource · 观察 main-thread / heap / 帧率';
}

// ---------- grid 构建 ----------

function rebuildGrid(): void {
  grid.style.gridTemplateColumns = `repeat(${currentLayout.cols}, 1fr)`;
  grid.style.gridTemplateRows = `repeat(${currentLayout.rows}, 1fr)`;
  grid.innerHTML = '';
  meters = [];

  for (let i = 0; i < currentLayout.count; i++) {
    const slot = document.createElement('div');
    slot.className = 'stress-slot';
    slot.dataset.status = 'idle';
    slot.dataset.index = String(i);
    const tag = document.createElement('div');
    tag.className = 'stress-slot__tag';
    tag.textContent = `#${i.toString().padStart(2, '0')} ${isWebRtcMode() ? 'webrtc' : 'mse'}`;
    slot.appendChild(tag);

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.disablePictureInPicture = true;
    slot.appendChild(video);

    const live = document.createElement('div');
    live.className = 'stress-slot__live';
    live.innerHTML = `<span class="status" data-status="">idle</span><span class="fps">0.0 fps</span>`;
    slot.appendChild(live);

    grid.appendChild(slot);

    meters.push({
      index: i,
      video,
      tag,
      liveLabel: live,
      statusLabel: live.querySelector('.status') as HTMLElement,
      fpsEl: live.querySelector('.fps') as HTMLElement,
      frames: 0,
      lastSnapshotFrames: 0,
      lastSnapshotAt: performance.now(),
      rvfcHandle: null,
      started: false,
      cancelRvfc: false,
      slot: null,
    });
  }
  mCount.textContent = String(currentLayout.count);
}

// ---------- requestVideoFrameCallback 计每路 fps ----------

function attachRvfc(meter: SlotMeter): void {
  if (typeof meter.video.requestVideoFrameCallback !== 'function') {
    // 老浏览器兜底:没有 rvfc,只能靠 status 文字观察
    return;
  }
  meter.cancelRvfc = false;
  const tick = () => {
    if (meter.cancelRvfc || stopped) return;
    meter.frames += 1;
    totalFrames += 1;
    meter.rvfcHandle = meter.video.requestVideoFrameCallback(tick);
  };
  meter.rvfcHandle = meter.video.requestVideoFrameCallback(tick);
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
      // H.265 WebRTC 不可用时，使用调用方明确提供的 WS-FLV/MSE 回退源。
      fallback: preferredCodec === 'h265'
        ? { protocol: 'ws-flv', url: urlInput.value.trim() || DEFAULT_URL }
        : undefined,
    };
  }
  return {
    protocol: protocolSelect.value as SourceOptions['protocol'],
    url: urlInput.value.trim() || DEFAULT_URL,
    autoReconnect: true,
    maxReconnectAttempts: 5,
    reconnectDelayMs: 2000,
  };
}

function connectOne(meter: SlotMeter, source: SourceOptions): void {
  if (meter.cancelRvfc !== undefined) meter.cancelRvfc = false;
  const slot = hqVideoPlayer.bindVideoChannel(meter.video, source, {
    slotId: `s-${meter.index}`,
    decoderBackend: source.protocol === 'webrtc' ? 'webrtc' : 'mse',
    decoderMode: 'auto',
    fitMode: 'contain',
  });
  meter.slot = slot;
  meter.started = true;
  meter.lastSnapshotAt = performance.now();
  meter.lastSnapshotFrames = 0;
  attachRvfc(meter);

  slot.getPipeline().on('configured', ({ backend }) => {
    meter.tag.textContent = `#${meter.index.toString().padStart(2, '0')} ${backend}`;
  });
  slot.getPipeline().on('fallback', ({ from, to, code, message }) => {
    // 多格 H.265 同时回退时避免日志被相同信息淹没；每格标签仍会显示实际后端。
    if (meter.index === 0) log('info', `H.265 ${from} 已回退 ${to}: ${code} (${message})`);
  });

  slot.on('status', (status) => {
    const parent = meter.video.parentElement as HTMLElement | null;
    if (parent) parent.dataset.status = String(status);
    meter.statusLabel.textContent = String(status);
    meter.statusLabel.className = `status ${statusColorClass(status)}`;
    // 命中 playing 时清掉之前的角标
    if (status === 'playing') parent?.removeAttribute('data-code');
  });

  slot.on('stats', (stats) => {
    const parent = meter.video.parentElement as HTMLElement | null;
    if (!parent) return;
    if (stats.lastError && stats.lastError.code && stats.status !== 'playing') {
      parent.dataset.code = stats.lastError.code;
    } else if (stats.status === 'playing') {
      parent.removeAttribute('data-code');
    }
  });

  slot.on('error', (err) => {
    const code = extractErrorCode(err.message);
    const parent = meter.video.parentElement as HTMLElement | null;
    if (code && parent) parent.dataset.code = code;
    log('error', `[s-${meter.index}] ${err.message || String(err)}`);
  });

  // 立即启动;自管理管线会在 start() 内调用 pipeline.load(source)。
  slot.start();
}

/** Parse "[CODE] rest" shape produced by MonitorSlot's error wrapping. */
function extractErrorCode(message: string): string | null {
  const match = /^\[([A-Z_0-9]+)\]/.exec(message);
  return match?.[1] ?? null;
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
  if (hqVideoPlayer.getSlotIds().length > 0) hqVideoPlayer.clear();
  rebuildGrid();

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
    if (stopped) {
      connectionInProgress = false;
      return;
    }
    if (i >= meters.length) {
      // 全部 bind + start 完成(每路 connectOne 已经调用 slot.start())
      connectionInProgress = false;
      const backend = source.protocol === 'webrtc'
        ? `WebRTC (${source.preferredCodec === 'h265' ? 'H.265 自动 MSE 回退' : 'H.264'})`
        : 'MSE';
      log('info', `${meters.length} 路 ${backend} 通道已启动`);
      return;
    }
    // meters[i] 在 i < meters.length 时一定存在(loop guard)
    const meter = meters[i] as SlotMeter;
    connectOne(meter, source);
    i += 1;
    if (step === 0) {
      // 不步进:requestAnimationFrame 顺序循环,逐路启动(避免单帧占太多)
      requestAnimationFrame(next);
    } else if (i % step === 0 || i >= meters.length) {
      // 步进:每 250 ms 启 step 路
      setTimeout(next, STEP_MS);
    } else {
      // 步进累计未满 step,本帧继续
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
    meter.rvfcHandle = null;
  }
  hqVideoPlayer.clear();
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
  } catch {
    // 浏览器不支持 longtask(主要 Safari)
  }
}

// ---------- 1 Hz 聚合刷新 + chart ----------

function drawChart(): void {
  const ctx = chart.getContext('2d');
  if (!ctx) return;
  const w = chart.width;
  const h = chart.height;
  ctx.clearRect(0, 0, w, h);

  // 60 s 滑窗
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
    const x = ((now - p.t) / 60_000) * w; // 旧的右,新左;这里我们反向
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
    const status = (meter.video.parentElement as HTMLElement | null)?.dataset.status ?? 'idle';
    if (status === 'playing') playing += 1;
    else if (status === 'buffering') buffering += 1;
    else if (status === 'error' || status === 'no-signal') error += 1;

    // 单路 fps:本秒 delta 帧 / 本秒时间窗
    const snapDt = (now - meter.lastSnapshotAt) / 1000;
    if (snapDt >= 0.5) {
      const fps = (meter.frames - meter.lastSnapshotFrames) / snapDt;
      meter.fpsEl.textContent = `${fps.toFixed(1)} fps · ${meter.frames}f`;
      meter.lastSnapshotFrames = meter.frames;
      meter.lastSnapshotAt = now;
    }
  }

  // 聚合 fps:delta(总帧) / delta(时间)
  const framesNow = totalFrames;
  const aggregateDt = (now - aggregateFpsTickAt) / 1000;
  if (aggregateDt >= 0.5) {
    aggregateFps = (framesNow - aggregateFramesBaseline) / aggregateDt;
    aggregateFramesBaseline = framesNow;
    aggregateFpsTickAt = now;
    fpsHistory.push({ t: now, fps: aggregateFps });
    if (fpsHistory.length > 240) fpsHistory.shift();
  }
  // ws 数 ≈ playing + buffering + (创建中但还没出第一帧的连接)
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
  hqVideoPlayer.clear();
  rebuildGrid();
  log('info', `网格已切换为 ${currentLayout.label}`);
});

protocolSelect.addEventListener('change', () => {
  updateProtocolUi();
  hqVideoPlayer.clear();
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

// 初始化
updateProtocolUi();
rebuildGrid();
log('info', `就绪 ${currentLayout.label}·${protocolSelect.value}·点击 Connect All 启动`);
log('info', '提示:MSE 每路一条 ws-flv；WebRTC 每路一个 PeerConnection，带宽、解码和服务端容量都是首要瓶颈');

// MSE 模式的环境预检；WebRTC 模式需要 HTTPS/localhost 与 RTCPeerConnection。
if (!(window as { hasMse?: boolean }).hasMse && typeof MediaSource === 'undefined') {
  log('error', '当前环境不支持 MediaSource，WS-FLV/MSE 播放与 H.265 回退不可用');
}
