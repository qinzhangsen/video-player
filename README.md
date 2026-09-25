# hq-video-player

> 32/64-channel monitor-wall-grade video player for the browser.
> jessibuca-style **instance-based `Player`** API + structured error codes +
> deterministic reconnect jitter + ZLMediaKit WebRTC + WS-FLV/MSE + WebCodecs/WASM
> fallback — every render backend behind one minimalist API.

[![npm](https://img.shields.io/npm/v/hq-video-player.svg)](https://www.npmjs.com/package/hq-video-player)
[![license](https://img.shields.io/npm/l/hq-video-player.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/hq-video-player.svg)](https://nodejs.org)

## Highlights

- **Single-channel instance `Player`** — `new Player({ container })` provides
  screenshot, record, watermark, fullscreen and keyboard controls with an
  independent lifecycle per instance.
- **Multi-protocol playback** — `ws-flv / http-flv / ws-h264 / ws-h265 / webrtc`
  from one API.
- **Raw WebSocket codec routes** — `ws-h264` and `ws-h265` carry H.264/H.265
  Annex-B elementary streams directly, without an FLV container. In `mse` /
  `auto` mode raw WebSocket bytes are passed through the shared transport worker
  to JMuxer, which handles Annex-B access units, fMP4 remuxing and MSE buffering.
  Because an elementary stream has no container timestamps, `source.frameRate`
  supplies the nominal frame rate (default: 25 fps). Each raw WebSocket message
  skips `source.rawPacketHeaderBytes` bytes before JMuxer (default: 28; use `0`
  when the message starts directly with an Annex-B start code).
- **Five render backends** — MSE (mpegts.js), WebCodecs HW/SW, FFmpeg-WASM,
  ZLMediaKit WebRTC.
- **Unified FLV demux/remux** — the project worker and the mpegts.js MSE route
  share the streaming FLV demuxer in `@hq-video/fmp4-remuxer`, so H.264/H.265,
  AAC and G.711 container parsing has one implementation. mpegts.js continues
  to own network IO, workers, SourceBuffer backpressure, cleanup and live-latency control.
- **Structured error codes** — every failure emits an `ErrorCode`
  (`WS_FLV_CONNECT_FAILED`, `WEBRTC_ICE_FAILED`, `WEBRTC_SIGNALING_AUTH_FAILED`, …)
  plus a severity level so alerts and auto-recovery can branch on intent, not
  regex.
- **Authoritative state machine** — pipelines emit `{ status, error }` events;
  `Player` mirrors them as a jessibuca-style `state` event; consumers subscribe
  once and never hand-roll transitions from media-element events.
- **Per-slot reconnect jitter** — when 32+ players reconnect at once, each
  slot's retry window is offset by an FNV-1a hash of its `slotId`, preventing
  thundering-herd reconnects.
- **ZLMediaKit WebRTC fallback** — H.265 receivers without WebRTC HEVC
  capability automatically fall back to WS-FLV + MSE.
- **Shared workers** — N `Player` instances share exactly **one** transport
  worker + one decoder worker. 64-channel walls do not spawn 64 workers.

## Table of contents

1. [Installation](#installation)
2. [Player quick start](#player-quick-start)
3. [Single-channel Player cookbook](#single-channel-player-cookbook)
   - [Screenshot](#screenshot)
   - [Record](#record)
   - [Rotate / scale](#rotate--scale)
   - [Watermark](#watermark)
   - [Mute / volume](#mute--volume)
   - [Fullscreen / keyboard shortcuts](#fullscreen--keyboard-shortcuts)
   - [WebRTC + auto-fallback](#webrtc--auto-fallback)
4. [Multi-channel wall (many Players)](#multi-channel-wall-many-players)
5. [Player configuration](#player-configuration)
6. [Player API & events](#player-api--events)
7. [Error codes](#error-codes)
8. [State machine](#state-machine)
9. [WebRTC + WS-FLV fallback](#webrtc--ws-flv-fallback)
10. [Reconnect staggering](#reconnect-staggering)
11. [Upgrading from 0.2.x](#upgrading-from-02x)
12. [Build and publish](#build-and-publish)
13. [Roadmap](#roadmap)

---

## Installation

```bash
npm install hq-video-player
```

The package depends on `mpegts.js` (^1.8.2) — declared as both `dependencies` and
`peerDependencies` so it is auto-installed but you can also pin a specific version.

The default export targets modern bundlers (ESM) and CommonJS consumers:

```ts
// ESM
import { Player } from 'hq-video-player';

// CommonJS
const { Player } = require('hq-video-player');
```

The player does not export a separate stylesheet. Video/canvas sizing and any
application controls remain the host application's responsibility.

---

## Player quick start

```ts
import { Player } from 'hq-video-player';

const player = new Player({
  container: '#app',
  isLive: true,
  useMSE: true,           // jessibuca-compat
  useWCS: true,
  decoderMode: 'auto',
  heartbeat: 2000,
  timeout: 5000,
});

player.play('wss://demo.zlm.example/live/cam01.flv');

player.on('play',  () => console.log('playing'));
player.on('error', ({ code, message }) => console.error(code, message));
player.on('stats', (stats) => console.log(stats.decoder?.fps ?? 0, 'fps'));
```

The instance owns playback, capture, recording, watermark and keyboard behavior.

---

## Single-channel Player cookbook

Each snippet is self-contained and can run standalone.

### Screenshot

```ts
const result = await player.screenshot('cam01');
// result: { blob, url, width, height, capturedAt }
```

`<video>` sources go through `ctx.drawImage(video)`; `<canvas>` sources go
through `canvas.toBlob('image/png')`. The Player picks the right path
regardless of the active backend.

### Record

```ts
player.startRecord('cam01');
// ... later ...
const handle = await player.stopRecord();
// handle: { blob, url, durationMs, bytesRecorded, suggestedFilename }
```

`MediaRecorder` produces webm (or mp4 on browsers that support it).
The returned result includes the final byte count and recording duration.

### Rotate / scale

```ts
player.setRotate(90);                  // 0 / 90 / 180 / 270
player.setRotate((player.getRotate() + 90) % 360);

player.setScale(1.5);                  // 1.0 = native; max 4.0
```

Both transforms are CSS-only; the underlying pipeline is untouched.

### Watermark

```ts
player.setWatermark({
  text: 'CAM-01 · lobby',
  fontSize: 14,
  color: 'rgba(255,255,255,0.7)',
  alpha: 0.7,
  posx: 0.02,
  posy: 0.96,
  intervalMs: 1000,                    // refresh every second
  textGenerator: () => `CAM-01 · ${new Date().toLocaleTimeString()}`,
});
player.clearWatermark();
```

`url` (image) overrides `text`; both can be set together.

### Mute / volume

```ts
player.mute();
player.unmute();
player.setVolume(0.5);
player.toggleMute();
```

Every change fires the `volume` event with `{ volume, muted }`.

### Fullscreen / keyboard shortcuts

```ts
await player.fullscreen();
await player.quitFullscreen();
player.isFullscreen();
```

The following keys are recognised:

| Key | Action |
| --- | --- |
| `space` | play / pause |
| `m` | mute / unmute |
| `f` | fullscreen toggle |
| `←` / `→` | volume -5% / +5% |
| `Esc` | exit fullscreen |

Keys only fire while the container has hover or focus; the page's global
shortcuts stay yours.

### WebRTC + auto-fallback

```ts
const player = new Player({
  container: '#webrtc-cam',
  useMSE: true, useWCS: true,
  decoderMode: 'auto',
});

player.play({
  protocol: 'webrtc',
  url: 'webrtc://demo.zlm.example/index/api/webrtc?app=live&stream=cam01',
  signaling: 'zlm-sdk',
  preferredCodec: 'h265',
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  firstFrameTimeoutMs: 8000,
  fallback: { protocol: 'ws-flv', url: 'wss://demo.zlm.example/live/cam01.flv' },
});

player.on('error', ({ code }) => {
  if (code === 'WEBRTC_HEVC_UNSUPPORTED') {
    // Browser can't receive HEVC over WebRTC; pipeline already switched to MSE.
  }
});
```

---

## Multi-channel wall (many Players)

N monitor channels = N independent `Player` instances. **All instances share
exactly one transport worker + one decoder worker** (served by
`TransportWorkerHub.instance()` / `DecoderWorkerHub.instance()`). 64
Players ≠ 64 workers.

```ts
import { Player } from 'hq-video-player';

const grid = document.getElementById('grid')!;
const urls = Array.from({ length: 32 }, (_, i) => `wss://.../cam${String(i).padStart(2, '0')}.flv`);

const players: Player[] = [];
const STEP = 4;
let i = 0;
const next = () => {
  if (i >= urls.length) return;
  for (let k = 0; k < STEP && i < urls.length; k++, i++) {
    const cell = document.createElement('div');
    cell.style.cssText = 'position:relative; width:100%; height:100%;';
    grid.appendChild(cell);
    const player = new Player({
      container: cell,
      source: { protocol: 'ws-flv', url: urls[i]!, autoReconnect: true },
      decoderBackend: 'mse',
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

The full stress demo (`/src/main.ts`) places 32 Players into an 8×4 grid and
runs `requestVideoFrameCallback` per-slot FPS plus a `PerformanceObserver`
long-task panel.

Notes:

- Active Player count per page is capped at `TransportWorkerHub.MAX_SLOTS = 64`
  (decoder hub is 36). The constructor throws when exceeded.
- Each Player has its own internal playback pipeline, while all instances share
  the same transport / decoder workers.
- Always call `destroy()` when a Player leaves the page; otherwise its
  heartbeat timer and keyboard listener keep running.

---

## Player configuration

See [PlayerOptions.ts](./src/core/PlayerOptions.ts) for the canonical type.
The fields below are grouped by category; jessibuca-compat fields and
package-specific extensions are listed together.

### Container / shape

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `container` | `string \| HTMLElement` | **(required)** | CSS selector or HTMLElement. |
| `width` / `height` | `number` | container size | Initial video window; falls back to `root.clientWidth`. |
| `fitMode` | `'contain' \| 'stretch'` | `'contain'` | Maps to MonitorSlot.setFitMode. |

### Protocol / backend

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `useMSE` | `boolean` | `true` | jessibuca-compat. Allows MSE backend. |
| `useWCS` | `boolean` | `true` | jessibuca-compat. Allows WebCodecs backend. |
| `decoderBackend` | `'mse' \| 'webrtc' \| 'webcodecs-hw' \| 'webcodecs-sw' \| 'wasm-ffmpeg' \| 'auto'` | below | Explicit override (highest priority). |
| `decoderMode` | `'auto' \| 'hardware' \| 'software'` | `'auto'` | WebCodecs only. |
| `wcsUseVideoRender` | `boolean` | `false` | WebCodecs output goes to `<video>` (jessibuca wcsUseVideoRender). |

Resolution: `decoderBackend` > `(useMSE, useWCS)` > `'auto'`.

- both `true` → `'auto'`: MSE → WebCodecs HW → WebCodecs SW → WASM.
- only `useMSE` → `'mse'`.
- only `useWCS` → `'webcodecs-hw'`.
- both `false` → `'wasm-ffmpeg'`.

### Media behaviour

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `source` | `SourceOptions \| string` | — | Initial stream; if `autoplay` is true, `play()` fires automatically. |
| `autoplay` | `boolean` | `false` | Most browsers block autoplay with audio; use `muted: true` too. |
| `isLive` | `boolean` | `true` | Configures the MSE backend for live playback. |
| `videoBuffer` | `number` | `0.2` | MSE live latency target (seconds). |
| `muted` | `boolean` | `true` | jessibuca default; sidesteps browser autoplay policies. |
| `volume` | `number` | `1` | 0..1. |

For audio over MSE, enable audio in `SourceOptions`; the workspace mpegts.js
fork detects AAC, PCMA and PCMU from the FLV audio tag automatically:

```ts
player.play({
  protocol: 'ws-flv',
  url: 'wss://example.com/live/camera.flv',
  receiveAudio: true,
});
```

This mode keeps a single FLV connection. AAC remains on the native MSE audio
track. For PCMA/PCMU, the local mpegts.js fork emits external audio packets
while remuxing only video; the shared decoder Worker uses Jessibuca's
FFmpeg-WASM and libswresample, then plays fixed 1024-sample PCM blocks through
the Jessibuca-compatible ScriptProcessor path. Playback is muted by default; unmuting should be initiated by a
user gesture.

The repository is a pnpm workspace. `packages/mpegts.js` contains the pinned
mpegts.js source fork, and the root player consumes it through `workspace:*`.
Vite bundles the fork source, including its inline workers, together with the
root player. There is no separate mpegts.js webpack build step.

### Heartbeat / timeout

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `heartbeat` | `number` | `2000` | Heartbeat interval (ms); `0` disables. |
| `timeout` | `number` | `5000` | Heartbeat timeout (ms); on expiry state changes to `no-signal`. |
| `rotate` | `number` | `0` | 0 / 90 / 180 / 270 (CSS transform). |
| `scale` | `number` | `1` | 1..4 zoom factor. |

### Capture / record

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `screenshot(name?)` | `Promise<PlayerScreenshotResult>` | — | Capture PNG of current frame. Returns `{ blob, url, width, height, capturedAt }`. |
| `startRecord(name?)` | `PlayerRecordHandle \| null` | — | Begin recording; returns handle. |
| `stopRecord()` | `Promise<PlayerRecordResult \| null>` | — | Stop and download. |

### Watermark

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `watermark` | `PlayerWatermarkOptions` | — | Initial watermark; can be updated via `setWatermark()`. |

### Misc

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `debug` | `boolean` | `false` | Log listener exceptions. |
| `zIndex` | `number` | `100` | Container `z-index`. |
| `decoder` | `{ decoderUrl?, wasmUrl? }` | — | Assets for `wasm-ffmpeg`. |

### Backend cheat-sheet

| `decoderBackend` | Pipeline self-manages transport? | Render target | Best for |
| --- | --- | --- | --- |
| `'mse'` (mpegts.js) | yes (`ownsTransport = true`) | `<video>` | Lowest CPU on Chromium/Firefox; native HEVC on capable browsers. |
| `'webrtc'` (ZLMediaKit) | yes | `<video>` | Lowest glass-to-glass latency (100–300 ms); needs HTTPS/localhost. |
| `'webcodecs-hw'` | no | `<canvas>` (or `<video>` via `wcsUseVideoRender`) | WebGL compositing; HW decode on Chromium/Firefox. |
| `'webcodecs-sw'` | no | `<canvas>` | Forced software decode. |
| `'wasm-ffmpeg'` | no | `<canvas>` | Last-resort software decode; needs `decoderUrl` / `wasmUrl`. |
| `'auto'` | — | — | MSE → WebCodecs HW → WebCodecs SW → WASM. |

---

## Player API & events

```ts
// Lifecycle
play(url: string | SourceOptions)
pause(): void
resume(): void
destroy(): void
isDestroyed(): boolean

// Video
fullscreen(): Promise<void>
quitFullscreen(): Promise<void>
isFullscreen(): boolean

// Capture
screenshot(name?: string): Promise<PlayerScreenshotResult | null>
startRecord(name?: string): PlayerRecordHandle | null
stopRecord(): Promise<PlayerRecordResult | null>

// Audio
setVolume(volume: number): void
getVolume(): number
mute(): void
unmute(): void
toggleMute(): void
isMuted(): boolean

// Transform
setRotate(deg: number): void
getRotate(): number
setScale(scale: number): void
getScale(): number

// Watermark
setWatermark(options: PlayerWatermarkOptions | null): void
clearWatermark(): void

// Status
getStatus(): SlotStatus
getStats(): SlotStats
getSource(): SourceOptions | null
getBackend(): RenderBackend

// Events (each returns an unsubscribe function)
on<E>(event: E, listener: PlayerEventListener<E>): () => void
off<E>(event: E, listener: PlayerEventListener<E>): void
```

### Events

| Event | Fires when | Payload |
| --- | --- | --- |
| `play` | `play()` | `void` |
| `pause` | `pause()` or paused state | `void` |
| `error` | Any `ErrorCode` | `{ code: ErrorCode, message, cause? }` |
| `stats` | Stats update (1–2 Hz) | `PlayerStatsPayload` (`SlotStats` + `currentSource`) |
| `timeUpdate` | A video frame is displayed | `{ rawFlvPtsMs, displayTimeMs, currentTime, ... }` |
| `rawFlvPts` | Each FLV video packet arrives | `{ rawFlvPtsMs }` (milliseconds) |
| `state` | State changes (jessibuca-style) | `SlotStatus` |
| `fullscreen` | Enter/exit fullscreen | `{ fullscreen }` |
| `volume` | volume/muted change | `{ volume, muted }` |
| `screenshot` | Capture complete | `{ blob, url, width, height, capturedAt }` |
| `recordStart` | Recording started | `{ suggestedFilename, active, bytesRecorded }` |
| `recordStop` | Recording stopped, blob ready | `{ blob, url, durationMs, bytesRecorded, suggestedFilename }` |
| `rotate` | `setRotate()` | `{ rotate }` |
| `scale` | `setScale()` | `{ scale }` |
| `timeout` | Heartbeat no-signal | `{ code: ErrorCode, message }` |
| `destroy` | `destroy()` | `void` |

`rawFlvPtsMs` is the most recently received ZLM FLV video packet PTS in milliseconds; it can lead the displayed frame and is `null` for non-FLV sources. `displayTimeMs` is the displayed frame's media timeline time in milliseconds (browser `mediaTime` for MSE), which may use a different origin. `getPlaybackTime()` returns the same snapshot. Use `rawFlvPts` to inspect every packet rather than sampling `timeUpdate` for discontinuities.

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

### Keyboard shortcuts

| Key | Default action |
| --- | --- |
| `space` | play / pause |
| `m` | mute / unmute |
| `f` | fullscreen toggle |
| `←` / `→` | volume -5% / +5% |
| `Esc` | exit fullscreen |

---

## Error codes

Every failure surfaced via `player.on('error', …)` carries a typed `ErrorCode`
value. The full list is exported from [`error-code.ts`](./src/shared/error-code.ts)
and re-exported as the `ErrorCode` const from the package root.

### Categories

| Prefix | Count | Source |
| --- | --- | --- |
| `WS_FLV_*` | 7 | `WebSocketFlvTransport` and `MpegtsRendererPipeline` (mpegts.js). |
| `WEBRTC_*` | 17 | `WebRtcRendererPipeline`, including signaling, ICE, fallback, recovery. |
| Generic | 4 | `TARGET_INVALID`, `PROTOCOL_UNSUPPORTED`, `MEDIA_SOURCE_UNSUPPORTED`, `PIPELINE_DISPOSED`. |

### Severity

`classifyError(code)` returns:

- `'fatal'` — never auto-retried. Examples: `WEBRTC_SIGNALING_AUTH_FAILED`,
  `WS_FLV_RECONNECT_EXHAUSTED`, `WEBRTC_RECONNECT_EXHAUSTED`,
  capability gaps (`WEBRTC_HEVC_UNSUPPORTED`, `MEDIA_SOURCE_UNSUPPORTED`).
- `'recoverable'` — pipeline retries automatically; alerts may still be useful.
- `'warning'` — degraded but not necessarily recoverable on its own
  (`WS_FLV_EOF_UNEXPECTED`, `WS_FLV_DECODE_ERROR`).

### Common patterns

```ts
import { ErrorCode, classifyError } from 'hq-video-player';

player.on('error', ({ code, message }) => {
  if (classifyError(code) === 'fatal') {
    pageOperator({ slot: player.slotId, code, message });
  }
});

```

---

## State machine

Pipelines emit a single authoritative `state` event on every transition. The
Player mirrors it as `state` and updates `SlotStats.status`.

```text
       idle ──► connecting ──► buffering ──► playing
                          ╲         ╲          │
                           ╲         ╲         │
                            ╲         ╲        ▼
                             ▼         ▼   reconnecting
                           error    frozen      │
                              ▲                 │
                              └──── playing ◄───┘
                                    (recovered)
```

| Status | Meaning | `lastError` present? |
| --- | --- | --- |
| `idle` | Bound, not started. | No |
| `connecting` | Open / signal handshake in progress. | No |
| `buffering` | Connection OK; first frame not yet decoded. | No |
| `playing` | At least one decoded frame. | No (cleared on success) |
| `reconnecting` | Lost connection; backoff + jitter armed. | Yes |
| `paused` | User paused. | No |
| `frozen` | Pipeline-detected frozen state. | Often |
| `error` | Fatal; pipeline exhausted recovery. | Yes (fatal) |
| `no-signal` | `playing` → no frame for `> timeout`. | Sometimes |

UI consumers should subscribe once to `player.on('state', …)` and avoid
hand-rolling transitions from `buffering` / `playing`.

---

## WebRTC + WS-FLV fallback

`WebRtcRendererPipeline` runs the SDP / ICE handshake directly against a
`RTCPeerConnection`. When the browser cannot receive HEVC, or all ICE restart
attempts are exhausted, the pipeline spins up an `MpegtsRendererPipeline`
against a `SourceOptions.fallback` URL:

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

The pipeline automatically:

- Sets HEVC codec preferences when `preferredCodec: 'h265'`.
- Detects browser HEVC capability and falls back to MSE if `preferredCodec === 'h265'`
  and the browser does not advertise HEVC support.
- Performs up to `maxIceRestartAttempts` ICE restarts (each jittered by `slotId`).
- Emits `state: reconnecting` between attempts and `state: error` when recovery is
  exhausted (or `state: reconnecting → playing` when the fallback succeeds).
- Maps HTTP 401/403 from the signaling endpoint to `WEBRTC_SIGNALING_AUTH_FAILED`
  (severity = `'fatal'`) so operators can route the alert to the auth subsystem.

---

## Reconnect staggering

When many Players reconnect at once (e.g. an upstream server restart), naive
exponential backoff would synchronise every retry, recreating the storm:

```ts
import { slotIdJitterMs } from 'hq-video-player';

const baseDelay = 2000 * Math.pow(2, attempts);
const jitter = slotIdJitterMs(player.slotId);  // 0..500 ms
const delay = baseDelay + jitter;
```

`slotIdJitterMs` is FNV-1a 32-bit over the slotId string — same slotId always
yields the same offset, so retries remain stable across reconnects.

Applied at three call sites:

- `WebSocketFlvTransport.scheduleReconnect` — for WS-FLV / HTTP-FLV.
- `WebRtcRendererPipeline.scheduleReconnectOrFail` — for non-HEVC reconnects.
- `WebRtcRendererPipeline.restartIceOrFail` — for ICE-restart retry timing.

---

## Upgrading from 0.2.x

0.3.0 moved the public API from static-class `hqVideoPlayer` to instance-based
`Player`. The old static API compatibility shim has now been removed; use the
table below to migrate existing integrations.

| 0.2.x | 0.3.0 |
| --- | --- |
| `hqVideoPlayer.configure(opts)` | `new Player({ ...opts })` |
| `hqVideoPlayer.bindVideoChannel(video, src, opt)` | `new Player({ container, source })` + `player.play()` |
| `hqVideoPlayer.bindCanvasChannel(canvas, src, opt)` | `new Player({ container, source })` + `player.play()` |
| `hqVideoPlayer.connect()` | iterate `players[]` → `player.play(src)` / `player.resume()` |
| `hqVideoPlayer.pause()` | iterate `players[]` → `player.pause()` |
| `hqVideoPlayer.clear()` | iterate `players[]` → `player.destroy()` |
| `hqVideoPlayer.create(opts)` | `new Player(opts)` |
| `slot.on('status', …)` | `player.on('state', …)` |
| `slot.on('error', …)` | `player.on('error', ({ code, message }) => …)` |
| `slot.getStats()` | `player.getStats()` |
| `slot.getPipeline().on('configured', …)` | `player.on('stats', …)` already carries backend |

Migration steps:

1. Replace `import { hqVideoPlayer } from 'hq-video-player'` with `import { Player } from 'hq-video-player'`.
2. Replace `bindVideoChannel(videoEl, source, opts)` with `new Player({ container, source, ...opts }).play()`.
3. Replace `slot.on('error', err => …)` with `player.on('error', ({ code, message }) => …)`.
4. Replace `slot.getStats()`, `slot.getPipeline()`, etc. with `player.getStats()` / `player.getBackend()`.
5. Replace slot helpers with the corresponding screenshot, record and watermark methods on `Player`.

---

## Build and publish

```bash
# Local dev
npm install
npm run dev                 # http://localhost:5173  (full 32-channel demo)

# Type-check + lint
npm run typecheck
npm run lint

# Library build (emits dist/)
npm run build:package
```

To publish:

```bash
# 1. Dry-run to verify the package contents
npm run publish:dry-run

# 2. Cut a version and publish to npm
npm run publish:patch      # 0.3.0 → 0.3.1
npm run publish:minor      # 0.3.0 → 0.4.0
npm run publish:major      # 0.3.0 → 1.0.0

# 3. Beta channel
npm run tag:beta
```

`prepublishOnly` automatically runs `lint → typecheck → build:package`, so
shipping a broken build is hard.

See [`PUBLISHING.md`](./PUBLISHING.md) for the complete workflow, including the
expected `dist/` layout, .npmignore policy and `npm view` examples.

---

## Roadmap

- [ ] HTTP-FLV transport (`fetch` + `ReadableStream`).
- [ ] HLS transport (HLS.js adapter).
- [ ] WebTransport transport.
- [x] AAC / G.711 audio decode and playback.
- [x] Live A/V PTS synchronisation.
- [ ] Long-running memory tests (24h × 32 channels).
- [x] Remove the `hqVideoPlayer` compat shim.
- [ ] 0.5.0: ABR (adaptive bitrate), CEA-608/708 subtitles.
- [ ] 0.6.0: 5+ skin themes, customisable keyboard bindings.

---

## License

[MIT](./LICENSE)
