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

const app = document.getElementById('app');
if (!app) throw new Error('#app missing');

const DEFAULT_URL = 'ws://172.30.57.152/live/test.live.flv';
const DEFAULT_ZLM_WEBRTC_URL = 'http://172.168.80.238:80/index/api/webrtc?app=rtp&stream=35020000001320000111_35020000001320000222&type=play&originTypeStr=rtp_push&audioCodec=AAC&videoCodec=H264';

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
    <span class="brand">▶ HQ Monitor Wall</span>
    <span class="subtitle" id="mode-subtitle">32 路 · 共享 Worker</span>
  </header>
  <main class="stress-stage">
    <div class="stress-viewport">
      <div id="video-grid" class="stress-grid"></div>
    </div>
    <aside class="stress-panel">
      <div>
        <div class="panel-title">视频源</div>
        <div class="row">
          <label for="url">WS-FLV URL</label>
          <input id="url" type="text" value="${DEFAULT_URL}" />
        </div>
      </div>

      <div>
        <div class="panel-title">播放协议</div>
        <div class="row">
          <label for="protocol">协议选择</label>
          <select id="protocol">
            <option value="ws-flv" selected>ws-flv</option>
            <option value="http-flv">http-flv</option>
            <option value="webrtc">ZLM WebRTC</option>
          </select>
        </div>
      </div>

      <div id="webrtc-options" hidden>
        <div class="panel-title">WebRTC 配置</div>
        <div class="row">
          <label for="webrtc-url">信令地址</label>
          <input id="webrtc-url" type="text" value="${DEFAULT_ZLM_WEBRTC_URL}" />
        </div>
        <div class="row">
          <label for="webrtc-signaling">信令格式</label>
          <select id="webrtc-signaling">
            <option value="zlm-sdk" selected>ZLM SDK</option>
            <option value="whep">WHEP</option>
          </select>
        </div>
        <div class="row">
          <label for="webrtc-codec">优先编码</label>
          <select id="webrtc-codec">
            <option value="h264" selected>H.264</option>
            <option value="h265">H.265 (回退 MSE)</option>
          </select>
        </div>
      </div>

      <div id="flv-audio-options">
        <div class="panel-title">FLV 音频</div>
        <div class="row">
          <label for="audio-codec">音频编码</label>
          <select id="audio-codec">
            <option value="disabled" selected>关闭音频</option>
            <option value="aac">AAC（MSE 原生）</option>
            <option value="pcma">G.711 A-law（PCMA）</option>
            <option value="pcmu">G.711 μ-law（PCMU）</option>
          </select>
        </div>
        <div class="btn-row" style="margin-top: 8px;">
          <button id="toggle-audio" disabled>🔊 开启第 1 路声音</button>
        </div>
      </div>

      <div>
        <div class="panel-title">布局与控制</div>
        <div class="row">
          <label for="layout">网格规模</label>
          <select id="layout">
            ${LAYOUTS.map((l, i) => `<option value="${i}" ${i === 1 ? 'selected' : ''}>${l.label}</option>`).join('')}
          </select>
        </div>
        <div class="row">
          <label for="stagger">步进启动</label>
          <select id="stagger">
            <option value="0">不步进</option>
            <option value="4" selected>4 路 / 250ms</option>
            <option value="8">8 路 / 250ms</option>
            <option value="16">16 路 / 250ms</option>
          </select>
        </div>
        <div class="row">
          <label for="rotate">视频旋转</label>
          <select id="rotate">
            <option value="0" selected>0°</option>
            <option value="90">90°</option>
            <option value="180">180°</option>
            <option value="270">270°</option>
          </select>
        </div>
        <div class="row">
          <label for="scale">视频缩放</label>
          <select id="scale">
            <option value="1" selected>1.0×</option>
            <option value="1.5">1.5×</option>
            <option value="2">2.0×</option>
          </select>
        </div>
        <div class="btn-row" style="margin-top: 8px;">
          <button id="connect">▶ 连接</button>
          <button id="disconnect">■ 断开</button>
        </div>
      </div>

      <hr class="sep" />

      <div class="stats-section">
        <div class="panel-title">播放状态</div>
        <div class="stats-grid">
          <div class="stat-item">
            <span class="stat-label">总通道</span>
            <span class="stat-value accent" id="m-count">—</span>
          </div>
          <div class="stat-item">
            <span class="stat-label">连接数</span>
            <span class="stat-value" id="m-ws-count">—</span>
          </div>
        </div>
        <div class="kv" style="margin-top: 12px;">
          <span>播放中</span>
          <b class="ok" id="m-playing">0</b>
        </div>
        <div class="kv">
          <span>缓冲中</span>
          <b class="warn" id="m-buffering">0</b>
        </div>
        <div class="kv">
          <span>错误</span>
          <b class="err" id="m-error">0</b>
        </div>
      </div>

      <div class="stats-section">
        <div class="panel-title">性能监控</div>
        <div class="stats-grid">
          <div class="stat-item">
            <span class="stat-label">解码帧</span>
            <span class="stat-value accent" id="m-frames-total">0</span>
          </div>
          <div class="stat-item">
            <span class="stat-label">FPS</span>
            <span class="stat-value" id="m-aggregate-fps">0.0</span>
          </div>
        </div>
        <div class="kv" style="margin-top: 12px;">
          <span>长任务</span>
          <b id="m-longtasks">0</b>
        </div>
        <div class="kv">
          <span>最坏延迟</span>
          <b id="m-longtask-worst">0 ms</b>
        </div>
        <div class="kv">
          <span>Heap</span>
          <b id="m-heap">— MB</b>
        </div>
      </div>

      <div>
        <div class="panel-title">FPS 历史</div>
        <canvas id="chart"></canvas>
      </div>

      <hr class="sep" />

      <div>
        <div class="panel-title">日志</div>
        <div class="log" id="log"></div>
      </div>
    </aside>
  </main>
`;

// 注入演示专用样式 (内联，不打包到 dist)
const style = document.createElement('style');
style.textContent = `
  * { box-sizing: border-box; margin: 0; padding: 0; }

  :root {
    --bg-primary: #0a0e14;
    --bg-secondary: #111820;
    --bg-tertiary: #1a2332;
    --bg-card: #151c28;
    --border-color: #2a3a50;
    --border-glow: rgba(74, 214, 255, 0.3);
    --text-primary: #e8eef5;
    --text-secondary: #8a9bb0;
    --text-muted: #5a6a80;
    --accent-cyan: #4ad6ff;
    --accent-cyan-dim: rgba(74, 214, 255, 0.15);
    --accent-green: #4ade80;
    --accent-yellow: #fbbf24;
    --accent-red: #f87171;
    --accent-purple: #a78bfa;
    --font-mono: 'SF Mono', 'Fira Code', 'Cascadia Code', ui-monospace, monospace;
    --font-sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
    --radius-sm: 4px;
    --radius-md: 8px;
    --radius-lg: 12px;
    --shadow-glow: 0 0 20px rgba(74, 214, 255, 0.1);
    --shadow-card: 0 4px 20px rgba(0, 0, 0, 0.4);
  }

  body {
    font-family: var(--font-sans);
    background: var(--bg-primary);
    color: var(--text-primary);
    min-height: 100vh;
    overflow: hidden;
  }

  /* Topbar */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 24px;
    height: 56px;
    background: linear-gradient(180deg, var(--bg-secondary) 0%, var(--bg-primary) 100%);
    border-bottom: 1px solid var(--border-color);
    box-shadow: 0 2px 12px rgba(0, 0, 0, 0.3);
  }
  .brand {
    font-size: 18px;
    font-weight: 700;
    color: var(--accent-cyan);
    letter-spacing: -0.5px;
    text-shadow: 0 0 20px rgba(74, 214, 255, 0.5);
  }
  .subtitle {
    font-size: 12px;
    color: var(--text-muted);
    font-family: var(--font-mono);
  }

  /* Main Layout */
  .stress-stage {
    display: grid;
    grid-template-columns: 1fr 360px;
    height: calc(100vh - 56px);
  }

  /* Video Grid Container */
  .stress-viewport {
    position: relative;
    background: var(--bg-primary);
    padding: 8px;
  }
  .stress-grid {
    display: grid;
    gap: 6px;
    width: 100%;
    height: 100%;
  }

  /* Video Slot */
  .stress-slot {
    position: relative;
    background: #000;
    border: 1px solid var(--border-color);
    border-radius: var(--radius-md);
    overflow: hidden;
    min-width: 0;
    min-height: 0;
    transition: border-color 0.3s ease, box-shadow 0.3s ease;
  }
  .stress-slot:hover {
    border-color: var(--accent-cyan);
    box-shadow: var(--shadow-glow);
  }
  .stress-slot[data-status="playing"] {
    border-color: var(--accent-green);
    box-shadow: 0 0 15px rgba(74, 222, 128, 0.2);
  }
  .stress-slot[data-status="buffering"],
  .stress-slot[data-status="connecting"] {
    border-color: var(--accent-yellow);
    box-shadow: 0 0 15px rgba(251, 191, 36, 0.2);
  }
  .stress-slot[data-status="reconnecting"] {
    border-color: var(--accent-yellow);
    animation: slot-pulse 1.5s ease-in-out infinite;
  }
  .stress-slot[data-status="error"],
  .stress-slot[data-status="no-signal"] {
    border-color: var(--accent-red);
    box-shadow: 0 0 15px rgba(248, 113, 113, 0.2);
  }
  .stress-slot[data-status="paused"] {
    border-color: var(--text-muted);
  }

  @keyframes slot-pulse {
    0%, 100% { border-color: var(--accent-yellow); box-shadow: 0 0 10px rgba(251, 191, 36, 0.2); }
    50% { border-color: var(--accent-cyan); box-shadow: 0 0 20px rgba(74, 214, 255, 0.4); }
  }

  /* Slot Tag (top-left) */
  .stress-slot__tag {
    position: absolute;
    top: 6px;
    left: 6px;
    font: 10px/1.4 var(--font-mono);
    color: var(--text-primary);
    background: linear-gradient(135deg, rgba(10, 14, 20, 0.9) 0%, rgba(26, 35, 50, 0.85) 100%);
    padding: 3px 8px;
    border-radius: var(--radius-sm);
    pointer-events: none;
    z-index: 10;
    backdrop-filter: blur(8px);
    border: 1px solid rgba(255, 255, 255, 0.1);
  }

  /* Slot Live Info (bottom) */
  .stress-slot__live {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    font: 10px/1.4 var(--font-mono);
    background: linear-gradient(0deg, rgba(10, 14, 20, 0.95) 0%, rgba(10, 14, 20, 0) 100%);
    color: var(--text-secondary);
    padding: 16px 8px 6px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    pointer-events: none;
    z-index: 10;
  }
  .stress-slot__live .status {
    padding: 2px 6px;
    border-radius: var(--radius-sm);
    font-size: 9px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .stress-slot__live .status.ok {
    color: var(--accent-green);
    background: rgba(74, 222, 128, 0.15);
  }
  .stress-slot__live .status.warn {
    color: var(--accent-yellow);
    background: rgba(251, 191, 36, 0.15);
  }
  .stress-slot__live .status.err {
    color: var(--accent-red);
    background: rgba(248, 113, 113, 0.15);
  }
  .stress-slot__live .fps {
    color: var(--accent-cyan);
    font-size: 10px;
  }

  /* Player Container */
  .stress-slot .hq-player {
    width: 100% !important;
    height: 100% !important;
    position: absolute;
    inset: 0;
  }
  .stress-slot .hq-player__stage {
    position: absolute;
    inset: 0;
    background: #000;
  }
  .stress-slot .hq-player__stage video,
  .stress-slot .hq-player__stage canvas {
    width: 100% !important;
    height: 100% !important;
    object-fit: contain;
  }

  /* Error Code Badge */
  .stress-slot__tag::after {
    content: attr(data-code);
    display: none;
    margin-left: 6px;
    padding: 1px 4px;
    background: rgba(248, 113, 113, 0.25);
    color: var(--accent-red);
    border-radius: 3px;
    font-size: 9px;
  }
  .stress-slot[data-code] .stress-slot__tag::after {
    display: inline-block;
  }

  /* Control Panel */
  .stress-panel {
    background: var(--bg-secondary);
    border-left: 1px solid var(--border-color);
    padding: 20px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .stress-panel::-webkit-scrollbar {
    width: 6px;
  }
  .stress-panel::-webkit-scrollbar-track {
    background: var(--bg-secondary);
  }
  .stress-panel::-webkit-scrollbar-thumb {
    background: var(--border-color);
    border-radius: 3px;
  }

  .panel-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
    margin-bottom: 4px;
  }
  .panel-subtitle {
    font-size: 11px;
    color: var(--text-muted);
  }

  /* Form Controls */
  .row {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .row label {
    font-size: 11px;
    font-weight: 500;
    color: var(--text-secondary);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .row input[type="text"],
  .row select {
    padding: 10px 12px;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-color);
    border-radius: var(--radius-md);
    color: var(--text-primary);
    font-size: 13px;
    font-family: var(--font-mono);
    transition: border-color 0.2s, box-shadow 0.2s;
    outline: none;
  }
  .row input[type="text"]:focus,
  .row select:focus {
    border-color: var(--accent-cyan);
    box-shadow: 0 0 0 3px var(--accent-cyan-dim);
  }
  .row input[type="text"]::placeholder {
    color: var(--text-muted);
  }
  .row select option {
    background: var(--bg-tertiary);
    color: var(--text-primary);
  }

  /* Buttons */
  .btn-row {
    display: flex;
    gap: 10px;
    flex-direction: row;
  }
  .btn-row button {
    flex: 1;
    padding: 12px 16px;
    border: none;
    border-radius: var(--radius-md);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  #connect {
    background: linear-gradient(135deg, var(--accent-cyan) 0%, #38bdf8 100%);
    color: var(--bg-primary);
    box-shadow: 0 4px 15px rgba(74, 214, 255, 0.3);
  }
  #connect:hover {
    transform: translateY(-1px);
    box-shadow: 0 6px 20px rgba(74, 214, 255, 0.4);
  }
  #connect:active {
    transform: translateY(0);
  }
  #disconnect {
    background: var(--bg-tertiary);
    color: var(--text-secondary);
    border: 1px solid var(--border-color);
  }
  #disconnect:hover {
    background: rgba(248, 113, 113, 0.15);
    border-color: var(--accent-red);
    color: var(--accent-red);
  }
  #toggle-audio {
    background: var(--bg-tertiary);
    color: var(--text-secondary);
    border: 1px solid var(--border-color);
  }
  #toggle-audio:hover:not(:disabled) {
    border-color: var(--accent-cyan);
    color: var(--accent-cyan);
  }
  #toggle-audio:disabled {
    cursor: not-allowed;
    opacity: 0.45;
  }

  /* Stats Section */
  .stats-section {
    background: var(--bg-card);
    border-radius: var(--radius-lg);
    padding: 16px;
    border: 1px solid var(--border-color);
  }
  .stats-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  .stat-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .stat-label {
    font-size: 10px;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .stat-value {
    font-size: 20px;
    font-weight: 700;
    font-family: var(--font-mono);
    color: var(--text-primary);
  }
  .stat-value.ok { color: var(--accent-green); }
  .stat-value.warn { color: var(--accent-yellow); }
  .stat-value.err { color: var(--accent-red); }
  .stat-value.accent { color: var(--accent-cyan); }

  /* Detailed Stats */
  .kv {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 0;
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
  }
  .kv:last-child { border-bottom: none; }
  .kv span {
    font-size: 12px;
    color: var(--text-secondary);
  }
  .kv b {
    font-size: 12px;
    font-family: var(--font-mono);
    color: var(--text-primary);
    font-weight: 500;
  }
  .kv b.ok { color: var(--accent-green); }
  .kv b.warn { color: var(--accent-yellow); }
  .kv b.err { color: var(--accent-red); }
  .kv b.accent { color: var(--accent-cyan); }

  /* Separator */
  hr.sep {
    border: none;
    height: 1px;
    background: linear-gradient(90deg, transparent, var(--border-color), transparent);
    margin: 8px 0;
  }

  /* Chart */
  #chart {
    width: 100%;
    height: 80px;
    background: var(--bg-primary);
    border: 1px solid var(--border-color);
    border-radius: var(--radius-md);
    margin-top: 8px;
  }

  /* Log */
  .log {
    background: var(--bg-primary);
    border: 1px solid var(--border-color);
    border-radius: var(--radius-md);
    padding: 12px;
    max-height: 160px;
    overflow-y: auto;
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.6;
  }
  .log::-webkit-scrollbar {
    width: 4px;
  }
  .log::-webkit-scrollbar-thumb {
    background: var(--border-color);
    border-radius: 2px;
  }
  .log div {
    padding: 2px 0;
    color: var(--text-secondary);
  }
  .log div.error {
    color: var(--accent-red);
  }
  .log div.info {
    color: var(--accent-cyan);
  }

  /* Responsive */
  @media (max-width: 1200px) {
    .stress-stage {
      grid-template-columns: 1fr 300px;
    }
  }
  @media (max-width: 900px) {
    .stress-stage {
      grid-template-columns: 1fr;
      grid-template-rows: 1fr auto;
    }
    .stress-panel {
      border-left: none;
      border-top: 1px solid var(--border-color);
      max-height: 50vh;
    }
  }
`;
document.head.appendChild(style);

// ---------- DOM 引用 ----------

const urlInput = document.getElementById('url') as HTMLInputElement;
const protocolSelect = document.getElementById('protocol') as HTMLSelectElement;
const webRtcOptions = document.getElementById('webrtc-options') as HTMLDivElement;
const webRtcUrlInput = document.getElementById('webrtc-url') as HTMLInputElement;
const webRtcSignalingSelect = document.getElementById('webrtc-signaling') as HTMLSelectElement;
const webRtcCodecSelect = document.getElementById('webrtc-codec') as HTMLSelectElement;
const flvAudioOptions = document.getElementById('flv-audio-options') as HTMLDivElement;
const audioCodecSelect = document.getElementById('audio-codec') as HTMLSelectElement;
const toggleAudioBtn = document.getElementById('toggle-audio') as HTMLButtonElement;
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
  /** requestVideoFrameCallback 句柄。 */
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

type DemoAudioCodec = 'disabled' | 'aac' | 'pcma' | 'pcmu';

function isWebRtcMode(): boolean {
  return protocolSelect.value === 'webrtc';
}

function updateProtocolUi(): void {
  const webRtc = isWebRtcMode();
  webRtcOptions.hidden = !webRtc;
  flvAudioOptions.hidden = webRtc;
  mConnectionLabel.textContent = webRtc ? 'PeerConnection 数 (估计)' : '连接数 (估计)';
  modeSubtitle.textContent = webRtc
    ? '多 Player 实例 · ZLM WebRTC + 共享 worker'
    : '多 Player 实例 · MSE 后端 + 共享 worker';
  updateAudioButton();
}

function updateAudioButton(muted = meters[0]?.player?.isMuted() ?? true): void {
  const audioDisabled = audioCodecSelect.value === 'disabled';
  toggleAudioBtn.disabled = isWebRtcMode() || audioDisabled;
  toggleAudioBtn.textContent = muted ? '🔊 开启第 1 路声音' : '🔇 静音第 1 路';
}

// ---------- grid 构建 ----------

function destroyAllMeters(): void {
  for (const m of meters) {
    m.cancelRvfc = true;
    if (m.player) try { m.player.destroy(); } catch { /* 忽略 */ }
  }
  meters = [];
  grid.innerHTML = '';
  updateAudioButton();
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

// ---------- requestVideoFrameCallback 统计每路 fps ----------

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
      fallback: { protocol: 'ws-flv', url: urlInput.value.trim() || DEFAULT_URL }
    };
  }
  const audioCodec = audioCodecSelect.value as DemoAudioCodec;
  const receiveAudio = audioCodec !== 'disabled';
  return {
    protocol: protocolSelect.value as SourceProtocol,
    url: urlInput.value.trim() || DEFAULT_URL,
    receiveAudio,
    // PCMA/PCMU 提示会启用“mpegts.js 仅处理视频 + JS 解码 G.711”的混合播放路径。
    ...(receiveAudio ? { audioCodecHint: audioCodec } : {}),
    autoReconnect: true,
    maxReconnectAttempts: 5,
    reconnectDelayMs: 2000,
  };
}

function connectOne(meter: SlotMeter, source: SourceOptions): void {
  meter.cancelRvfc = false;
  const protocol = source.protocol;
  // 压测页可能同时创建 64 个实例。示例只让第 1 路解码音频，避免多路同源声音叠加，
  // 其余通道仍通过 hasAudio=false 让 mpegts.js 只处理视频。
  const playerSource = protocol !== 'webrtc' && meter.index > 0
    ? { ...source, receiveAudio: false }
    : source;
  const player = new Player({
    container: meter.container,
    source: playerSource,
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
    timeout: 20 * 1000,
  });
  meter.player = player;
  meter.video = player.container.getVideoElement();
  meter.lastSnapshotAt = performance.now();
  meter.lastSnapshotFrames = 0;
  attachRvfc(meter);
  if (meter.index === 0) updateAudioButton(player.isMuted());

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
  if (meter.index === 0) {
    player.on('volume', ({ muted }) => updateAudioButton(muted));
  }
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

// ---------- longtask 观察器 ----------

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

// ---------- 1 Hz 聚合刷新 + 图表 ----------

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

toggleAudioBtn.addEventListener('click', () => {
  const firstPlayer = meters[0]?.player;
  if (!firstPlayer) {
    log('error', '请先连接通道，再开启第 1 路声音');
    return;
  }

  // 必须从用户点击事件中解除静音，以满足浏览器 AudioContext/自动播放策略。
  if (firstPlayer.isMuted()) {
    firstPlayer.unmute();
    log('info', `第 1 路声音已开启（${audioCodecSelect.value.toUpperCase()}）`);
  } else {
    firstPlayer.mute();
    log('info', '第 1 路已静音');
  }
});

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

audioCodecSelect.addEventListener('change', () => {
  updateAudioButton();
  const label = audioCodecSelect.selectedOptions[0]?.textContent ?? audioCodecSelect.value;
  rebuildPlayersForUiChange(`FLV 音频切换为 ${label}`);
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
