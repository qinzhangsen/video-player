# hq-video-player（中文）

> 面向浏览器、可承载 32/64 通道的监控墙级视频播放器。
> 单路实例化 `Player`（jessibuca 风格）+ 结构化错误码 + 确定性重连抖动 +
> ZLMediaKit WebRTC + WS-FLV/MSE + WebCodecs / WASM 后备渲染 —— 全部封装在极简的 API 之下。

[![npm](https://img.shields.io/npm/v/hq-video-player.svg)](https://www.npmjs.com/package/hq-video-player)
[![license](https://img.shields.io/npm/l/hq-video-player.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/hq-video-player.svg)](https://nodejs.org)

[English version](./README.md)

## 主要特性

- **单路实例化 Player** —— `new Player({ container })` 即可拿到完整的播放器实例，每个
  实例独立生命周期、独立控制条、独立状态。键盘快捷键（空格/m/f/方向键）开箱即用。
- **完整 UI 套件** —— 自动管理 DOM、控制条 + hover 显示/隐藏、loading/buffering/error/no-signal
  浮层、截图（PNG/JPEG）、录像（webm/mp4）、旋转、缩放、水印（文本/图片）。
- **多协议播放** —— 通过同一套 API 支持 `ws-flv / http-flv / ws-h264 / ws-h265 / webrtc`。
- **五种渲染后端** —— MSE（mpegts.js）、WebCodecs 硬解 / 软解、FFmpeg-WASM、ZLMediaKit WebRTC。
- **结构化错误码** —— 所有传输层 / 渲染管线失败都会被标记为 `ErrorCode` 枚举
  （如 `WS_FLV_HTTP_403`、`WEBRTC_ICE_FAILED`、`WEBRTC_SIGNALING_AUTH_FAILED` …）并附
  严重级别，使告警与自动恢复逻辑可以基于意图分支，而不是正则匹配。
- **权威状态机** —— 渲染管线统一发出 `state` 事件；Player 镜像后转发为 jessibuca 风格的
  `state` / `status` 事件，消费方只需订阅一次。
- **每槽位错峰重连** —— 当 32+ 个 Player 实例同时重连时，每个实例的重试窗口会按
  `slotId` 的 FNV-1a 哈希进行偏移，避免雪崩式并发重连。
- **ZLMediaKit WebRTC 回退** —— 不具备 WebRTC HEVC 能力的 H.265 接收端会自动回退到
  WS-FLV + MSE。N 个 Player 实例共享 1 个 transport worker + 1 个 decoder worker。

## 目录

1. [安装](#安装)
2. [单路 Player 快速上手](#单路-player-快速上手)
3. [单路 Player 全功能示例](#单路-player-全功能示例)
   - [截图](#截图)
   - [录像](#录像)
   - [旋转 / 缩放](#旋转--缩放)
   - [水印](#水印)
   - [静音 / 音量](#静音--音量)
   - [全屏 / 键盘快捷键](#全屏--键盘快捷键)
   - [WebRTC + 自动回退](#webrtc--自动回退)
4. [多路墙（多 Player 实例）](#多路墙多-player-实例)
5. [Player 配置项](#player-配置项)
6. [Player API & 事件](#player-api--事件)
7. [错误码](#错误码)
8. [状态机](#状态机)
9. [WebRTC + WS-FLV 回退](#webrtc--ws-flv-回退)
10. [重连错峰](#重连错峰)
11. [从 0.2.x 升级](#从-02x-升级)
12. [构建与发布](#构建与发布)
13. [路线图](#路线图)

---

## 安装

```bash
npm install hq-video-player
```

本包依赖 `mpegts.js`（^1.8.2），同时声明在 `dependencies` 与 `peerDependencies` 中，
因此会自动安装，你也可以自行锁定具体版本。

默认导出同时面向现代打包器（ESM）与 CommonJS 用户：

```ts
// ESM
import { Player } from 'hq-video-player';
import 'hq-video-player/style.css';

// CommonJS
const { Player } = require('hq-video-player');
```

打包好的 CSS 位于 `hq-video-player/style.css`，随 npm 包一起发布。**Player 的所有 UI
样式（控制条 / 浮层 / 水印 / 状态徽章）都已打包进该 CSS**，无需额外引入。

---

## 单路 Player 快速上手

```ts
import { Player } from 'hq-video-player';

// 1. 创建实例。container 接受 CSS selector 或 HTMLElement。
const player = new Player({
  container: '#app',
  isLive: true,
  useMSE: true,           // jessibuca 兼容字段
  useWCS: true,
  decoderMode: 'auto',
  loadingText: '加载中',
  heartbeat: 2000,
  timeout: 5000,
});

// 2. 启动播放(自动跟随 URL 协议推断)
player.play('wss://demo.zlm.example/live/cam01.flv');

// 3. 听事件
player.on('play', () => console.log('playing'));
player.on('error', ({ code, message }) => console.error(code, message));
player.on('stats', (stats) => console.log(stats.decoder?.fps ?? 0, 'fps'));
```

3 行代码即可得到一个含控制条 + 加载/缓冲/错误浮层 + 键盘快捷键的完整播放器。

---

## 单路 Player 全功能示例

本节覆盖 Player 提供的所有交互能力。每个片段都可以单独运行。

### 截图

```ts
// 点击后从当前帧拍一张 PNG,自动下载;返回详细负载
const result = await player.screenshot('cam01');
//   { blob, url, width, height, capturedAt }
```

底层用 `<video>` 走 `ctx.drawImage(video)`，`<canvas>` 走 `canvas.toBlob('image/png')`，
无需关心当前后端;Player 内部已经选好。

### 录像

```ts
// 开始录像(MediaRecorder;产物 webm 或 mp4,取决于浏览器支持)
player.startRecord('cam01');
// ... 任意长度 ...
// 停止并下载
const handle = await player.stopRecord();
// handle: { blob, url, durationMs, bytesRecorded, suggestedFilename }
```

录像中 Player 控制条上的"录制"按钮会自动变红闪烁;`recordProgress` 事件可选监听。

### 旋转 / 缩放

```ts
player.setRotate(90);    // 0/90/180/270
player.setRotate((player.getRotate() + 90) % 360);  // 一键循环旋转

player.setScale(1.5);    // 1.0 = 原始,最大 4.0
```

旋转/缩放通过 CSS transform 实现,不影响底层解码/渲染管线。

### 水印

```ts
// 文本水印,可指定位置 + 字号 + 透明度 + 定时刷新
player.setWatermark({
  text: 'CAM-01 · 大厅',
  fontSize: 14,
  color: 'rgba(255,255,255,0.7)',
  alpha: 0.7,
  posx: 0.02,            // 0..1 左对齐
  posy: 0.96,            // 0..1 底对齐
  intervalMs: 1000,      // 每秒刷新一次
  textGenerator: () => `CAM-01 · ${new Date().toLocaleTimeString()}`,
});
player.clearWatermark();
```

URL 图片水印(`url`)优先级高于 `text`,可同时设置。

### 静音 / 音量

```ts
player.mute();                // 静音
player.unmute();              // 取消静音
player.setVolume(0.5);        // 音量 0..1
player.toggleMute();          // 一键切换
```

每次变化都会触发 `volume` 事件:`{ volume, muted }`。

### 全屏 / 键盘快捷键

```ts
await player.fullscreen();
await player.quitFullscreen();
player.isFullscreen();        // 当前是否全屏
```

开启 `keyboard: true`（默认）后，玩家内可识别以下键：

| 键位 | 行为 |
| --- | --- |
| `space` | 播放 / 暂停 |
| `m` | 静音 / 取消静音 |
| `f` | 进入 / 退出全屏 |
| `←/→` | 音量 -5% / +5% |
| `Esc` | 退出全屏 |

注意：键盘事件只在容器获得焦点或鼠标悬停时触发，避免抢全局。

### WebRTC + 自动回退

```ts
const player = new Player({
  container: '#webrtc-cam',
  useMSE: true, useWCS: true,           // 启用 MSE + WebCodecs 双栈
  decoderMode: 'auto',
});

player.play({
  protocol: 'webrtc',
  url: 'webrtc://demo.zlm.example/index/api/webrtc?app=live&stream=cam01',
  signaling: 'zlm-sdk',
  preferredCodec: 'h265',
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  firstFrameTimeoutMs: 8000,
  fallback: {
    protocol: 'ws-flv',
    url: 'wss://demo.zlm.example/live/cam01.flv',
  },
});

player.on('state', (status) => console.log(status));
player.on('error', ({ code }) => {
  if (code === 'WEBRTC_HEVC_UNSUPPORTED') {
    // 用户浏览器不支持 H.265,管线已自动切换到 MSE
  }
});
```

---

## 多路墙（多 Player 实例）

N 路监控墙 = N 个独立 Player 实例。所有实例**共享同一个 transport worker + decoder
worker**（由 `TransportWorkerHub.instance()` / `DecoderWorkerHub.instance()` 提供）。
也就是说 64 路 Player ≠ 64 个 Worker。

```ts
import { Player } from 'hq-video-player';

// 1. 准备 N 个 DOM 挂点
const grid = document.getElementById('grid')!;
const urls = Array.from({ length: 32 }, (_, i) => `wss://.../cam${i.toString().padStart(2, '0')}.flv`);

// 2. 步进启动:每 250 ms 启动 4 路,错峰降低突发流量
const players: Player[] = [];
const STEP = 4;
let i = 0;
const next = () => {
  if (i >= urls.length) return;
  for (let k = 0; k < STEP && i < urls.length; k++, i++) {
    const slot = document.createElement('div');
    slot.style.cssText = 'position:relative; width:100%; height:100%;';
    grid.appendChild(slot);
    const player = new Player({
      container: slot,
      source: { protocol: 'ws-flv', url: urls[i]!, autoReconnect: true },
      decoderBackend: 'mse',
      controls: false,                  // 压测场景隐藏控制条
      keyboard: false,
      muted: true,
    });
    player.play(urls[i]!);
    player.on('stats', (s) => updateTile(s, i));
    players.push(player);
  }
  setTimeout(next, 250);
};
next();
```

完整的压测示例（`/src/main.ts`）将 32 个 Player 拼成 8×4 网格，配合
`requestVideoFrameCallback` 计算每路帧率，并附 `PerformanceObserver` 长任务面板。

需要注意：

- 同一页面同时存在的 Player 数受 `TransportWorkerHub.MAX_SLOTS = 64` 限制
  （decoder hub 是 36）。`Player` 构造时会检查是否已超限。
- 每个 Player 持有自己的 MonitorSlot 实例,但所有 MonitorSlot 共享 worker。
- `destroy()` 必须被调用,否则 Player 的 ResizeObserver / heartbeat / keyboard
  listener 不会解绑,会出现内存泄漏。

---

## Player 配置项

完整字段参见 [PlayerOptions.ts](./src/core/PlayerOptions.ts)。下面是 jessibuca 兼容 +
本包扩展的并集：

### 容器 / 形态

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `container` | `string \| HTMLElement` | **(必填)** | CSS selector 或 `HTMLElement`。 |
| `width` / `height` | `number` | 容器尺寸 | 初始视频窗口；跟随 root.clientWidth。 |
| `fitMode` | `'contain' \| 'stretch'` | `'contain'` | 与 MonitorSlot.setFitMode 一致。 |

### 协议 / 后端

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `useMSE` | `boolean` | `true` | jessibuca 兼容字段。开启则允许 MSE 后端。 |
| `useWCS` | `boolean` | `true` | jessibuca 兼容字段。开启则允许 WebCodecs 后端。 |
| `decoderBackend` | `'mse' \| 'webrtc' \| 'webcodecs-hw' \| 'webcodecs-sw' \| 'wasm-ffmpeg' \| 'auto'` | 见下 | 显式覆盖；优先级最高。 |
| `decoderMode` | `'auto' \| 'hardware' \| 'software'` | `'auto'` | WebCodecs 专用。 |
| `wcsUseVideoRender` | `boolean` | `false` | WebCodecs 模式下输出 `<video>`（jessibuca wcsUseVideoRender）。 |

后端解析优先级：`decoderBackend` 显式值 > `(useMSE, useWCS)` > `'auto'`。

- 两者都为 `true` → `'auto'`，按 MSE → WebCodecs HW → WebCodecs SW → WASM 顺序探测；
- 仅 `useMSE` → `'mse'`；
- 仅 `useWCS` → `'webcodecs-hw'`；
- 都为 `false` → `'wasm-ffmpeg'`（兜底）。

### 媒体行为

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `source` | `SourceOptions \| string` | — | 初始播放源；如果 `autoplay=true`，构造后立即 play。 |
| `autoplay` | `boolean` | `false` | 部分浏览器会拦截带声音的自动播放。 |
| `isLive` | `boolean` | `true` | 是否按直播模式配置 MSE 后端。 |
| `videoBuffer` | `number` | `0.2` | MSE 直播延迟目标（秒）。 |
| `muted` | `boolean` | `true` | jessibuca 默认静音；中国境内浏览器均不会拦截。 |
| `volume` | `number` | `1` | 初始音量 0..1。 |

MSE 播放音频时，只需在 `SourceOptions` 开启音频；workspace 中的 mpegts.js fork
会根据 FLV 音频 Tag 自动识别 AAC、PCMA 和 PCMU：

```ts
player.play({
  protocol: 'ws-flv',
  url: 'wss://example.com/live/camera.flv',
  receiveAudio: true,
});
```

此模式仍只建立一条 FLV 连接。AAC 继续使用 MSE 原生音轨；PCMA/PCMU 由本地
mpegts.js fork 在解复用阶段输出外部音频包，视频单独进入 MSE。外部音频包进入共享
解码 Worker，由 Jessibuca FFmpeg-WASM 解码并通过 libswresample 重采样，随后按
Jessibuca 的 1024 采样块 ScriptProcessor 队列播放。默认 `muted=true`；取消静音应由
用户手势触发。

仓库现在是 pnpm workspace：`packages/mpegts.js` 保存固定版本的 mpegts.js 源码 fork，
根播放器通过 `workspace:*` 直接依赖它。Vite 会把 fork 源码及其 inline worker 与主播放器
一起打包，不再单独执行 mpegts.js 的 webpack 构建。

### 心跳 / 超时

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `heartbeat` | `number` | `2000` | 心跳间隔（ms），`0` 禁用。 |
| `timeout` | `number` | `5000` | 心跳超时（ms），超时后切到 `no-signal` 浮层。 |
| `showBandwidth` | `boolean` | `false` | 顶部叠加 fps / bitrate 信息条。 |
| `rotate` | `number` | `0` | 0/90/180/270 旋转（CSS transform）。 |
| `scale` | `number` | `1` | 视频缩放倍数，1..4。 |

### UI 控制条

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `controls` | `boolean` | `true` | 是否显示控制条。 |
| `autoHideControls` | `boolean` | `true` | mouseout 后自动隐藏。 |
| `controlAutoHideDelayMs` | `number` | `2500` | 自动隐藏延迟（ms）。 |
| `showLogo` | `boolean` | `false` | 是否显示角标 logo。 |
| `logoUrl` | `string` | — | 自定义 logo URL；空则不显示。 |
| `loadingText` | `string` | `'加载中' / 'Loading…'` | loading 浮层主文案。 |

### 录像 / 截图

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `screenshot(name?)` | `Promise<PlayerScreenshotResult>` | — | 拍照。返回 `{ blob, url, width, height, capturedAt }`。 |
| `startRecord(name?)` | `PlayerRecordHandle \| null` | — | 开启录像；返回句柄。 |
| `stopRecord()` | `Promise<PlayerRecordResult \| null>` | — | 停止并下载。 |

### 水印

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `watermark` | `PlayerWatermarkOptions` | — | 启动时叠加的水印。可后续 `setWatermark()` 改写。 |

### 行为开关

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `keyboard` | `boolean` | `true` | 启用键盘快捷键。 |
| `debug` | `boolean` | `false` | 控制台输出 listener 异常。 |
| `zIndex` | `number` | `100` | 容器 z-index。 |
| `decoder` | `{ decoderUrl?, wasmUrl? }` | — | wasm-ffmpeg 后端的 decoder 资源。 |

### 渲染后端速查

| `decoderBackend` | 管线是否自带传输？ | 渲染目标 | 适用场景 |
| --- | --- | --- | --- |
| `'mse'`（mpegts.js） | 是（`ownsTransport = true`） | `<video>` | Chromium / Firefox 下 CPU 占用最低；具备能力的浏览器可原生 H.265。 |
| `'webrtc'`（ZLMediaKit） | 是 | `<video>` | 端到端延迟最低（100~300ms）；需 HTTPS / localhost。 |
| `'webcodecs-hw'` | 否 | `<canvas>`（或 `<video>` via `wcsUseVideoRender`） | WebGL 合成；Chromium / Firefox 硬件解码。 |
| `'webcodecs-sw'` | 否 | `<canvas>` | 强制软解。 |
| `'wasm-ffmpeg'` | 否 | `<canvas>` | 兜底软解；需要 `decoderUrl` / `wasmUrl`。 |
| `'auto'` | — | — | MSE → WebCodecs HW → WebCodecs SW → WASM。 |

---

## Player API & 事件

```ts
// 生命周期
play(url: string | SourceOptions)
pause(): void
resume(): void
destroy(): void
isDestroyed(): boolean

// 视频控制
fullscreen(): Promise<void>
quitFullscreen(): Promise<void>
isFullscreen(): boolean

// 拍照 / 录像
screenshot(name?: string): Promise<PlayerScreenshotResult | null>
startRecord(name?: string): PlayerRecordHandle | null
stopRecord(): Promise<PlayerRecordResult | null>

// 音频
setVolume(volume: number): void
getVolume(): number
mute(): void
unmute(): void
toggleMute(): void
isMuted(): boolean

// 旋转 / 缩放
setRotate(deg: number): void
getRotate(): number
setScale(scale: number): void
getScale(): number

// 水印
setWatermark(options: PlayerWatermarkOptions | null): void
clearWatermark(): void

// 状态查询
getStatus(): SlotStatus
getStats(): SlotStats
getSource(): SourceOptions | null
getBackend(): RenderBackend

// 事件订阅（返回 unsubscribe）
on<E>(event: E, listener: PlayerEventListener<E>): () => void
off<E>(event: E, listener: PlayerEventListener<E>): void
```

### 事件列表

| 事件 | 触发时机 | payload |
| --- | --- | --- |
| `play` | play() 调用 | `void` |
| `pause` | pause() 调用或状态切到 paused | `void` |
| `frame` | 一帧被绘制（高频，默认不监听） | `{ pts }` |
| `error` | 任何 ErrorCode | `{ code: ErrorCode, message, cause? }` |
| `stats` | stats 更新（1~2 Hz） | `PlayerStatsPayload`（继承 `SlotStats` + `currentSource`） |
| `state` | 状态字符串变化（jessibuca 风格） | `SlotStatus` |
| `status` | 同上（兼容老 API 命名） | `SlotStatus` |
| `fullscreen` | 进入 / 退出全屏 | `{ fullscreen }` |
| `volume` | 音量 / 静音变化 | `{ volume, muted }` |
| `screenshot` | 截图完成 | `{ blob, url, width, height, capturedAt }` |
| `recordStart` | 录像开始 | `{ suggestedFilename, active, bytesRecorded }` |
| `recordProgress` | 录像中段进度（可选） | 同上 |
| `recordStop` | 录像停止，blob 准备好 | `{ blob, url, durationMs, bytesRecorded, suggestedFilename }` |
| `watermark` | 水印 set / clear | `{ watermark: opts \| null }` |
| `rotate` | `setRotate()` 调用 | `{ rotate }` |
| `scale` | `setScale()` 调用 | `{ scale }` |
| `timeout` | heartbeat 判定为 no-signal | `{ code: ErrorCode, message }` |
| `destroy` | destroy() 调用 | `void` |

### PlayerStatsPayload

```ts
interface PlayerStatsPayload extends SlotStats {
  currentSource: SourceOptions | null;
}

interface SlotStats {
  slotId: string;
  status: SlotStatus;
  health: 'healthy' | 'warning' | 'critical';
  transport?: TransportStats;
  decoder?: DecoderStats;
  lastFramePts: number;
  lastFrameAt: number;
  lastError?: PipelineError;
}

interface PipelineError {
  code: ErrorCode;
  severity: 'warning' | 'recoverable' | 'fatal';
  message: string;
  detail?: unknown;
}
```

### 键盘快捷键

| 键 | 默认行为 |
| --- | --- |
| `space` | 播放 / 暂停 |
| `m` | 静音 / 取消静音 |
| `f` | 进入 / 退出全屏 |
| `←` / `→` | 音量 -5% / +5% |
| `Esc` | 退出全屏 |

---

## 错误码

所有通过 `player.on('error', …)` 收到的失败都携带类型化的 `ErrorCode` 值。完整列表由
`error-code.ts` 导出，并作为 `ErrorCode` 常量从包根再次导出。

### 分类

| 前缀 | 数量 | 来源 |
| --- | --- | --- |
| `WS_FLV_*` | 11 | `WebSocketFlvTransport` 与 `MpegtsRendererPipeline`（mpegts.js）。 |
| `WEBRTC_*` | 17 | `WebRtcRendererPipeline`，涵盖信令、ICE、回退、重连。 |
| 通用 | 4 | `TARGET_INVALID`、`PROTOCOL_UNSUPPORTED`、`MEDIA_SOURCE_UNSUPPORTED`、`PIPELINE_DISPOSED`。 |

### 严重性

`classifyError(code)` 返回：

- `'fatal'` — 例如 `WS_FLV_HTTP_403` / `WS_FLV_HTTP_404` / `WEBRTC_SIGNALING_AUTH_FAILED` /
  资源耗尽 / 能力缺失（`WEBRTC_HEVC_UNSUPPORTED`、`MEDIA_SOURCE_UNSUPPORTED`）。永远不会自动重试。
- `'recoverable'` — 管线会自动重试；告警仍可能有用。
- `'warning'` — 例如 `WS_FLV_EOF_UNEXPECTED` / `WS_FLV_DECODE_ERROR`。降级但不一定会自动恢复。

### 常见用法

```ts
import { ErrorCode, classifyError } from 'hq-video-player';

player.on('error', ({ code, message }) => {
  if (classifyError(code) === 'fatal') {
    pageOperator({ slot: player.slotId, code, message });
  }
});

player.on('stats', (stats) => {
  if (stats.lastError?.code === ErrorCode.WS_FLV_HTTP_403) {
    rotateTenantCredentials();
  }
});
```

---

## 状态机

管线在每次状态转换时统一发出权威的 `state` 事件，Player 把它镜像到 `state` / `status`
事件并维护 `SlotStats.status`。

```text
       idle ──► connecting ──► buffering ──► playing
                          ╲         ╲          │
                           ╲         ╲         │
                            ╲         ╲        ▼
                             ▼         ▼   reconnecting
                           error    frozen      │
                              ▲                 │
                              └──── playing ◄───┘
                                    (已恢复)
```

| 状态 | 含义 | 是否携带 `lastError` |
| --- | --- | --- |
| `idle` | 已绑定但尚未启动。 | 否 |
| `connecting` | 正在建立连接或信令握手。 | 否 |
| `buffering` | 连接成功，尚未解码出第一帧。 | 否 |
| `playing` | 已解码至少一帧。 | 否（成功后被清空） |
| `reconnecting` | 连接已断开，退避 + 抖动已就位。 | 是 |
| `paused` | 用户调用 `pause()` / `destroy()` 之外的暂停。 | 否 |
| `frozen` | heartbeat 触发 `no-signal` 后由管线复检切换过来。 | 通常是 |
| `error` | 致命错误，恢复已耗尽。 | 是（fatal） |
| `no-signal` | heartbeat 在 `playing` 后未在 `timeout` 时间内收到新帧。 | 偶尔 |

UI 侧只需订阅一次 `player.on('state', …)`，避免再从 `buffering` / `playing` 手工推导。

---

## WebRTC + WS-FLV 回退

`WebRtcRendererPipeline` 直接基于 `RTCPeerConnection` 完成 SDP/ICE 握手。当浏览器无法接收
HEVC，或所有 ICE 重启都已耗尽时，管线会在 `SourceOptions.fallback` 上拉起一条
`MpegtsRendererPipeline`：

```ts
player.play({
  protocol: 'webrtc',
  url: 'webrtc://demo.zlm.example/index/api/webrtc?app=live&stream=cam01',
  signaling: 'zlm-sdk',
  preferredCodec: 'h265',
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  iceDisconnectGraceMs: 5000,
  maxIceRestartAttempts: 2,
  firstFrameTimeoutMs: 8000,
  fallback: { protocol: 'ws-flv', url: 'wss://demo.zlm.example/live/cam01.flv' },
});
```

管线会自动：设置 HEVC 编码偏好、检测浏览器 HEVC 能力并 fallback、ICE restart 与抖动、
把信令端点的 HTTP 401/403 映射为 `WEBRTC_SIGNALING_AUTH_FAILED`（severity = `'fatal'`），
详见 [`src/renderer/WebRtcRendererPipeline.ts`](./src/renderer/WebRtcRendererPipeline.ts)。

---

## 重连错峰

Player 内置心跳 + 错峰重连。当大量 Player 实例同时重连时（例如上游服务器重启）：

```ts
const baseDelay = 2000 * Math.pow(2, attempts);
const jitter = slotIdJitterMs(player.slotId);  // 0..500 ms
const delay = baseDelay + jitter;
```

`slotIdJitterMs` 是对 `slotId` 字符串做 FNV-1a 32 位哈希——同一 slotId 永远得到同一个偏移，
因此多次重连之间抖动保持稳定。

抖动应用于以下三个调用点：

- `WebSocketFlvTransport.scheduleReconnect` — WS-FLV / HTTP-FLV。
- `WebRtcRendererPipeline.scheduleReconnectOrFail` — 非 HEVC 重连。
- `WebRtcRendererPipeline.restartIceOrFail` — ICE 重启的重试间隔。

---

## 从 0.2.x 升级

0.3.0 的主入口从静态类 `hqVideoPlayer` 迁移到实例化 `Player`。老 API 仍以 `@deprecated`
形式保留为 compat shim：

| 0.2.x | 0.3.0 推荐 |
| --- | --- |
| `hqVideoPlayer.configure(opts)` | `new Player({ ...opts })` |
| `hqVideoPlayer.bindVideoChannel(v, src, opt)` | `new Player({ container: v, source: src })` + `player.play()` |
| `hqVideoPlayer.bindCanvasChannel(c, src, opt)` | `new Player({ container: c, source: src })` + `player.play()` |
| `hqVideoPlayer.connect()` | 遍历 `players[]` 调 `player.play(src)` 或 `player.resume()` |
| `hqVideoPlayer.pause()` | 遍历 `players[]` 调 `player.pause()` |
| `hqVideoPlayer.clear()` | 遍历 `players[]` 调 `player.destroy()` |
| `hqVideoPlayer.create(opts)` | `new Player(opts)` |
| `slot.on('status', …)` | `player.on('state', …)`（同时也保留 `on('status')`） |
| `slot.on('error', …)` | `player.on('error', ({ code, message }) => …)` |
| `slot.getStats()` | `player.getStats()` |
| `slot.getPipeline().on('configured', …)` | `player.on('stats', …)`（已包含 backend） |

兼容 shim（`hqVideoPlayer` 静态类）将保留到 **0.4.0**，让存量代码有充足迁移窗口。0.4.0
之后会移除。

迁移步骤：

1. 把 `import { hqVideoPlayer } from 'hq-video-player'` 替换为 `import { Player } from 'hq-video-player'`。
2. 把 `bindVideoChannel(videoEl, source, opts)` 替换为 `new Player({ container, source, ...opts }).play()`。
3. 把 `slot.on('error', ...)` 替换为 `player.on('error', ({ code, message }) => ...)`。
4. 把 `slot.getStats()` 等老方法对应改为 `player.getStats()`。
5. UI 控制条 / 截图 / 录像 / 水印 等功能改由 Player 内置 UI 直接提供。

---

## 构建与发布

```bash
# 本地开发
npm install
npm run dev                 # http://localhost:5173  （完整 32 通道 demo）

# 类型检查 + 代码风格检查
npm run typecheck
npm run lint

# 打包库（产物输出到 dist/）
npm run build:package
```

发布流程：

```bash
# 1. 干跑，检查发布产物
npm run publish:dry-run

# 2. 升级版本号并发布到 npm
npm run publish:patch      # 0.3.0 → 0.3.1
npm run publish:minor      # 0.3.0 → 0.4.0
npm run publish:major      # 0.3.0 → 1.0.0

# 3. Beta 通道
npm run tag:beta
```

`prepublishOnly` 会自动执行 `lint → typecheck → build:package`，从机制上避免发布出
损坏的版本。

完整的发布流程（含预期的 `dist/` 布局、`.npmignore` 策略与 `npm view` 示例）见
[`PUBLISHING.md`](./PUBLISHING.md)。

---

## 路线图

- [ ] HTTP-FLV 传输（`fetch` + `ReadableStream`）。
- [ ] HLS 传输（HLS.js 适配）。
- [ ] WebTransport 传输。
- [x] AAC / G.711 音频解码与播放。
- [x] 直播音视频 PTS 同步。
- [ ] 长时间内存压力测试（24h × 32 通道）。
- [ ] 0.4.0：移除 `hqVideoPlayer` compat shim。
- [ ] 0.5.0：自适应码率 (ABR)、字幕轨道 (CEA-608/708)。
- [ ] 0.6.0：5+ 种皮肤主题、可自定义快捷键。

---

## License

[MIT](./LICENSE)
