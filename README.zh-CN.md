# hq-video-player（中文）

> 面向浏览器、可承载 32/64 通道的监控墙级视频播放器。
> 结构化错误码、确定性重连抖动、ZLMediaKit WebRTC + WS-FLV/MSE，
> WebCodecs / WASM 后备渲染 —— 全部封装在极简的 API 之下。

[![npm](https://img.shields.io/npm/v/hq-video-player.svg)](https://www.npmjs.com/package/hq-video-player)
[![license](https://img.shields.io/npm/l/hq-video-player.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/hq-video-player.svg)](https://nodejs.org)

[English version](./README.md)

## 主要特性

- **多协议播放** — 通过同一套 API 支持 `ws-flv / http-flv / ws-h264 / ws-h265 / webrtc`。
- **五种渲染后端** — MSE（mpegts.js）、WebCodecs 硬解 / 软解、FFmpeg-WASM、ZLMediaKit WebRTC。
- **结构化错误码** — 所有传输层 / 渲染管线失败都会被标记为 `ErrorCode` 枚举
  （如 `WS_FLV_HTTP_403`、`WEBRTC_ICE_FAILED`、`WEBRTC_SIGNALING_AUTH_FAILED` …）并附
  严重级别，使告警与自动恢复逻辑可以基于意图分支，而不是正则匹配。
- **权威状态机** — 渲染管线统一发出 `{ status, error }` 事件；消费者只需订阅一次，
  无需再手动从 `buffering` / `playing` 中推导转换逻辑。
- **每槽位错峰重连** — 当 32 路以上同时重连时，每个槽位的重试窗口会按其 `slotId` 的
  FNV-1a 哈希进行偏移，避免雪崩式并发重连。
- **ZLMediaKit WebRTC 回退** — 不具备 WebRTC HEVC 能力的 H.265 接收端会自动回退到
  WS-FLV + MSE。

## 目录

1. [安装](#安装)
2. [快速上手](#快速上手)
3. [示例大全](#示例大全)
   - [WS-FLV + TransportWorker](#ws-flv--transportworker-原生传输)
   - [MSE (mpegts.js) 低延迟直播](#mse-mpegtsjs-低延迟直播推荐)
   - [WebCodecs (HW / SW) Canvas 渲染](#webcodecs-hw--sw-canvas-渲染)
   - [WASM (FFmpeg) 软解兜底](#wasm-ffmpeg-软解兜底)
   - [WebRTC + MSE 自动回退](#webrtc--mse-自动回退)
   - [32 路监控墙压测](#32-路监控墙压测示例)
   - [低延迟配置对比](#低延迟配置对比)
   - [后端选择决策树](#后端选择决策树)
4. [配置项](#配置项)
5. [API 参考](#api-参考)
6. [错误码](#错误码)
7. [状态机](#状态机)
8. [WebRTC + WS-FLV 回退](#webrtc--ws-flv-回退)
9. [重连错峰](#重连错峰)
10. [构建与发布](#构建与发布)
11. [路线图](#路线图)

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
import { hqVideoPlayer } from 'hq-video-player';

// CommonJS
const { hqVideoPlayer } = require('hq-video-player');

// 默认样式表（ESM 下自动应用，CJS 下按需导入）
import 'hq-video-player/style.css';
```

打包好的 CSS 位于 `hq-video-player/style.css`，随 npm 包一起发布。

---

## 快速上手

```ts
import { hqVideoPlayer, ErrorCode } from 'hq-video-player';
import 'hq-video-player/style.css';

// 1. 可选的全局配置
hqVideoPlayer.configure({
  decoderBackend: 'auto',      // 'auto' | 'mse' | 'webrtc' | 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg'
  decoderMode: 'auto',
  fitMode: 'contain',
  autoStart: false,
});

// 2. 为每个通道绑定一个 <video> 元素
const videoEl = document.querySelector<HTMLVideoElement>('video#cam-01')!;
const slot = hqVideoPlayer.bindVideoChannel(videoEl, {
  protocol: 'ws-flv',
  url: 'wss://demo.zlm.example/live/cam01.flv',
  autoReconnect: true,
  maxReconnectAttempts: 5,
  reconnectDelayMs: 2000,
}, {
  slotId: 'cam-01',
  decoderBackend: 'mse',
});

// 3. 监听结构化的状态转换与错误
slot.on('status', (status) => console.log('state ->', status));
slot.on('error', (err) => {
  // err.message 形如 `[CODE] 描述`；请使用结构化的 lastError 进行分支判断
  const stats = slot.getStats();
  if (stats.lastError?.code === ErrorCode.WS_FLV_HTTP_403) {
    alertTenantOfAuthFailure();
  }
});

// 4. 启动所有已绑定的槽位
hqVideoPlayer.connect();
```

对于 Canvas 后端（WebCodecs / WASM）：

```ts
const canvasEl = document.querySelector<HTMLCanvasElement>('canvas#cam-02')!;
hqVideoPlayer.bindCanvasChannel(canvasEl, {
  protocol: 'ws-flv',
  url: 'wss://demo.zlm.example/live/cam02.flv',
}, {
  slotId: 'cam-02',
  decoderBackend: 'webcodecs-hw',
  decoderMode: 'hardware',
});
```

完整的压测示例（`/demo.html`）将 32 个槽位拼成 8×4 网格，配合
`requestVideoFrameCallback` 计算每路帧率，并附 `PerformanceObserver` 长任务面板。

---

## 示例大全

本节用 6 段可运行示例覆盖所有 5 种渲染后端 + 监控墙压测。每个示例都给出
**完整代码 + 低延迟配置 + 错误处理 + 适用场景**，可按需拷贝。

### WS-FLV + TransportWorker（原生传输）

WS-FLV 是 ZLMediaKit / SRS / nginx-rtmp 等流媒体服务器最常用的出流协议。本包
**未自带 WS-FLV 解复用**：当 `decoderBackend` 不是 `'mse'` 时，`MonitorSlot` 会自动
创建 `TransportWorkerClient`，由 worker 线程接收二进制帧、解出 `VideoConfig` / `VideoPacket`
并喂给下游管线。这意味着 WS-FLV 是**所有非 MSE 后端的统一传输层**——下面 WebCodecs
与 WASM 示例都基于这条路径。

```ts
import { hqVideoPlayer, ErrorCode } from 'hq-video-player';

// 1. 通道一：原生传输给 WebCodecs HW 硬解
const slot1 = hqVideoPlayer.bindVideoChannel(
  document.querySelector<HTMLVideoElement>('#cam01')!,
  {
    protocol: 'ws-flv',
    url: 'wss://demo.zlm.example/live/cam01.flv',

    // —— 重连 ——
    autoReconnect: true,
    maxReconnectAttempts: 5,         // 0 = 无限
    reconnectDelayMs: 2000,          // 基础退避；本包还会按 slotId 加 0~500ms 抖动
  },
  {
    slotId: 'cam-01',
    decoderBackend: 'webcodecs-hw',
  },
);

// 2. 监听 transport 错误（worker 上报的二进制错误）
slot1.on('error', (err) => {
  const stats = slot1.getStats();
  switch (stats.lastError?.code) {
    case ErrorCode.WS_FLV_HANDSHAKE_FAILED:
      // WebSocket 握手失败（URL 拼错 / TLS 证书异常）
      console.error('WS 握手失败，请检查 URL 与证书');
      break;
    case ErrorCode.WS_FLV_HTTP_403:
    case ErrorCode.WS_FLV_HTTP_404:
      // 鉴权 / 资源不存在 —— **致命**，永远不会再自动重连
      pageOperator({ slot: 'cam-01', code: stats.lastError!.code });
      break;
    case ErrorCode.WS_FLV_NETWORK_TIMEOUT:
      // 网络超时——自动退避重连中
      console.warn('网络超时，自动重连中...');
      break;
    case ErrorCode.WS_FLV_RECONNECT_EXHAUSTED:
      // 重试耗尽——降级到 WASM 软解兜底
      console.error('重连耗尽，准备切兜底');
      break;
  }
});
```

**低延迟配置要点**

- `binaryType = 'arraybuffer'` —— `WebSocketFlvTransport` 已硬编码，避免 `Blob` 转换
  增加一次内存拷贝与延迟。
- `reconnectDelayMs` 配 1000~3000ms 较合适；本包内置 `slotIdJitterMs(slotId)` 会再加
  0~500ms 的**确定性抖动**（同一 slotId 永远得到同一偏移），避免 32 路同时重连形成
  雪崩。
- 如果上游是 RTMP/HLS，需要先在 ZLMediaKit 配置 `http-flv`/`ws-flv` 出流。

**适用场景**

- 多协议统一接入的监控墙主路径。
- 与 MSE / WebCodecs / WASM 任一解码后端组合，是最灵活的栈。

---

### MSE (mpegts.js) 低延迟直播（推荐）

`decoderBackend: 'mse'` 会启用 `MpegtsRendererPipeline` —— 基于 mpegts.js 的完整
WS-FLV → fMP4 → MediaSource 管线。**管线自己管理传输**（`ownsTransport = true`），
因此 `MonitorSlot` 不会创建 `TransportWorkerClient`，所有事情在主线程 + mpegts.js
内部 Worker 中完成。

```ts
import { hqVideoPlayer } from 'hq-video-player';

// 单路：MSE 接管传输 + 解码 + 渲染（最简形态）
const video = document.querySelector<HTMLVideoElement>('#main')!;
const slot = hqVideoPlayer.bindVideoChannel(video, {
  protocol: 'ws-flv',
  url: 'wss://demo.zlm.example/live/main.flv',
  autoReconnect: true,
  maxReconnectAttempts: 5,
  reconnectDelayMs: 1500,
}, {
  slotId: 'main',
  decoderBackend: 'mse',         // 关键：触发 mpegts.js 管线
  decoderMode: 'auto',
  fitMode: 'contain',
});

// 必须显式 mute，否则浏览器会拦截自动播放
video.muted = true;

slot.on('status', (status) => {
  console.log(`[${slot.slotId}] status → ${status}`);
});
slot.on('error', (err) => {
  console.error(`[${slot.slotId}] error:`, err.message);
});

// 启动
hqVideoPlayer.connect();
```

**低延迟参数（mpegts.js Config 内部已配置好）**

| 参数 | 当前值 | 含义 |
| --- | --- | --- |
| `enableWorker` | `true` | FLV 解复用放 Worker，主线程几乎无开销。 |
| `enableWorkerForMSE` | `true` | `appendBuffer` 走 Worker，避免主线程 SourceBuffer 抖动。 |
| `enableStashBuffer` | `false` | 直播低延迟模式；不开抗网络抖动缓冲。 |
| `liveBufferLatencyChasing` | `true` | 自动追"目标延迟"。 |
| `liveBufferLatencyMinRemain` | `0.1` | 最小剩余缓冲 = **100ms**（越低延迟越激进）。 |
| `liveBufferLatencyMaxLatency` | `0.5` | 最大允许缓冲 = **500ms**，超过会主动丢旧帧。 |
| `autoCleanupSourceBuffer` | `true` | 自动清理旧 GOP，避免内存膨胀。 |
| `deferLoadAfterSourceOpen` | `true` | 等 `MediaSource` open 后再喂数据，避免 race。 |

> **延迟分布**：上述配置下端到端延迟稳定在 **300~700ms**（网络 50ms + 解码 50ms
> + SourceBuffer 余量 200~500ms）。如需更低延迟，可把 `liveBufferLatencyMaxLatency`
> 降到 `0.2`，但对网络抖动更敏感。

**H.265 能力探测**

```ts
import { isCodecSupportedByMSE, supportsWebRtcHevc } from 'hq-video-player';

// 上线前批量探测：浏览器到底能不能 MSE 直解 H.265
const h264 = isCodecSupportedByMSE({ codec: 'avc1.640028' }); // 1080p 高码率档
const h265 = isCodecSupportedByMSE({ codec: 'hvc1.1.6.L153.B0' });
const webrtcHevc = supportsWebRtcHevc();

console.table({ h264, h265, webrtcHevc });
// 老 Edge / 部分 Linux Chrome: h265=false → 自动回退到 WebCodecs/WASM
```

**适用场景**

- **首选**：H.264 / H.265 直播流，CPU 占用最低。
- 需要浏览器原生硬件解码 + GPU 合成（`<video>` 元素）。
- 64 路监控墙在 Chromium 上的事实标准。

---

### WebCodecs (HW / SW) Canvas 渲染

`decoderBackend: 'webcodecs-hw'` 或 `'webcodecs-sw'` 启用 `WebCodecsRendererPipeline`：
WebSocket-FLV 二进制帧 → worker 解复用 → `VideoDecoder`（硬件或软件） → `VideoFrame`
→ WebGL2 上传到 `<canvas>`。适合需要把画面**叠加到自定义 UI**、做水印 / OSD / 多图层
合成的场景。

```ts
import { hqVideoPlayer } from 'hq-video-player';

const canvas = document.querySelector<HTMLCanvasElement>('#cam02')!;
canvas.width = 1920;
canvas.height = 1080;

// —— 方式 A：canvas 渲染（默认） ——
const slot = hqVideoPlayer.bindCanvasChannel(canvas, {
  protocol: 'ws-flv',
  url: 'wss://demo.zlm.example/live/cam02.flv',
  autoReconnect: true,
  maxReconnectAttempts: 5,
  reconnectDelayMs: 2000,
}, {
  slotId: 'cam-02',
  decoderBackend: 'webcodecs-hw',   // 'hardware' | 'software' | 'auto'
  decoderMode: 'hardware',          // 强制 HW；'auto' 让 DecoderProbe 探测
  fitMode: 'contain',
});

// —— 方式 B：useVideoRender=true 时改用 <video> 元素 ——
// （jessibuca 兼容行为：offscreen canvas + captureStream 推给 <video>）
const video = document.querySelector<HTMLVideoElement>('#cam02-video')!;
const slotVideo = hqVideoPlayer.bindVideoChannel(video, source, {
  slotId: 'cam-02-video',
  decoderBackend: 'webcodecs-hw',
  decoderMode: 'auto',
  useVideoRender: true,             // 关键：把 VideoFrame 推给 <video>
});

// —— 拿到原始 VideoFrame 做二次处理（OSD / 人脸框 / 截图等）——
slot.on('frame', ({ frame, pts, duration }) => {
  // frame 是 WebCodecs VideoFrame，可直接：
  //   - ctx.drawImage(frame, ...)         画到另一个 canvas
  //   - frame.copyTo(buffer)             导出到内存
  //   - frame.displayWidth / displayHeight
  // 注意：frame.close() 由管线自动调用，**不要自己 close**
  drawOverlay(frame.displayWidth, frame.displayHeight, pts);
});
```

**HW / SW 选择策略**

```ts
import { chooseBackend, probeConfigSupport } from 'hq-video-player';

// 上线前一次性探测
const probe = await probeConfigSupport({
  protocol: 'ws-flv',
  url: 'wss://demo.zlm.example/live/cam02.flv',
});
console.log(probe);
// {
//   mseH264: true,
//   mseHevc: false,
//   webcodecsH264Hw: true,
//   webcodecsHevcHw: true,
//   webcodecsH264Sw: true,
//   webcodecsHevcSw: true,
//   wasmAvc: true,
//   wasmHevc: true,
// }

// 自动选择（与 configure({decoderBackend:'auto'}) 行为一致）
const backend = await chooseBackend({ codec: 'hvc1.1.6.L153.B0', preferCanvas: true });
console.log(backend);  // 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg' | 'mse'
```

**适用场景**

- H.265 流 + 老 Linux Chrome（无 MSE HEVC）→ WebCodecs 软解兜底。
- 需要在画面上叠加自定义 UI（车牌 / 人脸框 / OSD 时间戳）。
- 需要拿到 `VideoFrame` 做截图 / 抽帧 / 转码到其他地方。

---

### WASM (FFmpeg) 软解兜底

`decoderBackend: 'wasm-ffmpeg'` 启用 `WasmRendererPipeline`：FFmpeg.wasm 在
**DecoderWorker** 中做 H.264/H.265 软解，输出 I420 `VideoFrame`，再由 WebGL2 shader
上传到 `<canvas>`。这是最后的兜底——任何 GPU/驱动问题都不会卡住业务。

```ts
import { hqVideoPlayer } from 'hq-video-player';

// 1. WASM 软解——必须指定 decoderUrl / wasmUrl
hqVideoPlayer.configure({
  decoderBackend: 'wasm-ffmpeg',
  decoderAssets: {
    decoderUrl: '/static/ffmpeg/decoder.js',     // ffmpeg-core.js 入口
    wasmUrl: '/static/ffmpeg/ffmpeg-core.wasm',  // ffmpeg-core.wasm
  },
  autoStart: false,
});

// 2. 单路绑定（必须 canvas，WASM 不支持 <video> 目标）
const canvas = document.querySelector<HTMLCanvasElement>('#fallback')!;
const slot = hqVideoPlayer.bindCanvasChannel(canvas, {
  protocol: 'ws-flv',
  url: 'wss://demo.zlm.example/live/cam03.flv',
  autoReconnect: true,
  maxReconnectAttempts: 3,         // WASM 软解 CPU 重，重连保守一点
  reconnectDelayMs: 3000,
}, {
  slotId: 'cam-03-wasm',
  decoderBackend: 'wasm-ffmpeg',
  decoderAssets: {
    decoderUrl: '/static/ffmpeg/decoder.js',
    wasmUrl: '/static/ffmpeg/ffmpeg-core.wasm',
  },
});

// 3. 听 stats 监控 CPU 压力
setInterval(() => {
  const s = slot.getStats();
  console.log(`[${s.slotId}] fps=${s.decoder?.fps.toFixed(1)} dropped=${s.decoder?.dropped}`);
  if (s.decoder && s.decoder.fps < 10) {
    console.warn('WASM 软解 fps 偏低，建议降码率或切 HW');
  }
}, 5000);
```

**注意**

- **WASM 软解 CPU 重**：单路 1080p H.264 在中等笔记本上吃 ~25% 单核。32 路 WASM
  不可行，**仅作单路/双路兜底**。
- 必须提供 `decoderUrl` / `wasmUrl`，Worker 内部用 `importScripts` 加载。
- `WasmRendererPipeline` 只支持 `target.kind === 'canvas'`，`bindVideoChannel` 会抛
  错。canvas 大小由调用方决定（管线内部 `resize` 时同步 canvas.width/height）。

**适用场景**

- 1~4 路兜底（其他后端失败时降级到此）。
- 需要支持非常老的浏览器（无 WebCodecs）。
- H.265 流在不支持 HW 解码的环境下保证能播。

---

### WebRTC + MSE 自动回退

`decoderBackend: 'webrtc'` 启用 `WebRtcRendererPipeline`：浏览器原生 `RTCPeerConnection`
+ ZLMediaKit WHEP / ZLM SDK 信令。当 ICE 失败或浏览器不支持 HEVC 时，**自动回退到
MSE + WS-FLV**，业务侧无感。

```ts
import { hqVideoPlayer, supportsWebRtcHevc } from 'hq-video-player';

// 1. 检测浏览器是否支持 WebRTC HEVC（避免无谓握手）
const hevcOk = await supportsWebRtcHevc();
console.log('WebRTC HEVC supported:', hevcOk);

// 2. 一段配置搞定：WebRTC 优先，失败回退 MSE
const slot = hqVideoPlayer.bindVideoChannel(
  document.querySelector<HTMLVideoElement>('#webrtc-cam')!,
  {
    protocol: 'webrtc',
    url: 'webrtc://demo.zlm.example/index/api/webrtc?app=live&stream=cam01',
    roomId: 'cam01',

    // —— 信令 ——
    signaling: 'zlm-sdk',                  // ZLM 标准 POST /index/api/webrtc
    // signaling: 'whep',                  // 或 WHEP 草案（IETF）

    // —— 编码偏好 ——
    preferredCodec: hevcOk ? 'h265' : 'h264',

    // —— ICE ——
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      // { urls: 'turn:turn.example:3478', username: 'u', credential: 'p' },
    ],
    iceDisconnectGraceMs: 5000,            // ICE 断开到重启的软超时
    maxIceRestartAttempts: 2,              // 之后自动 fallback

    // —— 首帧超时 ——
    firstFrameTimeoutMs: 8000,

    // —— 鉴权透传 ——
    headers: {
      'Authorization': 'Bearer <token>',
    },

    // —— 关键：回退源 ——
    fallback: {
      protocol: 'ws-flv',
      url: 'wss://demo.zlm.example/live/cam01.flv',
    },
  },
  {
    slotId: 'webrtc-cam',
    decoderBackend: 'webrtc',              // 失败时自动切到 'mse'
  },
);

// 3. 监听 fallback 事件
const pipeline = slot.getPipeline();
pipeline.on('fallback', ({ from, to, code, message }) => {
  console.warn(`[${slot.slotId}] 后端切换: ${from} → ${to}, code=${code}, message=${message}`);
  // UI: 显示"低延迟模式已切换到兼容模式"
});

// 4. 听状态转换
slot.on('status', (status) => {
  // 'reconnecting' → ICE 正在重启；'playing' → 恢复；'frozen' → 首帧超时
  console.log(`[${slot.slotId}] state → ${status}`);
});
```

**低延迟配置要点**

- **不要给 WebRTC 加额外的缓冲**——浏览器原生 RTP jitter buffer 已经够用。
- `preferredCodec: 'h265'` 时若浏览器无 HEVC 能力，会跳过 WebRTC 直接走 fallback。
- `fallback` 必须为 `ws-flv` / `http-flv` / `https-flv`；其他协议不允许。
- 信令端点返回 401/403 → 映射为 `WEBRTC_SIGNALING_AUTH_FAILED`（致命，severity=`fatal`），
  **不会** 自动 fallback（鉴权问题回退也救不了）。

**适用场景**

- 端到端延迟最低（**100~300ms**）的实时视频。
- 需要与 ZLMediaKit 推流端互通。
- 主路 WebRTC + 兜底 WS-FLV，保证业务连续性。

---

### 32 路监控墙压测示例

完整代码见仓库根目录的 [`demo.html`](./demo.html)。核心逻辑摘要：

```ts
import { hqVideoPlayer } from 'hq-video-player';

hqVideoPlayer.configure({
  decoderBackend: 'auto',
  fitMode: 'contain',
  autoStart: false,
  decoderAssets: {
    decoderUrl: '/static/decoder.js',
    wasmUrl: '/static/decoder.wasm',
  },
});

// 拼 32 个 video + 批量绑定
const slots = Array.from({ length: 32 }, (_, i) => {
  const id = `cam-${String(i + 1).padStart(2, '0')}`;
  const el = document.querySelector<HTMLVideoElement>(`#${id}`)!;
  return hqVideoPlayer.bindVideoChannel(el, {
    protocol: 'ws-flv',
    url: `wss://demo.zlm.example/live/${id}.flv`,
    autoReconnect: true,
    maxReconnectAttempts: 5,
    reconnectDelayMs: 2000,
  }, { slotId: id });
});

// 一次启动所有 32 路（错峰抖动由本包内置）
hqVideoPlayer.connect();

// 性能面板：使用 requestVideoFrameCallback 统计每路实际渲染 fps
const stats = new Map<string, number>();
for (const slot of slots) {
  const video = slot.video!;
  video.requestVideoFrameCallback((_now, meta) => {
    const last = stats.get(slot.slotId) ?? meta.mediaTime;
    const fps = 1 / Math.max(0.001, meta.mediaTime - last);
    stats.set(slot.slotId, meta.mediaTime);
    // ...更新 UI
  });
}

// 长任务监控（DevTools PerformanceObserver）
const po = new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    if (e.duration > 50) console.warn(`long task ${e.duration.toFixed(0)}ms`, e);
  }
});
po.observe({ entryTypes: ['longtask'] });
```

---

### 低延迟配置对比

| 后端 | 端到端延迟 | CPU (单路 1080p) | 适用通道数 | 关键配置 |
| --- | --- | --- | --- | --- |
| **WebRTC** | **100~300ms** | 中（浏览器原生） | ≤32 | `preferredCodec`、`fallback` |
| **MSE (mpegts.js)** | 300~700ms | 低 | ≤64 | `liveBufferLatencyMaxLatency=0.5`（已内置） |
| **WebCodecs HW** | 300~500ms | 低 | ≤32 | `decoderMode:'hardware'`、`useVideoRender` |
| **WebCodecs SW** | 500~900ms | 中 | ≤16 | `decoderMode:'software'` |
| **WASM FFmpeg** | 800ms~2s | **高** | ≤4（兜底） | `decoderUrl`/`wasmUrl` |

**降低 MSE 延迟的极限手段**（已在内部默认配置）

```ts
// 想再激进一点：把 maxLatency 降到 0.2s，但风险是网络抖动下会"卡顿"
// 这只能通过 fork MpegtsRendererPipeline.ts 修改 config，无法运行时调整
```

---

### 后端选择决策树

```text
                        ┌─ 协议是 WebRTC？
                        │   └─► 'webrtc'（首选 + 必填 fallback）
                        │
                        ├─ 浏览器支持 MSE H.265？
                        │   ├─ 是 → 'mse'（最优，CPU 最低）
                        │   └─ 否 ↓
                        │
                        ├─ 浏览器支持 WebCodecs HW？
                        │   ├─ 是 → 'webcodecs-hw'（次优，GPU 上传）
                        │   └─ 否 ↓
                        │
                        ├─ 浏览器支持 WebCodecs SW？
                        │   ├─ 是 → 'webcodecs-sw'
                        │   └─ 否 ↓
                        │
                        └─► 'wasm-ffmpeg'（兜底，CPU 重，≤4 路）
```

`decoderBackend: 'auto'` 时本包按上述顺序自动尝试探测；如果你希望**强制某条路径**，
把 `'auto'` 改成具体值即可。

---

## 配置项

### `hqVideoPlayer.configure(opts)`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `decoderBackend` | `RenderBackend \| 'auto'` | `'auto'` | 新绑定的默认渲染后端。 |
| `decoderMode` | `DecoderMode` | `'auto'` | 仅 WebCodecs 生效。 |
| `fitMode` | `'contain' \| 'stretch'` | `'contain'` | 新绑定的默认适配模式。 |
| `autoStart` | `boolean` | `true` | `bindVideoChannel` 时是否自动启动。 |
| `decoderAssets` | `DecoderAssetOptions` | `{}` | `wasm-ffmpeg` 后端所需的 WASM 资源 URL。 |

### `SourceOptions`

```ts
interface SourceOptions {
  protocol: 'ws-flv' | 'ws-h264' | 'ws-h265' | 'http-flv' | 'hls' | 'webrtc' | 'webtransport';
  url: string;
  roomId?: string;
  iceServers?: RTCIceServer[];          // 仅 WebRTC
  autoReconnect?: boolean;               // 默认 true
  maxReconnectAttempts?: number;         // 默认 5（0 表示无限）
  reconnectDelayMs?: number;             // 默认 2000（每个槽位额外抖动最多 +500ms）
  signaling?: 'zlm-sdk' | 'whep';       // 仅 WebRTC
  preferredCodec?: 'h264' | 'h265';      // 仅 WebRTC
  fallback?: SourceOptions;              // 仅 WebRTC，必须为 ws-flv / http-flv / https-flv
  receiveAudio?: boolean;
  iceDisconnectGraceMs?: number;         // 默认 5000
  maxIceRestartAttempts?: number;        // 默认 2
  firstFrameTimeoutMs?: number;          // 默认 8000
  headers?: Record<string, string>;      // 透传给信令 fetch
}
```

### 渲染后端

| `decoderBackend` | 管线是否自带传输？ | 渲染目标 | 适用场景 |
| --- | --- | --- | --- |
| `'mse'`（mpegts.js） | 是（`ownsTransport = true`） | `HTMLVideoElement` | Chromium / Firefox 下 CPU 占用最低；具备能力的浏览器可原生解码 H.265。 |
| `'webrtc'`（ZLMediaKit） | 是 | `HTMLVideoElement` | 端到端延迟最低；需 HTTPS 或 localhost。 |
| `'webcodecs-hw'` | 否 | `HTMLCanvasElement`（或通过 `useVideoRender` 使用 `<video>`） | WebGL 合成；Chromium / Firefox 硬件解码。 |
| `'webcodecs-sw'` | 否 | `HTMLCanvasElement` | 强制软解。 |
| `'wasm-ffmpeg'` | 否 | `HTMLCanvasElement` | 兜底软解；需要 `decoderUrl` / `wasmUrl`。 |
| `'auto'` | n/a | 目标自适应 | MSE → WebCodecs HW → WebCodecs SW → WASM。 |

---

## API 参考

### `hqVideoPlayer`（静态类）

- `hqVideoPlayer.configure(opts)` — 设置新绑定的全局默认值。
- `hqVideoPlayer.bindVideoChannel(video, source, opts?)` → `MonitorSlot`。
- `hqVideoPlayer.bindCanvasChannel(canvas, source, opts?)` → `MonitorSlot`。
- `hqVideoPlayer.connect()` — 启动所有已绑定的槽位。
- `hqVideoPlayer.pause()` — 关闭传输层，保留渲染器。
- `hqVideoPlayer.resume()` — `connect` 的别名。
- `hqVideoPlayer.clear()` — 移除全部槽位并释放资源。
- `hqVideoPlayer.setFitMode(mode)` — 修改所有槽位的适配模式。
- `hqVideoPlayer.getSlotIds()` → `string[]`。
- `hqVideoPlayer.getSlot(slotId)` → `MonitorSlot | undefined`。

### `MonitorSlot`

```ts
new MonitorSlot({
  slotId: 'cam-01',
  video: myVideoElement,           // 或 canvas: myCanvasElement
  source: { protocol: 'ws-flv', url: '...' },
  decoderBackend: 'mse',           // 可选，覆盖全局配置
  decoderMode: 'auto',
  fitMode: 'contain',
  autoStart: false,
  decoderAssets: { decoderUrl, wasmUrl },
});

slot.on('status', (status) => { /* 'idle' | 'connecting' | 'buffering' | 'playing' | 'reconnecting' | 'paused' | 'frozen' | 'error' | 'no-signal' */ });
slot.on('stats',  (stats)  => { /* 见 SlotStats */ });
slot.on('error',  (err)    => { /* Error，message 形如 `[CODE] 描述`；结构化信息见 stats.lastError */ });
slot.on('videoConfig', (config) => { /* 解封装器上报的 VideoConfig */ });
slot.on('frame',  ({ frame, pts, duration }) => { /* Canvas 管线的裸 VideoFrame */ });

slot.start();
slot.pause();
slot.resume();
slot.destroy();

slot.getStats();        // SlotStats，内含 lastError
slot.getSource();       // SourceOptions 拷贝
slot.getPipeline();     // 底层 RenderPipeline（高级用法）
slot.getDecoderBackend();
slot.setFitMode(mode);
slot.resize({ w, h });
```

### `SlotStats`

```ts
interface SlotStats {
  slotId: string;
  status: SlotStatus;
  health: 'healthy' | 'warning' | 'critical';
  transport?: TransportStats;
  decoder?: DecoderStats;
  lastFramePts: number;
  lastFrameAt: number;
  lastError?: PipelineError;       // 在（重）连成功时被清空
}

interface PipelineError {
  code: ErrorCode;
  severity: 'warning' | 'recoverable' | 'fatal';
  message: string;
  detail?: unknown;
}
```

### 渲染管线事件

```ts
pipeline.on('state', ({ status, error }) => { /* 权威状态 */ });
pipeline.on('configured', ({ backend }) => {});
pipeline.on('playing', () => {});
pipeline.on('buffering', () => {});
pipeline.on('frame', ({ pts, duration }) => {});
pipeline.on('fallback', ({ from, to, code, message }) => {});   // 自管理管线的回退事件
pipeline.on('error', ({ code, severity, fatal, message, detail }) => {});
```

### 底层辅助

```ts
import {
  ErrorCode,
  classifyError,    // (code) => 'fatal' | 'recoverable' | 'warning'
  slotIdJitterMs,   // (slotId, max?) => 毫秒数；同一 slotId 总返回相同偏移
  supportsWebRtcHevc,
  isCodecSupportedByMSE,
  createRenderPipeline,
  autoChoose,
} from 'hq-video-player';
```

---

## 错误码

所有通过 `state.error`、`slot.stats.lastError` 或 `transport.error` 抛出的失败都携带
类型化的 `ErrorCode` 值。完整列表由 `error-code.ts` 导出，并作为 `ErrorCode` 常量从
包根再次导出。

### 分类

| 前缀 | 数量 | 来源 |
| --- | --- | --- |
| `WS_FLV_*` | 11 | `WebSocketFlvTransport` 与 `MpegtsRendererPipeline`（mpegts.js）。 |
| `WEBRTC_*` | 17 | `WebRtcRendererPipeline`，涵盖信令、ICE、回退、重连。 |
| 通用 | 4 | `TARGET_INVALID`、`PROTOCOL_UNSUPPORTED`、`MEDIA_SOURCE_UNSUPPORTED`、`PIPELINE_DISPOSED`。 |

### 严重性分类

`classifyError(code)` 返回以下三者之一：

- `'fatal'` — 永远不会自动重试。例如 `WS_FLV_HTTP_403`、`WS_FLV_HTTP_404`、
  `WEBRTC_SIGNALING_AUTH_FAILED`、`WEBRTC_RECONNECT_EXHAUSTED`、
  `WS_FLV_RECONNECT_EXHAUSTED`，以及能力缺失类（`WEBRTC_HEVC_UNSUPPORTED`、
  `MEDIA_SOURCE_UNSUPPORTED`）。
- `'recoverable'` — 管线会自动重试；告警仍可能有用。
- `'warning'` — 功能降级但不一定会自动恢复，例如 `WS_FLV_EOF_UNEXPECTED`、
  `WS_FLV_DECODE_ERROR`。

### 常见用法

```ts
import { ErrorCode, classifyError, type PipelineError } from 'hq-video-player';

slot.on('error', (err) => {
  const code = err.message.match(/^\[(\w+)\]/)?.[1] as ErrorCode | undefined;
  if (!code) return;
  if (classifyError(code) === 'fatal') {
    pageOperator({ slot: slot.slotId, code, message: err.message });
  }
});

// 或者直接使用 stats 中的结构化字段：
const stats = slot.getStats();
if (stats.lastError?.code === ErrorCode.WS_FLV_HTTP_403) {
  rotateTenantCredentials();
}
```

完整的发布流程见 [`PUBLISHING.md`](./PUBLISHING.md)，错误码的权威定义见
`src/shared/error-code.ts`。

---

## 状态机

管线在每次状态转换时统一发出权威的 `state` 事件。`SlotStats.status` 会同步镜像最新
状态。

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
| `playing` | 已解码至少一帧。 | 否（成功后会被清空） |
| `reconnecting` | 连接已断开，退避与抖动已就位。 | 是 |
| `paused` | 通过 `slot.pause()` / `hqVideoPlayer.pause()` 被用户暂停。 | 否 |
| `frozen` | 看门狗触发（首帧超时或数据空闲 > `firstFrameTimeoutMs × 2`）。 | 通常是 |
| `error` | 致命错误，恢复已耗尽。 | 是（fatal） |
| `no-signal` | `playing` 后超过 5 秒无帧。 | 偶尔 |

UI 侧只需订阅一次 `pipeline.on('state', …)`（或 `slot.on('status', …)`，即槽位级别的
镜像事件），避免再从 `buffering` / `playing` 手工推导状态转换。

---

## WebRTC + WS-FLV 回退

`WebRtcRendererPipeline` 直接基于 `RTCPeerConnection` 完成 SDP/ICE 握手。当浏览器
无法接收 HEVC，或所有 ICE 重启都已耗尽时，管线会在 `SourceOptions.fallback` 上拉起
一条 `MpegtsRendererPipeline`：

```ts
const source: SourceOptions = {
  protocol: 'webrtc',
  url: 'webrtc://demo.zlm.example/index/api/webrtc?app=live&stream=cam01',
  signaling: 'zlm-sdk',                 // 或 'whep'
  preferredCodec: 'h265',
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  iceDisconnectGraceMs: 5000,            // ICE 重启前的软超时
  maxIceRestartAttempts: 2,              // 之后自动回退
  firstFrameTimeoutMs: 8000,
  fallback: {
    protocol: 'ws-flv',                  // 必填：ws-flv / http-flv / https-flv
    url: 'wss://demo.zlm.example/live/cam01.flv',
  },
};
```

管线会自动完成：

- 当 `preferredCodec: 'h265'` 时设置 HEVC 编码偏好。
- 当浏览器未声明 HEVC 能力且 `preferredCodec === 'h265'` 时，自动回退到 MSE。
- 最多执行 `maxIceRestartAttempts` 次 ICE 重启（每次按 `slotId` 抖动）。
- 每次重试之间发出 `state: reconnecting`；恢复耗尽时发出 `state: error`；回退成功时
  发出 `state: reconnecting → playing`。
- 把信令端点的 HTTP 401/403 映射为 `WEBRTC_SIGNALING_AUTH_FAILED`（严重性为 `'fatal'`），
  方便运维将告警路由到鉴权子系统。

---

## 重连错峰

当大量通道同时重连时（例如上游服务器重启），朴素的指数退避会让所有重试时间对齐，
从而形成新的风暴。本包内置确定性的每槽位抖动助手：

```ts
import { slotIdJitterMs } from 'hq-video-player';

const baseDelay = 2000 * Math.pow(2, attempts);
const jitter = slotIdJitterMs(slot.slotId);  // 0..500 ms
const delay = baseDelay + jitter;
```

`slotIdJitterMs` 是对 slotId 字符串做 FNV-1a 32 位哈希——同一 slotId 永远得到同一个
偏移，因此多次重连之间抖动保持稳定。在默认边界（基础 2s × 重试次数、+500ms 抖动）下，
32 路同时重连的重试窗口会铺开到大约 2.0–2.5 s × 4 次重试 = 最多 10 s 的真实时间分布。

抖动应用于以下三个调用点：

- `WebSocketFlvTransport.scheduleReconnect` — WS-FLV / HTTP-FLV。
- `WebRtcRendererPipeline.scheduleReconnectOrFail` — 非 HEVC 重连。
- `WebRtcRendererPipeline.restartIceOrFail` — ICE 重启的重试间隔。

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
npm run publish:patch      # 0.2.0 → 0.2.1
npm run publish:minor      # 0.2.0 → 0.3.0
npm run publish:major      # 0.2.0 → 1.0.0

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
- [ ] 音频解码 / 播放。
- [ ] 音视频同步。
- [ ] 长时间内存压力测试（24h × 32 通道）。

---

## License

[MIT](./LICENSE)