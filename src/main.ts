/**
 * hq-video-player demo:多 Player 实例 N 路监控墙压力测试。
 *
 * 主题:用 0.3.0 的实例化 Player API 同时跑 32 路。
 * - 每个 grid cell 持有独立的 Player 实例(Player.playerId = s-<index>);
 * - 每个 Player 内部创建一个 <video> 或 <canvas> 渲染目标;
 * - Player → PlaybackEngine → RenderPipeline 的链路不变,但 host 现在由 Player 管理 DOM 而非 <video> 节点;
 * - 共享 TransportWorkerHub / DecoderWorkerHub 实例保持不变(N 个 Player 共享 1 个 transport.worker
 *   + 1 个 decoder.worker,资源开销不会爆炸)。
 *
 * 控制:
 *   - 网格规模:1×1 (1) / 6×6 (36) / 8×8 (64) / 5×5 (25)
 *   - 单路演示:先播放 MSE，再通过本地对端或管理端信令准备、提交和取消 WebRTC 候选。
 *   - 协议:ws-flv / http-flv / webrtc
 *   - URL:同一来源默认给所有通道复用
 *   - 启动:步进模式(每 250 ms 启动 step 路)
 *   - 暂停/恢复:遍历 players map 调 pause/resume
 */

import type { SourceOptions, SourceProtocol } from './shared/protocol';
import { Player } from './core/Player';
import { getResourceGovernor } from './resource/ResourceGovernor';
import type { StreamVariant } from './resource/resource-types';
import { candidateDemoMarkup, wireCandidateDemo } from './demo/CandidateDemo';

const app = document.getElementById('app');
if (!app) throw new Error('#app missing');

const DEFAULT_URL = 'ws://172.30.57.152/live/test.live.flv';
const DEFAULT_ZLM_WEBRTC_URL = 'http://172.168.80.238:80/index/api/webrtc?app=rtp&stream=35020000001320000111_35020000001320000222&type=play&originTypeStr=rtp_push&audioCodec=AAC&videoCodec=H264';

// 网格规格
type LayoutSpec = { cols: number; rows: number; count: number; label: string };
const LAYOUTS: LayoutSpec[] = [
  { cols: 1, rows: 1, count: 1, label: '1×1 = 1' },
  { cols: 6, rows: 6, count: 36, label: '6×6 = 36' },
  { cols: 8, rows: 8, count: 64, label: '8×8 = 64' },
  { cols: 5, rows: 5, count: 25, label: '5×5 = 25' },
];
let currentLayout: LayoutSpec = LAYOUTS[1]!;

// ---------- HTML 骨架 ----------

const packetModes = `
  <option value="">跳过固定字节</option>
  <option value="media-frame">MEDIA_FRAME_S · 自动识别</option>
  <option value="pcma">MEDIA_FRAME_S · G.711A</option>
  <option value="pcmu">MEDIA_FRAME_S · G.711U</option>
  <option value="aac">MEDIA_FRAME_S · AAC</option>
`;

app.innerHTML = `
  <header class="topbar">
    <span class="brand">▶ HQ Monitor Wall</span>
    <span class="subtitle" id="mode-subtitle">32 路 · 共享 Worker</span>
    <div class="mode-tabs" style="display:flex;gap:8px;margin-left:auto">
      <button class="mode-tab active" id="tab-wall" data-mode="wall">📺 监控墙</button>
      <button class="mode-tab" id="tab-single" data-mode="single">🎮 单路演示</button>
    </div>
  </header>

  <!-- ── Single-player view ─────────────────────────── -->
  <div id="single-view" class="single-view" style="display:none;height:calc(100vh - 56px);overflow:hidden;">
    <div class="single-video-area">
      <div class="single-wrap">
        <div id="single-host"></div>
        <div class="single-placeholder" id="single-placeholder">▶ 点击「连接」启动播放</div>
      </div>
    </div>
    <div class="single-panel" id="single-panel">
      <!-- filled by inline script below -->
    </div>
  </div>

  <!-- ── Wall view (existing) ─────────────────────── -->
  <main class="stress-stage" id="wall-view">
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
        <div class="row">
          <label for="sub-url">子码流 URL</label>
          <input id="sub-url" type="text" placeholder="资源紧张时使用；留空复用主码流 URL" />
        </div>
      </div>

      <div>
        <div class="panel-title">播放协议</div>
        <div class="row">
          <label for="protocol">协议选择</label>
          <select id="protocol">
            <option value="ws-flv" selected>ws-flv</option>
            <option value="ws-h264">ws-h264（裸 Annex-B）</option>
            <option value="ws-h265">ws-h265（裸 Annex-B）</option>
            <option value="http-flv">http-flv</option>
            <option value="webrtc">ZLM WebRTC</option>
          </select>
        </div>
        <div class="row" id="raw-header-options">
          <label for="raw-mode">私有头</label>
          <select id="raw-mode">${packetModes}</select>
          <input aria-label="跳过字节数" id="raw-header-bytes" type="number" min="0" step="1" value="28" />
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
        <div class="panel-title">音频</div>
        <div class="row">
          <label for="audio-mode">音频模式</label>
          <select id="audio-mode">
            <option value="disabled" selected>关闭音频</option>
            <option value="auto">启用音频（AAC / PCMA / PCMU）</option>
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
            <span class="stat-label" id="m-connection-label">连接数</span>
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
        <div class="kv">
          <span>资源状态</span>
          <b id="m-resource-level">normal</b>
        </div>
        <div class="kv">
          <span>主 / 子码流</span>
          <b id="m-resource-variants">0 / 0</b>
        </div>
        <div class="kv">
          <span>准入建议</span>
          <b id="m-resource-admission">主码流</b>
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

  /* Video Cell */
  .stress-cell {
    position: relative;
    background: #000;
    border: 1px solid var(--border-color);
    border-radius: var(--radius-md);
    overflow: hidden;
    min-width: 0;
    min-height: 0;
    transition: border-color 0.3s ease, box-shadow 0.3s ease;
  }
  .stress-cell:hover {
    border-color: var(--accent-cyan);
    box-shadow: var(--shadow-glow);
  }
  .stress-cell[data-status="playing"] {
    border-color: var(--accent-green);
    box-shadow: 0 0 15px rgba(74, 222, 128, 0.2);
  }
  .stress-cell[data-status="buffering"],
  .stress-cell[data-status="connecting"] {
    border-color: var(--accent-yellow);
    box-shadow: 0 0 15px rgba(251, 191, 36, 0.2);
  }
  .stress-cell[data-status="reconnecting"] {
    border-color: var(--accent-yellow);
    animation: cell-pulse 1.5s ease-in-out infinite;
  }
  .stress-cell[data-status="error"],
  .stress-cell[data-status="no-signal"] {
    border-color: var(--accent-red);
    box-shadow: 0 0 15px rgba(248, 113, 113, 0.2);
  }
  .stress-cell[data-status="paused"] {
    border-color: var(--text-muted);
  }

  @keyframes cell-pulse {
    0%, 100% { border-color: var(--accent-yellow); box-shadow: 0 0 10px rgba(251, 191, 36, 0.2); }
    50% { border-color: var(--accent-cyan); box-shadow: 0 0 20px rgba(74, 214, 255, 0.4); }
  }

  /* Cell Tag (top-left) */
  .stress-cell__tag {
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

  /* Cell Live Info (bottom) */
  .stress-cell__live {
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
  .stress-cell__live .status {
    padding: 2px 6px;
    border-radius: var(--radius-sm);
    font-size: 9px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .stress-cell__live .status.ok {
    color: var(--accent-green);
    background: rgba(74, 222, 128, 0.15);
  }
  .stress-cell__live .status.warn {
    color: var(--accent-yellow);
    background: rgba(251, 191, 36, 0.15);
  }
  .stress-cell__live .status.err {
    color: var(--accent-red);
    background: rgba(248, 113, 113, 0.15);
  }
  .stress-cell__live .fps {
    color: var(--accent-cyan);
    font-size: 10px;
  }

  /* Player Container */
  .stress-cell .hq-player {
    width: 100% !important;
    height: 100% !important;
    position: absolute;
    inset: 0;
  }
  .stress-cell .hq-player__stage {
    position: absolute;
    inset: 0;
    background: #000;
  }
  .stress-cell .hq-player__stage video,
  .stress-cell .hq-player__stage canvas {
    width: 100% !important;
    height: 100% !important;
    object-fit: contain;
  }

  /* Error Code Badge */
  .stress-cell__tag::after {
    content: attr(data-code);
    display: none;
    margin-left: 6px;
    padding: 1px 4px;
    background: rgba(248, 113, 113, 0.25);
    color: var(--accent-red);
    border-radius: 3px;
    font-size: 9px;
  }
  .stress-cell[data-code] .stress-cell__tag::after {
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
  #raw-header-options[hidden] { display: none; }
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
  .row input[type="number"],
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

  /* ── Mode Tabs ───────────────────────────────────────── */
  .mode-tab {
    padding: 5px 14px;
    border: 1px solid var(--border-color);
    border-radius: 20px;
    background: transparent;
    color: var(--text-muted);
    font-size: 12px;
    font-family: var(--font-sans);
    cursor: pointer;
    transition: all 0.18s;
  }
  .mode-tab:hover {
    border-color: var(--accent-cyan);
    color: var(--accent-cyan);
  }
  .mode-tab.active {
    background: var(--accent-cyan-dim);
    border-color: var(--accent-cyan);
    color: var(--accent-cyan);
  }

  /* ── Single View ──────────────────────────────────────── */
  .single-view {
    display: flex;
    flex-direction: row;
    height: calc(100vh - 56px);
    overflow: hidden;
    min-height: 0;
  }
  .single-video-area {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    display: grid;
    place-items: center;
    background: #000;
    padding: 12px;
    overflow: hidden;
  }
  /* wrap 用 JS 计算保持 16:9 并填满可用空间,避免纯 CSS 的 width/height/aspect-ratio 互相干扰 */
  .single-wrap {
    position: relative;
    border: 1px solid var(--border-color);
    border-radius: 10px;
    overflow: hidden;
    background: #000;
    box-shadow: 0 8px 40px rgba(0,0,0,0.5);
    /* width / height 由 fitSingleWrap() 在每次布局变化时设置 */
  }
  #single-host {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .single-placeholder {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #1a2332;
    color: var(--text-muted);
    font-size: 14px;
    font-family: var(--font-mono);
    pointer-events: none;
    z-index: 1;
  }
  .single-placeholder.hidden { display: none; }
  .single-panel {
    width: 340px;
    flex-shrink: 0;
    background: var(--bg-secondary);
    border-left: 1px solid var(--border-color);
    padding: 16px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .single-panel::-webkit-scrollbar { width: 5px; }
  .single-panel::-webkit-scrollbar-track { background: var(--bg-secondary); }
  .single-panel::-webkit-scrollbar-thumb { background: var(--border-color); border-radius: 3px; }
  .single-card {
    background: var(--bg-card);
    border: 1px solid var(--border-color);
    border-radius: var(--radius-lg);
    padding: 12px;
  }
  .single-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--accent-cyan);
    margin-bottom: 8px;
  }
  .single-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin-bottom: 8px;
  }
  .single-row:last-child { margin-bottom: 0; }
  .single-row label {
    font-size: 9px;
    font-weight: 500;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .single-row input,
  .single-row select {
    padding: 7px 9px;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-color);
    border-radius: var(--radius-md);
    color: var(--text-primary);
    font-size: 11px;
    font-family: var(--font-mono);
    outline: none;
    width: 100%;
  }
  .single-row input:focus,
  .single-row select:focus { border-color: var(--accent-cyan); }
  .single-row select option { background: var(--bg-tertiary); }
  .single-btns {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 8px;
  }
  .single-btn {
    flex: 1;
    min-width: 60px;
    padding: 7px 10px;
    border: 1px solid var(--border-color);
    border-radius: var(--radius-md);
    background: var(--bg-tertiary);
    color: var(--text-primary);
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.18s;
    text-align: center;
  }
  .single-btn:hover:not(:disabled) {
    border-color: var(--accent-cyan);
    color: var(--accent-cyan);
  }
  .single-btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .single-btn.primary {
    background: linear-gradient(135deg, var(--accent-cyan) 0%, #38bdf8 100%);
    color: var(--bg-primary);
    border-color: transparent;
  }
  .single-btn.danger { border-color: rgba(248,113,113,0.4); color: var(--accent-red); }
  .single-btn.danger:hover:not(:disabled) { background: rgba(248,113,113,0.1); }
  .single-btn.active { border-color: var(--accent-green); color: var(--accent-green); background: rgba(74,222,128,0.08); }
  .single-btn.recording { animation: rec-blink 1s step-end infinite; border-color: var(--accent-red); color: var(--accent-red); }
  @keyframes rec-blink { 50% { opacity: 0.4; } }
  .single-vol {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }
  .single-vol-icon { font-size: 14px; cursor: pointer; flex-shrink: 0; }
  .single-vol-slider {
    flex: 1;
    -webkit-appearance: none;
    height: 3px;
    background: var(--bg-tertiary);
    border-radius: 2px;
    outline: none;
    cursor: pointer;
  }
  .single-vol-slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--accent-cyan);
    cursor: pointer;
  }
  .single-vol-val { font-size: 10px; font-family: var(--font-mono); color: var(--text-muted); min-width: 28px; text-align: right; }
  .single-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .single-stat { background: var(--bg-tertiary); border-radius: var(--radius-md); padding: 6px 8px; }
  .single-stat-lbl { font-size: 8px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.4px; }
  .single-stat-val { font-size: 14px; font-weight: 700; font-family: var(--font-mono); color: var(--text-primary); margin-top: 1px; }
  .single-stat-val.accent { color: var(--accent-cyan); }
  .single-stat-val.green { color: var(--accent-green); }
  .single-stat-val.red { color: var(--accent-red); }
  .single-kv { display: flex; justify-content: space-between; align-items: center; padding: 4px 0; border-bottom: 1px solid rgba(255,255,255,0.04); font-size: 10px; }
  .single-kv:last-child { border-bottom: none; }
  .single-kv span { color: var(--text-secondary); }
  .single-kv b { font-family: var(--font-mono); color: var(--text-primary); font-weight: 500; }
  .single-kv b.ok { color: var(--accent-green); }
  .single-kv b.err { color: var(--accent-red); }
  .single-kv b.accent { color: var(--accent-cyan); }
  .single-time { font-size: 18px; font-weight: 700; font-family: var(--font-mono); color: var(--accent-cyan); margin-bottom: 6px; }
  .single-time-lbl { font-size: 8px; color: var(--text-muted); text-transform: uppercase; margin-bottom: 1px; }
  #single-error-banner {
    position: fixed;
    top: 62px;
    left: 50%;
    transform: translateX(-50%);
    background: rgba(248,113,113,0.15);
    border: 1px solid var(--accent-red);
    border-radius: var(--radius-md);
    padding: 8px 16px;
    font-size: 11px;
    font-family: var(--font-mono);
    color: var(--accent-red);
    z-index: 9999;
    display: none;
    max-width: 480px;
    text-align: center;
  }
  #single-error-banner.show { display: block; }

`;
document.head.appendChild(style);

// ---------- DOM 引用 ----------

const urlInput = document.getElementById('url') as HTMLInputElement;
const subUrlInput = document.getElementById('sub-url') as HTMLInputElement;
const protocolSelect = document.getElementById('protocol') as HTMLSelectElement;
const rawHeaderBytesInput = document.getElementById('raw-header-bytes') as HTMLInputElement;
const rawMode = document.getElementById('raw-mode') as HTMLSelectElement;
rawMode.addEventListener('change', () => {
  rawHeaderBytesInput.hidden = !!rawMode.value;
  rebuildPlayersForUiChange('私有头解析方式已切换');
});
const rawHeaderOptions = document.getElementById('raw-header-options') as HTMLDivElement;
const webRtcOptions = document.getElementById('webrtc-options') as HTMLDivElement;
const webRtcUrlInput = document.getElementById('webrtc-url') as HTMLInputElement;
const webRtcSignalingSelect = document.getElementById('webrtc-signaling') as HTMLSelectElement;
const webRtcCodecSelect = document.getElementById('webrtc-codec') as HTMLSelectElement;
const flvAudioOptions = document.getElementById('flv-audio-options') as HTMLDivElement;
const audioModeSelect = document.getElementById('audio-mode') as HTMLSelectElement;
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
const mResourceLevel = document.getElementById('m-resource-level') as HTMLElement;
const mResourceVariants = document.getElementById('m-resource-variants') as HTMLElement;
const mResourceAdmission = document.getElementById('m-resource-admission') as HTMLElement;
const mWsCount = document.getElementById('m-ws-count') as HTMLElement;
const mConnectionLabel = document.getElementById('m-connection-label') as HTMLElement;
const modeSubtitle = document.getElementById('mode-subtitle') as HTMLElement;

// ---------- 全局状态 ----------

interface PlayerMeter {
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
  variant: StreamVariant;
  pendingVariant: StreamVariant | null;
}

let meters: PlayerMeter[] = [];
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
const resourceGovernor = getResourceGovernor({
  // 示例每秒检查一次全局压力；掉帧等级需连续三个完整窗口超标才会提升。
  sampleIntervalMs: 1_000,
  warningHeapRatio: 0.75,
  constrainedHeapRatio: 0.85,
  criticalHeapRatio: 0.9,
});

resourceGovernor.on('stateChanged', (state) => {
  const variant = state.recommendedVariant === 'main' ? '主码流'
    : state.recommendedVariant === 'sub' ? '子码流' : '拒绝新播放';
  mResourceLevel.textContent = state.level;
  mResourceVariants.textContent = `${state.mainPlayers} / ${state.subPlayers}`;
  mResourceAdmission.textContent = variant;
  mResourceLevel.dataset['level'] = state.level;
  log(state.level === 'critical' ? 'error' : 'info',
    `资源状态 ${state.level}；${variant}${state.reason ? `：${state.reason}` : ''}`);
});
resourceGovernor.on('snapshot', (state) => {
  mResourceVariants.textContent = `${state.mainPlayers} / ${state.subPlayers}`;
  mResourceLevel.textContent = state.level;
  mResourceLevel.dataset['level'] = state.level;
  mResourceAdmission.textContent = state.recommendedVariant === 'main' ? '主码流'
    : state.recommendedVariant === 'sub' ? '子码流' : '拒绝新播放';
});
resourceGovernor.on('qualityRecommended', ({ playerId, reason }) => {
  const meter = meters.find((candidate) => candidate.player?.playerId === playerId);
  const subUrl = subUrlInput.value.trim();
  if (!meter?.player || !subUrl) {
    log('info', `建议通道 ${playerId} 切换子码流：${reason}；请由业务请求子码流地址后切换`);
    return;
  }
  const source = buildSource();
  // 调度器只发出切换建议；子码流地址由业务侧提供。
  source.url = subUrl;
  if (source.protocol === 'webrtc' && source.fallback) {
    source.fallback = { ...source.fallback, url: subUrl };
  }
  meter.pendingVariant = 'sub';
  meter.player.play(source);
  log('info', `通道 ${playerId} 正在切换子码流：${reason}`);
});
resourceGovernor.on('admissionDenied', ({ request, reason }) => {
  log('error', `拒绝新增通道 ${request.cameraId ?? ''}：${reason}`);
});

function isWebRtcMode(): boolean {
  return protocolSelect.value === 'webrtc';
}

function updateProtocolUi(): void {
  const webRtc = isWebRtcMode();
  const rawAnnexB = protocolSelect.value === 'ws-h264' || protocolSelect.value === 'ws-h265';
  webRtcOptions.hidden = !webRtc;
  flvAudioOptions.hidden = webRtc;
  rawHeaderOptions.hidden = !rawAnnexB;
  mConnectionLabel.textContent = webRtc ? 'PeerConnection 数 (估计)' : '连接数 (估计)';
  modeSubtitle.textContent = webRtc
    ? '多 Player 实例 · ZLM WebRTC + 共享 worker'
    : '多 Player 实例 · MSE 后端 + 共享 worker';
  updateAudioButton();
}

function updateAudioButton(muted = meters[0]?.player?.isMuted() ?? true): void {
  const audioDisabled = audioModeSelect.value === 'disabled';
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
    const cell = document.createElement('div');
    cell.className = 'stress-cell';
    cell.dataset.status = 'idle';
    cell.dataset.index = String(i);
    const tag = document.createElement('div');
    tag.className = 'stress-cell__tag';
    tag.textContent = `#${i.toString().padStart(2, '0')} ${isWebRtcMode() ? 'webrtc' : 'mse'}`;
    cell.appendChild(tag);

    const host = document.createElement('div');
    host.style.position = 'absolute';
    host.style.inset = '0';
    cell.appendChild(host);

    const live = document.createElement('div');
    live.className = 'stress-cell__live';
    live.innerHTML = `<span class="status" data-status="">idle</span><span class="fps">0.0 fps</span>`;
    cell.appendChild(live);

    grid.appendChild(cell);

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
      variant: 'main',
      pendingVariant: null,
    });
  }
  mCount.textContent = String(currentLayout.count);
}

// ---------- requestVideoFrameCallback 统计每路 fps ----------

function attachRvfc(meter: PlayerMeter): void {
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
  const receiveAudio = audioModeSelect.value === 'auto';
  return {
    protocol: protocolSelect.value as SourceProtocol,
    url: urlInput.value.trim() || DEFAULT_URL,
    ...rawPacketOptions(protocolSelect.value, rawMode.value, rawHeaderBytesInput.value),
    receiveAudio,
    autoReconnect: true,
    maxReconnectAttempts: 5,
    reconnectDelayMs: 2000,
  };
}

function connectOne(meter: PlayerMeter, source: SourceOptions, token: string, variant: StreamVariant): void {
  meter.cancelRvfc = false;
  const protocol = source.protocol;
  // 压测页可能同时创建 64 个实例。示例只让第 1 路解码音频，避免多路同源声音叠加，
  // 其余通道仍通过 hasAudio=false 让 MSE Player 只处理视频。
  const playerSource = protocol !== 'webrtc' && meter.index > 0
    ? { ...source, receiveAudio: false }
    : source;
  meter.variant = variant;
  if (variant === 'sub' && subUrlInput.value.trim()) {
    playerSource.url = subUrlInput.value.trim();
    if (protocol === 'webrtc' && 'fallback' in playerSource && playerSource.fallback) {
      playerSource.fallback = { ...playerSource.fallback, url: subUrlInput.value.trim() };
    }
  }
  const player = new Player({
    container: meter.container,
    decoderBackend: protocol === 'webrtc' ? 'webrtc' : 'mse',
    decoderMode: 'auto',
    fitMode: 'contain',
    isLive: true,
    autoplay: false,
    muted: true,
    rotate: Number(rotateSelect.value) as 0 | 90 | 180 | 270,
    scale: Number(scaleSelect.value),
    heartbeat: 2000,
    timeout: 20 * 1000,
  });
  meter.player = player;
  // 播放器创建后再提交登记，然后按准入结果对应的码流档位启动播放。
  resourceGovernor.commit(token, {
    player,
    variant,
    priority: meter.index === 0 ? 100 : 50,
    visible: true,
    cameraId: `demo-camera-${meter.index + 1}`,
  });
  player.play(playerSource);
  meter.video = player.container.getVideoElement();
  meter.lastSnapshotAt = performance.now();
  meter.lastSnapshotFrames = 0;
  attachRvfc(meter);
  if (meter.index === 0) updateAudioButton(player.isMuted());

  // 外层 .stress-cell 节点;Player 内部 host 是 meter.container
  const cellEl = meter.container.parentElement as HTMLElement | null;

  player.on('state', (status) => {
    if (cellEl) {
      cellEl.dataset.status = String(status);
    }
    meter.statusLabel.textContent = String(status);
    meter.statusLabel.className = `status ${statusColorClass(status)}`;
    if (status === 'playing' && meter.pendingVariant) {
      meter.variant = meter.pendingVariant;
      meter.pendingVariant = null;
      resourceGovernor.updateVariant(player.playerId, meter.variant);
      log('info', `通道 ${player.playerId} 已切换子码流`);
    }
    if (status === 'playing' && cellEl) cellEl.removeAttribute('data-code');
  });
  player.on('stats', (stats) => {
    if (stats.lastError && stats.lastError.code && stats.status !== 'playing') {
      if (cellEl) cellEl.dataset.code = stats.lastError.code;
    } else if (stats.status === 'playing' && cellEl) {
      cellEl.removeAttribute('data-code');
    }
    if (stats.decoder) {
      const variantLabel = meter.variant === 'sub' ? ' sub' : '';
      meter.tag.textContent = `#${meter.index.toString().padStart(2, '0')} ${stats.decoder.backend}${variantLabel}`;
    }
  });
  player.on('error', (err) => {
    if (err.code && cellEl) cellEl.dataset.code = err.code;
    if (meter.index === 0) log('error', `[s-${meter.index}] ${err.code}: ${err.message}`);
  });
  // player.on('timeUpdate', (err) => {
  //   // console.log('timeUpdate', err)
  // });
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
    const meter = meters[i] as PlayerMeter;
    const cameraId = `demo-camera-${meter.index + 1}`;
    const admission = resourceGovernor.reserve({
      cameraId,
      priority: meter.index === 0 ? 100 : 50,
    });
    if (!admission.allowed || !admission.token || !admission.recommendedVariant) {
      meter.statusLabel.textContent = 'resource limit';
      meter.statusLabel.className = 'status err';
      i += 1;
      requestAnimationFrame(next);
      return;
    }
    if (admission.recommendedVariant === 'sub' && !subUrlInput.value.trim()) {
      resourceGovernor.release(admission.token);
      meter.statusLabel.textContent = 'sub-stream URL required';
      meter.statusLabel.className = 'status warn';
      log('info', `通道 ${cameraId} 需要子码流地址；本次未启动`);
      i += 1;
      requestAnimationFrame(next);
      return;
    }
    connectOne(meter, source, admission.token, admission.recommendedVariant);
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
    const cell = meter.container.parentElement as HTMLElement | null;
    const status = cell?.dataset.status ?? 'idle';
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

  const mem = (performance as Performance & {
    memory?: { usedJSHeapSize: number };
  }).memory;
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
    log('info', '第 1 路声音已开启（自动识别 AAC / PCMA / PCMU）');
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

audioModeSelect.addEventListener('change', () => {
  updateAudioButton();
  const label = audioModeSelect.selectedOptions[0]?.textContent ?? audioModeSelect.value;
  rebuildPlayersForUiChange(`音频切换为 ${label}`);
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

// ═══════════════════════════════════════════════════════════════
// 单路完整功能演示
// ═══════════════════════════════════════════════════════════════

const DEFAULT_SINGLE_WS = 'ws://172.30.57.152/live/test.live.flv';
const DEFAULT_SINGLE_WEBRTC = 'http://172.168.80.238:80/index/api/webrtc?app=rtp&stream=35020000001320000111_35020000001320000222&type=play&originTypeStr=rtp_push&audioCodec=AAC&videoCodec=H264';

/* ── Build single-panel HTML ──────────────────────────────── */
function buildSinglePanel() {
  const panel = document.getElementById('single-panel')!;
  panel.innerHTML = `
    <!-- ① 视频源 -->
    <div class="single-card">
      <div class="single-title">视频源</div>
      <div class="single-row">
        <label>协议</label>
        <select id="s-protocol">
          <option value="ws-flv" selected>ws-flv</option>
          <option value="ws-h264">ws-h264（裸 Annex-B）</option>
          <option value="ws-h265">ws-h265（裸 Annex-B）</option>
          <option value="http-flv">http-flv</option>
          <option value="webrtc">ZLM WebRTC</option>
        </select>
      </div>
      <div class="single-row">
        <label>URL / SDP</label>
        <input id="s-url" type="text" placeholder="wss://..." />
      </div>
      <div class="single-row" id="s-row-raw-header">
        <label for="s-raw-mode">私有头</label>
        <select id="s-raw-mode">${packetModes}</select>
        <input aria-label="跳过字节数" id="s-raw-header-bytes" type="number" min="0" step="1" value="28" />
      </div>
      <div class="single-row" id="s-row-audio">
        <label>音频</label>
        <select id="s-audio">
          <option value="disabled" selected>关闭音频</option>
          <option value="auto">启用音频（AAC / PCMA / PCMU）</option>
        </select>
      </div>
      <div class="single-row" id="s-row-webrtc" style="display:none">
        <label>优先编码</label>
        <select id="s-codec">
          <option value="h264" selected>H.264</option>
          <option value="h265">H.265 (回退 MSE)</option>
        </select>
      </div>
      <div class="single-btns">
        <button class="single-btn primary" id="s-connect">▶ 连接</button>
        <button class="single-btn danger" id="s-disconnect">■ 断开</button>
      </div>
    </div>

    ${candidateDemoMarkup}

    <!-- ② 截图 / 录像 -->
    <div class="single-card">
      <div class="single-title">截图 / 录像</div>
      <div class="single-btns">
        <button class="single-btn" id="s-screenshot" disabled>📷 截图</button>
        <button class="single-btn" id="s-record">⏺ 录像</button>
      </div>
      <div class="single-kv" style="margin-top:6px">
        <span>录像时长</span><b id="s-rec-time">—</b>
      </div>
      <div class="single-kv">
        <span>录像大小</span><b id="s-rec-size">—</b>
      </div>
    </div>

    <!-- ③ 播放时间 -->
    <div class="single-card">
      <div class="single-title">播放时间</div>
      <div class="single-time" id="s-pts">00:00.000</div>
      <div class="single-kv">
        <span>显示帧时间</span><b id="s-playback">—</b>
      </div>
      <div class="single-kv">
        <span>rawFlvPtsMs</span><b id="s-raw-flv-pts">—</b>
      </div>
      <div class="single-kv">
        <span>displayTimeMs</span><b id="s-display-time">—</b>
      </div>
    </div>

    <!-- ④ 播放控制 -->
    <div class="single-card">
      <div class="single-title">播放控制</div>
      <div class="single-vol">
        <span class="single-vol-icon" id="s-vol-icon">🔈</span>
        <input class="single-vol-slider" id="s-vol" type="range" min="0" max="100" value="100" />
        <span class="single-vol-val" id="s-vol-val">100%</span>
      </div>
      <div class="single-btns">
        <button class="single-btn" id="s-pause" disabled>⏸ 暂停</button>
        <button class="single-btn" id="s-resume" disabled>▶ 恢复</button>
        <button class="single-btn" id="s-fullscreen" disabled>⛶ 全屏</button>
      </div>
      <div class="single-btns" style="margin-top:5px">
        <button class="single-btn" id="s-rotate" disabled>↻ 旋转</button>
        <button class="single-btn" id="s-scale" disabled>🔍 缩放</button>
        <button class="single-btn" id="s-reset" disabled>⟳ 重置</button>
      </div>
    </div>

    <!-- ⑤ 水印 -->
    <div class="single-card">
      <div class="single-title">水印</div>
      <div class="single-row">
        <label>水印文字</label>
        <input id="s-wm-text" type="text" placeholder="CAM-01 大厅" value="CAM-01 大厅" />
      </div>
      <div class="single-row">
        <label>刷新间隔 (ms, 0=静态)</label>
        <input id="s-wm-interval" type="number" min="0" max="60000" value="0" />
      </div>
      <div class="single-btns">
        <button class="single-btn" id="s-wm-set" disabled>💧 设置</button>
        <button class="single-btn" id="s-wm-clear" disabled>✕ 清除</button>
      </div>
    </div>

    <!-- ⑥ 播放统计 -->
    <div class="single-card">
      <div class="single-title">播放统计</div>
      <div class="single-stats">
        <div class="single-stat">
          <div class="single-stat-lbl">解码后端</div>
          <div class="single-stat-val accent" id="s-be">—</div>
        </div>
        <div class="single-stat">
          <div class="single-stat-lbl">FPS</div>
          <div class="single-stat-val accent" id="s-fps2">0.0</div>
        </div>
        <div class="single-stat">
          <div class="single-stat-lbl">码率</div>
          <div class="single-stat-val" id="s-br">—</div>
        </div>
        <div class="single-stat">
          <div class="single-stat-lbl">丢帧</div>
          <div class="single-stat-val" id="s-drop">0</div>
        </div>
      </div>
      <div class="single-kv" style="margin-top:6px">
        <span>状态</span><b id="s-stat-status">idle</b>
      </div>
      <div class="single-kv">
        <span>错误</span><b id="s-err" class="err">—</b>
      </div>
    </div>

    <!-- ⑦ 键盘快捷键 -->
    <div class="single-card">
      <div class="single-title">键盘快捷键</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:3px;font-size:10px;color:var(--text-secondary)">
        <span><kbd style="padding:1px 4px;background:var(--bg-tertiary);border:1px solid var(--border-color);border-radius:3px;font-family:var(--font-mono);font-size:9px">Space</kbd> 播放/暂停</span>
        <span><kbd style="padding:1px 4px;background:var(--bg-tertiary);border:1px solid var(--border-color);border-radius:3px;font-family:var(--font-mono);font-size:9px">M</kbd> 静音</span>
        <span><kbd style="padding:1px 4px;background:var(--bg-tertiary);border:1px solid var(--border-color);border-radius:3px;font-family:var(--font-mono);font-size:9px">F</kbd> 全屏</span>
        <span><kbd style="padding:1px 4px;background:var(--bg-tertiary);border:1px solid var(--border-color);border-radius:3px;font-family:var(--font-mono);font-size:9px">S</kbd> 截图</span>
        <span><kbd style="padding:1px 4px;background:var(--bg-tertiary);border:1px solid var(--border-color);border-radius:3px;font-family:var(--font-mono);font-size:9px">← →</kbd> 音量</span>
        <span><kbd style="padding:1px 4px;background:var(--bg-tertiary);border:1px solid var(--border-color);border-radius:3px;font-family:var(--font-mono);font-size:9px">Esc</kbd> 退出全屏</span>
      </div>
    </div>
  `;
}

/* ── Single player state ──────────────────────────────────── */
let singlePlayer: Player | null = null;
let sIsPlaying = false;
let sIsRecording = false;
let sRecTimer: ReturnType<typeof setInterval> | null = null;
let sRecStartMs = 0;
let sCurrentRotate = 0;
let sCurrentScale = 1;

/* ── Single player wiring ─────────────────────────────────── */
function wireSinglePlayer() {
  const sProtocol = document.getElementById('s-protocol') as HTMLSelectElement;
  const sUrl = document.getElementById('s-url') as HTMLInputElement;
  const sRawHeaderBytes = document.getElementById('s-raw-header-bytes') as HTMLInputElement;
  const sRawMode = document.getElementById('s-raw-mode') as HTMLSelectElement;
  sRawMode.addEventListener('change', () => { sRawHeaderBytes.hidden = !!sRawMode.value; });
  const sRowRawHeader = document.getElementById('s-row-raw-header') as HTMLElement;
  const sAudio = document.getElementById('s-audio') as HTMLSelectElement;
  const sRowWebrtc = document.getElementById('s-row-webrtc') as HTMLElement;
  const sCodec = document.getElementById('s-codec') as HTMLSelectElement;
  const sConnect = document.getElementById('s-connect') as HTMLButtonElement;
  const sDisconnect = document.getElementById('s-disconnect') as HTMLButtonElement;
  const sScreenshot = document.getElementById('s-screenshot') as HTMLButtonElement;
  const sRecord = document.getElementById('s-record') as HTMLButtonElement;
  const sPause = document.getElementById('s-pause') as HTMLButtonElement;
  const sResume = document.getElementById('s-resume') as HTMLButtonElement;
  const sFullscreen = document.getElementById('s-fullscreen') as HTMLButtonElement;
  const sRotate = document.getElementById('s-rotate') as HTMLButtonElement;
  const sScaleEl = document.getElementById('s-scale') as HTMLButtonElement;
  const sReset = document.getElementById('s-reset') as HTMLButtonElement;
  const sWmSet = document.getElementById('s-wm-set') as HTMLButtonElement;
  const sWmClear = document.getElementById('s-wm-clear') as HTMLButtonElement;
  const sVol = document.getElementById('s-vol') as HTMLInputElement;
  const sVolVal = document.getElementById('s-vol-val') as HTMLElement;
  const sVolIcon = document.getElementById('s-vol-icon') as HTMLElement;
  const sPts = document.getElementById('s-pts') as HTMLElement;
  const sPlayback = document.getElementById('s-playback') as HTMLElement;
  const sRawFlvPts = document.getElementById('s-raw-flv-pts') as HTMLElement;
  const sDisplayTime = document.getElementById('s-display-time') as HTMLElement;
  const sRecTime = document.getElementById('s-rec-time') as HTMLElement;
  const sRecSize = document.getElementById('s-rec-size') as HTMLElement;
  const sBe = document.getElementById('s-be') as HTMLElement;
  const sFps2 = document.getElementById('s-fps2') as HTMLElement;
  const sBr = document.getElementById('s-br') as HTMLElement;
  const sDrop = document.getElementById('s-drop') as HTMLElement;
  const sStatStatus = document.getElementById('s-stat-status') as HTMLElement;
  const sErr = document.getElementById('s-err') as HTMLElement;
  const sPlaceholder = document.getElementById('single-placeholder') as HTMLElement;
  const sBackendBadge = document.getElementById('backend-badge') as HTMLElement;
  // 演示模块负责编排业务信令和候选按钮，播放器只负责媒体生命周期。
  const candidateDemo = wireCandidateDemo(() => sIsRecording);

  function enableSingleControls(enabled: boolean) {
    sScreenshot.disabled = !enabled;
    sPause.disabled = !enabled;
    sResume.disabled = !enabled;
    sFullscreen.disabled = !enabled;
    sRotate.disabled = !enabled;
    sScaleEl.disabled = !enabled;
    sReset.disabled = !enabled;
    sWmSet.disabled = !enabled;
    sWmClear.disabled = !enabled;
  }

  function fmtPts(ptsSec: number | null | undefined): string {
    if (ptsSec == null) return '—';
    const ms = Math.floor(ptsSec * 1000);
    const m = Math.floor(ms / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const msStr = String(ms % 1000).padStart(3, '0');
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${msStr}`;
  }

  function sBuildSource() {
    if (sProtocol.value === 'webrtc') {
      return {
        protocol: 'webrtc' as const,
        url: sUrl.value.trim() || DEFAULT_SINGLE_WEBRTC,
        signaling: 'zlm-sdk' as const,
        preferredCodec: sCodec.value as 'h264' | 'h265',
        receiveAudio: false,
        autoReconnect: true,
        maxReconnectAttempts: 5,
        reconnectDelayMs: 2000,
        firstFrameTimeoutMs: 8000,
        fallback: { protocol: 'ws-flv' as const, url: DEFAULT_SINGLE_WS },
      };
    }
    return {
      protocol: sProtocol.value as SourceProtocol,
      url: sUrl.value.trim() || DEFAULT_SINGLE_WS,
      ...rawPacketOptions(sProtocol.value, sRawMode.value, sRawHeaderBytes.value),
      receiveAudio: sAudio.value === 'auto',
      autoReconnect: true,
      maxReconnectAttempts: 5,
      reconnectDelayMs: 2000,
    };
  }

  function sConnectPlayer() {
    if (singlePlayer) { singlePlayer.destroy(); singlePlayer = null; }
    sPlaceholder.classList.add('hidden');
    singlePlayer = new Player({
      container: '#single-host',
      source: sBuildSource() as SourceOptions,
      decoderBackend: (sProtocol.value === 'webrtc' ? 'webrtc' : 'mse') as 'mse' | 'webrtc',
      decoderMode: 'auto',
      fitMode: 'contain',
      isLive: true,
      autoplay: true,
      muted: false,
      heartbeat: 2000,
      timeout: 10_000,
      mse : {
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 5,   // 秒
        autoCleanupMinBackwardDuration: 2,   // 秒
        liveSync: true,
        liveSyncMaxLatency: 1.2,
        liveSyncTargetLatency: 0.5,
        liveSyncPlaybackRate: 1.1,
        liveBufferLatencyChasing: false,
        stashInitialSize: 128,               // KB
      }
    });
    sIsPlaying = false;
    enableSingleControls(false);
    sStatStatus.textContent = 'connecting';
    sStatStatus.className = 'ok';

    singlePlayer.on('play', () => {
      sIsPlaying = true;
      enableSingleControls(true);
      sStatStatus.textContent = 'playing';
      sStatStatus.className = 'ok';
      sBackendBadge.textContent = sProtocol.value === 'webrtc' ? 'WebRTC' : 'MSE';
    });
    singlePlayer.on('state', (status) => {
      sIsPlaying = status === 'playing';
      sStatStatus.textContent = status;
      sStatStatus.className = status === 'playing' ? 'ok' : status === 'buffering' ? '' : status === 'error' || status === 'no-signal' ? 'err' : '';
      sPause.disabled = !(status === 'playing');
      sResume.disabled = !(status === 'paused');
    });
    singlePlayer.on('stats', (stats) => {
      if (stats.decoder) {
        sBe.textContent = stats.decoder.backend;
        sFps2.textContent = stats.decoder.fps?.toFixed(1) ?? '—';
        sDrop.textContent = String(stats.decoder.dropped ?? 0);
      }
      if (stats.transport?.bitrateBps) {
        const bps = stats.transport.bitrateBps;
        sBr.textContent = bps >= 1_000_000 ? `${(bps / 1_000_000).toFixed(2)} Mbps` : `${(bps / 1_000).toFixed(0)} Kbps`;
      } else {
        // 候选 WebRTC 没有 FLV 传输统计，不能沿用切换前的 MSE 码率。
        sBr.textContent = '—';
      }
      sErr.textContent = stats.lastError?.code ?? '—';
    });
    singlePlayer.on('timeUpdate', ({ currentTime, rawFlvPtsMs, displayTimeMs }) => {
      sPts.textContent = fmtPts(currentTime);
      sPlayback.textContent = fmtPts(displayTimeMs == null ? null : displayTimeMs / 1000);
      sRawFlvPts.textContent = rawFlvPtsMs == null ? '—' : `${rawFlvPtsMs} ms`;
      sDisplayTime.textContent = displayTimeMs == null ? '—' : `${displayTimeMs} ms`;
    });
    singlePlayer.on('rawFlvPts', ({ rawFlvPtsMs }) => {
      sRawFlvPts.textContent = `${rawFlvPtsMs} ms`;
    });
    singlePlayer.on('error', (error) => {
      sErr.textContent = `${error.code}`;
      console.error('[single]', error);
    });
    singlePlayer.on('volume', ({ volume, muted }) => {
      sVol.value = String(Math.round(volume * 100));
      sVolVal.textContent = `${Math.round(volume * 100)}%`;
      sVolIcon.textContent = muted ? '🔇' : (volume < 0.3 ? '🔉' : '🔈');
    });
    singlePlayer.on('fullscreen', ({ fullscreen }) => {
      sFullscreen.textContent = fullscreen ? '⛶ 退出' : '⛶ 全屏';
      sFullscreen.classList.toggle('active', fullscreen);
    });
    singlePlayer.on('recordStart', () => {
      sIsRecording = true;
      sRecStartMs = performance.now();
      sRecord.textContent = '⏹ 停止';
      sRecord.classList.add('recording');
      sRecTime.textContent = '0:00';
      sRecSize.textContent = '0 KB';
      sRecTimer = setInterval(() => {
        const sec = Math.floor((performance.now() - sRecStartMs) / 1000);
        sRecTime.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
      }, 1000);
    });
    singlePlayer.on('recordStop', (result) => {
      sIsRecording = false;
      if (sRecTimer != null) { clearInterval(sRecTimer); sRecTimer = null; }
      sRecord.textContent = '⏺ 录像';
      sRecord.classList.remove('recording');
      if (result) sRecSize.textContent = `${(result.bytesRecorded / 1024 / 1024).toFixed(2)} MB`;
    });
    singlePlayer.on('destroy', () => {
      sIsPlaying = false;
      enableSingleControls(false);
      sPlaceholder.classList.remove('hidden');
      sBackendBadge.textContent = '未连接';
      sStatStatus.textContent = 'idle';
      sStatStatus.className = '';
      if (sIsRecording) {
        sIsRecording = false;
        if (sRecTimer != null) { clearInterval(sRecTimer); sRecTimer = null; }
        sRecord.textContent = '⏺ 录像';
        sRecord.classList.remove('recording');
        sRecTime.textContent = '—';
        sRecSize.textContent = '—';
      }
      singlePlayer = null;
    });
    singlePlayer.on('handover', ({ active }) => {
      sBackendBadge.textContent = active === 'candidate' ? 'WebRTC 候选' : 'MSE';
    });
    // 每次连接都重新绑定，旧任务在断开/重连时会被取消，迟到应答不能操作新播放器。
    candidateDemo.bind(singlePlayer);
  }

  function sDisconnectPlayer() {
    if (singlePlayer) singlePlayer.destroy();
    sPlaceholder.classList.remove('hidden');
    sIsPlaying = false;
    enableSingleControls(false);
    sBackendBadge.textContent = '未连接';
    sStatStatus.textContent = 'idle';
    sStatStatus.className = '';
    if (sIsRecording) {
      sIsRecording = false;
      if (sRecTimer != null) { clearInterval(sRecTimer); sRecTimer = null; }
      sRecord.textContent = '⏺ 录像';
      sRecord.classList.remove('recording');
      sRecTime.textContent = '—';
      sRecSize.textContent = '—';
    }
    singlePlayer = null;
  }

  /* ── Protocol UI ─── */
  sProtocol.addEventListener('change', () => {
    const isWebRTC = sProtocol.value === 'webrtc';
    const isRawAnnexB = sProtocol.value === 'ws-h264' || sProtocol.value === 'ws-h265';
    sRowWebrtc.style.display = isWebRTC ? 'block' : 'none';
    sRowRawHeader.style.display = isRawAnnexB ? 'flex' : 'none';
    document.getElementById('s-row-audio')!.style.display = isWebRTC ? 'none' : 'block';
    sUrl.placeholder = isWebRTC ? DEFAULT_SINGLE_WEBRTC : DEFAULT_SINGLE_WS;
  });
  sProtocol.dispatchEvent(new Event('change'));

  /* ── Buttons ─── */
  sConnect.addEventListener('click', sConnectPlayer);
  sDisconnect.addEventListener('click', sDisconnectPlayer);

  sScreenshot.addEventListener('click', async () => {
    const result = await singlePlayer?.screenshot('hq-single');
    if (result) console.info('[single] 截图:', result.width, 'x', result.height);
  });

  sRecord.addEventListener('click', () => {
    if (!singlePlayer) return;
    if (sIsRecording) { singlePlayer.stopRecord(); }
    else { singlePlayer.startRecord('hq-single'); }
  });

  sPause.addEventListener('click', () => { singlePlayer?.pause(); });
  sResume.addEventListener('click', () => { singlePlayer?.resume(); });

  sFullscreen.addEventListener('click', () => {
    if (!singlePlayer) return;
    if (singlePlayer.isFullscreen()) singlePlayer.quitFullscreen();
    else singlePlayer.fullscreen();
  });

  sRotate.addEventListener('click', () => {
    if (!singlePlayer) return;
    sCurrentRotate = (sCurrentRotate + 90) % 360;
    singlePlayer.setRotate(sCurrentRotate);
  });

  sScaleEl.addEventListener('click', () => {
    if (!singlePlayer) return;
    sCurrentScale = sCurrentScale >= 2 ? 1 : +(sCurrentScale + 0.5).toFixed(1);
    singlePlayer.setScale(sCurrentScale);
  });

  sReset.addEventListener('click', () => {
    if (!singlePlayer) return;
    sCurrentRotate = 0;
    sCurrentScale = 1;
    singlePlayer.setRotate(0);
    singlePlayer.setScale(1);
  });

  /* ── Volume ─── */
  sVol.addEventListener('input', () => {
    singlePlayer?.setVolume(Number(sVol.value) / 100);
  });
  sVolIcon.addEventListener('click', () => { singlePlayer?.toggleMute(); });

  /* ── Keyboard shortcuts ─── */
  document.addEventListener('keydown', (e) => {
    if (!singlePlayer) return;
    if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'SELECT') return;
    if (e.code === 'Space') { e.preventDefault(); if (sIsPlaying) void singlePlayer.pause(); else void singlePlayer.resume(); }
    else if (e.code === 'KeyM') { e.preventDefault(); void singlePlayer.toggleMute(); }
    else if (e.code === 'KeyF') { e.preventDefault(); if (singlePlayer.isFullscreen()) void singlePlayer.quitFullscreen(); else void singlePlayer.fullscreen(); }
    else if (e.code === 'KeyS' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); void singlePlayer.screenshot('hq-keyboard'); }
    else if (e.code === 'ArrowLeft') { e.preventDefault(); void singlePlayer.setVolume(Math.max(0, singlePlayer.getVolume() - 0.05)); }
    else if (e.code === 'ArrowRight') { e.preventDefault(); void singlePlayer.setVolume(Math.min(1, singlePlayer.getVolume() + 0.05)); }
  });
}

function rawPacketOptions(protocol: string, mode: string, bytes: string): Partial<SourceOptions> {
  if (protocol !== 'ws-h264' && protocol !== 'ws-h265') return {};
  if (mode === 'media-frame') return { rawPacketParser: { type: 'media-frame' } };
  if (mode === 'pcma' || mode === 'pcmu' || mode === 'aac') {
    return { rawPacketParser: { type: 'media-frame', audioCodec: mode } };
  }
  return { rawPacketHeaderBytes: parseHeaderBytes(bytes) };
}

function parseHeaderBytes(value: string): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 28;
}

/* ── Mode tab switching ────────────────────────────────────── */
type DemoMode = 'wall' | 'single';
let currentMode: DemoMode = 'wall';

/* 让 .single-wrap 在 (video-area - padding) 内维持 16:9,
   当父容器尺寸变化(窗口缩放、切 tab、播放器内嵌全屏)时同步重算。 */
function fitSingleWrap(): void {
  const wrap = document.querySelector('.single-wrap') as HTMLElement | null;
  const area = document.querySelector('.single-video-area') as HTMLElement | null;
  if (!wrap || !area) return;
  const aw = area.clientWidth - 24;  // 减去 padding (12 * 2)
  const ah = area.clientHeight - 24;
  if (aw <= 0 || ah <= 0) return;
  // 16:9 = width = height * 16/9
  let w: number;
  let h: number;
  if (aw / ah > 16 / 9) {
    // 父容器更宽 → 受高度限制
    h = ah;
    w = h * 16 / 9;
  } else {
    // 父容器更窄 → 受宽度限制
    w = aw;
    h = w * 9 / 16;
  }
  wrap.style.width = `${Math.floor(w)}px`;
  wrap.style.height = `${Math.floor(h)}px`;
}

const singleResizeObserver = new ResizeObserver(() => fitSingleWrap());

function switchMode(mode: DemoMode) {
  if (mode === currentMode) return;

  // disconnect wall if switching away
  if (currentMode === 'wall') {
    disconnectAll();
  } else if (currentMode === 'single') {
    // single player disconnect handled by its own button
  }

  currentMode = mode;

  const wallView = document.getElementById('wall-view') as HTMLElement;
  const singleView = document.getElementById('single-view') as HTMLElement;
  const tabWall = document.getElementById('tab-wall') as HTMLButtonElement;
  const tabSingle = document.getElementById('tab-single') as HTMLButtonElement;

  if (mode === 'wall') {
    wallView.style.display = 'grid';
    singleView.style.display = 'none';
    tabWall.classList.add('active');
    tabSingle.classList.remove('active');
    singleResizeObserver.disconnect();
  } else {
    wallView.style.display = 'none';
    singleView.style.display = 'flex';
    tabWall.classList.remove('active');
    tabSingle.classList.add('active');
    // 启动 ResizeObserver 跟踪容器尺寸变化,保证 wrap 始终 16:9 + 完整可见
    const area = document.querySelector('.single-video-area');
    if (area) singleResizeObserver.observe(area);
    requestAnimationFrame(fitSingleWrap);
  }
}

document.getElementById('tab-wall')!.addEventListener('click', () => switchMode('wall'));
document.getElementById('tab-single')!.addEventListener('click', () => switchMode('single'));

/* ── Bootstrap single view ──────────────────────────────────── */
buildSinglePanel();
wireSinglePlayer();

/* 安全网:窗口尺寸变化时也触发 fitSingleWrap() (某些浏览器 ResizeObserver 对顶层 resize 不触发) */
window.addEventListener('resize', fitSingleWrap);
