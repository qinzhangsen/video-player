# Changelog

All notable changes to `hq-video-player` are documented in this file. The format
is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project adheres to [Semantic Versioning](https://semver.org/).

## [0.3.0] — 2026-09-10

### Added — instance-based `Player` API

The public API surface is reshaped around a jessibuca-compatible instance
class. Existing `hqVideoPlayer` static API stays alive as a compat shim.

- **`Player` class** (`src/core/Player.ts`) — instance-based, with the full
  jessibuca-shaped `play / pause / destroy / fullscreen / quitFullscreen /
  screenshot / startRecord / stopRecord / mute / unmute / setVolume /
  setRotate / setScale / setWatermark / clearWatermark` surface.
- **`PlayerOptions` / `PlayerEvents` / `PlayerEventsMap` types**
  (`src/core/PlayerOptions.ts` / `PlayerEvents.ts`) — jessibuca-compatible
  config (`useMSE / useWCS / useWebGPU / wcsUseVideoRender / isLive /
  videoBuffer / heartbeat / timeout / showBandwidth / rotate / loadingText /
  debug / decoder / keyboard / controls / watermark …`) plus package
  extensions (`fitMode / volume / muted / autoplay / showLogo / logoUrl /
  errorFormatter / controlAutoHideDelayMs / hasAudio …`).
- **`PlayerInternals`** (`src/core/PlayerInternals.ts`) — per-instance state:
  current source, volume / muted / rotate / scale, record chunks, watermark,
  heartbeat (frozen detection).
- **UI suite** (`src/ui/`):
  - `PlayerContainer` — auto-manages DOM (`<video>` / `<canvas>` / overlays /
    control bar / watermark layer), wraps root with `class="hq-player"`,
    handles ResizeObserver + fullscreen API + i18n.
  - `PlayerControlBar` — play / pause / mute / volume / screenshot / record /
    fullscreen buttons with hover auto-hide; optional rotate / scale /
    watermark / clearWatermark / destroy buttons.
  - `PlayerOverlays` — loading (`loadingText` + spinner), buffering
    (transparent spinner), error (`ErrorCode` + message + 重连按钮),
    no-signal overlays;互斥显示。
  - `PlayerScreenshot` — `<video>`/`<canvas>` 抽帧 → `Blob` → 自动下载。
  - `PlayerRecorder` — `MediaRecorder` over `video.captureStream()` 或
    `canvas.captureStream()`;优先 mp4,降级 webm。
  - `PlayerWatermark` — 文本 / 图片水印浮层,支持 `posx / posy / fontSize /
    color / alpha / intervalMs / textGenerator`。
  - `icons/player-svg.ts` — 全部 SVG 图标内联,无 CDN 依赖。
  - `i18n/player.ts` — zh-CN / en 双语文案;按 `navigator.language` 自动
    选择。
  - `styles/player.css` — 暗色皮肤、控制条布局、hover 显示、加载动画、error
    重连按钮、水印层。打包进 `dist/style.css`。
- **事件系统** — `player.on('play' | 'pause' | 'state' | 'status' | 'error' |
  'stats' | 'fullscreen' | 'volume' | 'screenshot' | 'recordStart' |
  'recordProgress' | 'recordStop' | 'watermark' | 'rotate' | 'scale' |
  'timeout' | 'destroy', listener)`;事件 payload 全部带 `ErrorCode`,与
  MonitorSlot 的 `lastError` 共用。
- **键盘快捷键** (`keyboard: true` 默认) — `space`(播放/暂停)、`m`(静音切换)、
  `f`(全屏切换)、`← / →`(音量 -5% / +5%)、`Esc`(退全屏)。绑定在容器
  上,不会抢全局。
- **`useWebGPU` 兼容字段** — jessibuca 命名,本包当前不区分 GPU/非 GPU
  探测,留作扩展位。

### Added — multi-instance correctness

- **TransportWorkerHub / DecoderWorkerHub 验证** — N 个 Player 实例
  共享同一个 transport worker + decoder worker。TransportHub 单例
  `MAX_SLOTS=64`,DecoderHub `MAX_SLOTS=36`;超限在 Player 构造时抛错。
- **Player.slotId** —— 形如 `hq-player-<seq>-<jitter-base36>`,确定性
  FNV-1a 哈希,32 路同时重连错峰。
- **`Player.destroy()` 必须显式调用** —— 由 Player 管理的 ResizeObserver、
  心跳定时器、keyboard listener、video/canvas 节点都需要 `destroy()`
  才被回收。源码注释里也提了"忘记调用会出现内存泄漏"。

### Changed

- `hqVideoPlayer` 静态类(0.2.x)保留为向后兼容 shim:
  - `hqVideoPlayer.create(opts)` 等价于 `new Player(opts)`(主入口迁
    移路径)。
  - `bindVideoChannel / bindCanvasChannel / connect / pause / resume /
    clear / setFitMode / configure / getSlot / getSlotIds / slotCount`
    仍然工作,但内部为每个绑定创建一个独立的 Player,旧 API 标记
    `@deprecated`,将于 0.4.0 移除。
- `package.json` `description`/`keywords` 不变;`exports`/`main`/`module`
  不变;CSS 出口现在承载 Player 全部 UI 样式。
- CSS 打包体增长约 +9.8 KB(原 `wall.css` 9.4 KB → 新 player.css + wall.css
  9.84 KB,vite 自动合并)。

### Unchanged (intentional non-frozen surfaces)

- `MonitorSlot` 行为不变 —— Player 持有单一 MonitorSlot 实例,所有事件经
  Player 镜像为 jessibuca 风格 `state/error/stats` 事件后对外分发。
- 5 种 RenderPipeline 实现、FlvDemuxer、WebRtcTransport、mpegts.js 集成均不
  变。
- ErrorCode 枚举、classifyError、slotIdJitterMs、TransportStats、DecoderStats
  等"基础设施"模块无接口改动。
- `npm publish:*`、`tsconfig.*` 与 `vite.lib.config.ts` 构建脚本不变。

### Documentation

- **`README.md` / `README.zh-CN.md` 重塑** —— 顶级目录改为「单路 Player
  快速上手 / 单路 Player 全功能示例 / 多路墙(多 Player 实例)/ Player
  配置项 / Player API & 事件」,并新增「从 0.2.x 升级」章节,列出
  `bindVideoChannel → new Player`、`slot.on(...) → player.on(...)` 的
  完整替换表。
- **`dist/index.d.ts` 等声明文件** 现在带 `Player / PlayerOptions /
  PlayerEvents / PlayerEventsMap / ...`,类型提示完整。

## [0.2.0] — 2026-09-10

### Added

- **Structured `ErrorCode` enum** (`src/shared/error-code.ts`): ~30 typed error
  codes across `WS_FLV_*`, `WEBRTC_*` and a small generic group, plus a
  `classifyError()` helper that maps codes to `fatal / recoverable / warning`.
  Replaces free-form error strings in all transport / pipeline / signaling
  paths.
- **Authoritative `state` event**: pipelines now emit a single `{ status,
  error? }` event on every transition. `MonitorSlot` mirrors it as
  `slot.on('status', …)` and stores the structured error in `stats.lastError`.
- **`SlotStatus` extended** with `'reconnecting'` and `'frozen'`, plus
  canonical `RenderStatus` re-export.
- **Deterministic per-slot reconnect jitter** (`src/shared/jitter.ts`): the new
  `slotIdJitterMs(slotId, max?)` helper produces an FNV-1a 32-bit hash → offset
  in `[0, max)` ms. Applied to `WebSocketFlvTransport.scheduleReconnect`,
  `WebRtcRendererPipeline.scheduleReconnectOrFail` and
  `WebRtcRendererPipeline.restartIceOrFail`, so 32+ simultaneous reconnects
  spread across the jitter window instead of triggering a thundering herd.
- **Signaling error classification**: 401/403 → `WEBRTC_SIGNALING_AUTH_FAILED`
  (severity = `fatal`); 404 / 5xx / network → `WEBRTC_SIGNALING_FAILED`; missing
  SDP → `WEBRTC_SIGNALING_BAD_SDP`.
- **Frozen-state watchdog** in `WebRtcRendererPipeline`: if the pipeline never
  reaches `playing` within `2 × firstFrameTimeoutMs`, surface `state: frozen`
  for distinct UI treatment.
- **`TransportErrorPayload`** replaces bare `Error` on `ITransportEvents.error`;
  callers branch on `code` instead of message parsing.
- **`lastError` field on `SlotStats`**: cleared on successful (re)connection so
  dashboards distinguish historical vs active failures.
- **npm publish workflow**: `prepublishOnly`, `publish:patch|minor|major`,
  `tag:beta`, `publish:dry-run` scripts; `.npmignore` lockdown; expanded
  `keywords`, `license`, `engines`, `peerDependencies` and `repository`
  metadata; full [`PUBLISHING.md`](./PUBLISHING.md) workflow documentation.
- **Stress-test UI updates**: `data-status="reconnecting"` border pulses;
  `data-code` attribute on the slot renders a small badge in the corner so
  operators can read the error code at a glance.

### Changed

- `WebSocketFlvTransport` constructor signature now `(url, slotId, opts)`
  (added `slotId` for jitter).
- `TransportFactory.create(opts, slotId)` — added required `slotId` arg.
- `WebRtcRendererPipeline` and `MpegtsRendererPipeline` now accept an
  optional `{ slotId }` constructor options object.
- `MonitorSlot` is no longer the source of truth for slot state — it reflects
  pipeline emissions via the new `state` event.
- `WasmRendererPipeline` and `WebCodecsRendererPipeline` `onError` bridges now
  map decoder free-form codes into `ErrorCode` and emit a `state: error`
  alongside the legacy `error` event.

### Removed

- Hard-coded string error codes in WS-FLV / WebRTC / mpegts pipelines (now
  replaced by the enum).
- Implicit `'connecting'` / `'reconnecting'` state inference from
  `buffering`/`playing` (replaced by the explicit `state` event).

## [0.1.0] — 2026-08-25

### Added

- Initial public release.
- MSE (mpegts.js) backend.
- WebCodecs HW / SW backends with HW auto-detection.
- FFmpeg-WASM backend.
- ZLMediaKit WebRTC backend with explicit WS-FLV/MSE fallback.
- FLV demuxer (H.264 / H.265 video + AAC audio).
- `MonitorWall` global registry + per-slot `MonitorSlot` orchestration.
- 32- and 64-channel stress demo.
