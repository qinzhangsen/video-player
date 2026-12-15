# Changelog

All notable changes to `hq-video-player` are documented in this file. The format
is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `SourceOptions.signaling` now accepts a `WebRtcSignalingAdapter` in addition to
  `'zlm-sdk'` / `'whep'`, so the main `player.play()` WebRTC path can inject
  application-owned signaling. The contract moved to
  `src/shared/webrtc-signaling.ts` and is re-exported from the package root.
- `WebRtcDataChannelControlOptions` now accepts `label` / `protocol`, allowing
  devices with a different firmware contract to use the control channel. Defaults
  remain `hq-video-control` / `hq-video-control.v1`.
- `Player.pauseMedia()` / `resumeMedia()` pause the local video and heartbeat
  without tearing down the WebRTC PeerConnection or DataChannel; used by
  application-level DataChannel pause/resume.
- `Player.getActiveBackend()` and the `backendChange` event expose the effective
  render backend synchronously, including candidate commit/cancel, without
  waiting for the 1 Hz stats poll.
- `mse.enableStashBuffer` lets callers disable the IO stash and feed WebSocket
  messages straight into the demuxer when diagnosing bursts or stalls.

### Changed

- **(Breaking)** Removed the “slot” concept from the public API.
  `Player.slotId` is now `Player.playerId`; the exported types `SlotStats` /
  `SlotStatus` are now `PlayerStats` / `PlayerStatus`; and `slotIdJitterMs()`
  is now `jitterMs()`.
- **(Breaking)** Renamed the internal `MonitorSlot` class to `PlaybackEngine`
  and changed the worker message routing field from `slotId` to `playerId`.

- Renamed the workspace `mpegts.js` fork to `@hq-video/mse-player`, moved it to
  `packages/mse-player`, and renamed `MpegtsRendererPipeline` to
  `MseRendererPipeline` to reflect its MSE playback responsibilities.

### Removed

- Removed the fixed concurrency caps (`TransportWorkerHub.MAX_SLOTS = 64` and
  `DecoderWorkerHub.MAX_SLOTS = 36`); `Player` instances are now created on
  demand without a hard limit.
- Removed the deprecated `hqVideoPlayer` static compatibility API and its
  global player registry. Instantiate and manage `Player` objects directly.
- Removed unused wall-layout types, no-op options, duplicate events, stale
  telemetry fields and unsupported protocol declarations.
- Removed the nonexistent `style.css` package export and related documentation.

### Fixed

- Low-bitrate ws-flv live streams no longer stall periodically when
  `mse.liveSync` is enabled. The IO stash speed table previously clamped every
  rate below 32 KB/s to the same bucket, so a stream such as 12 fps / ~2 KB/s
  with a ~4 s GOP queued an entire GOP before dispatch and the playback-rate
  catch-up exhausted the buffer. The table now keeps the stash at roughly 1/8 s
  of media at low rates as well.

## [0.3.0] — 2026-09-10

### Added — instance-based `Player` API

The public API surface is reshaped around a jessibuca-compatible instance
class. Existing `hqVideoPlayer` static API stays alive as a compat shim.

- **`Player` class** (`src/core/Player.ts`) — instance-based, with the full
  jessibuca-shaped `play / pause / destroy / fullscreen / quitFullscreen /
  screenshot / startRecord / stopRecord / mute / unmute / setVolume /
  setRotate / setScale / setWatermark / clearWatermark` surface.
- **`PlayerOptions` / `PlayerEvents` / `PlayerEventsMap` types**
  (`src/core/PlayerOptions.ts` / `PlayerEvents.ts`) — instance configuration
  and typed lifecycle events.
- **`PlayerInternals`** (`src/core/PlayerInternals.ts`) — per-instance state:
  current source, volume / muted / rotate / scale, record chunks and heartbeat.
- **UI helpers** (`src/ui/`):
  - `PlayerContainer` — manages `<video>` / `<canvas>` DOM and fullscreen.
  - `PlayerScreenshot` — `<video>`/`<canvas>` 抽帧 → `Blob` → 自动下载。
  - `PlayerRecorder` — `MediaRecorder` over `video.captureStream()` 或
    `canvas.captureStream()`;优先 mp4,降级 webm。
- **事件系统** — `player.on('play' | 'pause' | 'state' | 'error' |
  'stats' | 'fullscreen' | 'volume' | 'screenshot' | 'recordStart' |
  'recordStop' | 'rotate' | 'scale' |
  'timeout' | 'destroy', listener)`;事件 payload 全部带 `ErrorCode`,与
  MonitorSlot 的 `lastError` 共用。
- **键盘快捷键** — `space`(播放/暂停)、`m`(静音切换)、
  `f`(全屏切换)、`← / →`(音量 -5% / +5%)、`Esc`(退全屏)。绑定在容器
  上,不会抢全局。

### Added — multi-instance correctness

- **TransportWorkerHub / DecoderWorkerHub 验证** — N 个 Player 实例
  共享同一个 transport worker + decoder worker。TransportHub 单例
  `MAX_SLOTS=64`,DecoderHub `MAX_SLOTS=36`;超限在 Player 构造时抛错。
- **Player.slotId** —— 形如 `hq-player-<seq>-<jitter-base36>`,确定性
  FNV-1a 哈希,32 路同时重连错峰。
- **`Player.destroy()` 必须显式调用** —— 由 Player 管理的心跳定时器、
  keyboard listener、video/canvas 节点都需要 `destroy()`
  才被回收。源码注释里也提了"忘记调用会出现内存泄漏"。

### Changed

- `hqVideoPlayer` 静态类(0.2.x)保留为向后兼容 shim:
  - `hqVideoPlayer.create(opts)` 等价于 `new Player(opts)`(主入口迁
    移路径)。
  - `bindVideoChannel / bindCanvasChannel / connect / pause / resume /
    clear / setFitMode / configure / getSlot / getSlotIds / slotCount`
    仍然工作,但内部为每个绑定创建一个独立的 Player,旧 API 标记
    `@deprecated`,将于 0.4.0 移除。

### Unchanged (intentional non-frozen surfaces)

- `MonitorSlot` 行为不变 —— Player 持有单一 MonitorSlot 实例,所有事件经
  Player 镜像为 jessibuca 风格 `state/error/stats` 事件后对外分发。
- 5 种 RenderPipeline 实现、FlvDemuxer、WebRtcTransport、MSE Player 集成均不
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
- `WebRtcRendererPipeline` and `MseRendererPipeline` now accept an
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
- MSE (`@hq-video/mse-player`) backend.
- WebCodecs HW / SW backends with HW auto-detection.
- FFmpeg-WASM backend.
- ZLMediaKit WebRTC backend with explicit WS-FLV/MSE fallback.
- FLV demuxer (H.264 / H.265 video + AAC audio).
- `MonitorWall` global registry + per-slot `MonitorSlot` orchestration.
- 32- and 64-channel stress demo.
