# hq-video-player

> 32/64-channel monitor-wall-grade video player for the browser.
> Structured error codes, deterministic reconnect jitter, ZLMediaKit WebRTC + WS-FLV/MSE,
> WebCodecs / WASM fallback — all behind one minimalist API.

[![npm](https://img.shields.io/npm/v/hq-video-player.svg)](https://www.npmjs.com/package/hq-video-player)
[![license](https://img.shields.io/npm/l/hq-video-player.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/hq-video-player.svg)](https://nodejs.org)

## Highlights

- **Multi-protocol playback** — `ws-flv / http-flv / ws-h264 / ws-h265 / webrtc` from one API.
- **Five render backends** — MSE (mpegts.js), WebCodecs HW/SW, FFmpeg-WASM, ZLMediaKit WebRTC.
- **Structured error codes** — every transport / pipeline failure is tagged with an `ErrorCode`
  enum (`WS_FLV_HTTP_403`, `WEBRTC_ICE_FAILED`, `WEBRTC_SIGNALING_AUTH_FAILED`, …) plus a
  severity level so alerts and auto-recovery logic can branch on intent instead of regex.
- **Authoritative state machine** — pipelines emit `{ status, error }` events; consumers
  subscribe once and never hand-roll transitions from `buffering`/`playing`.
- **Per-slot reconnect jitter** — when 32+ channels reconnect at once, each slot's retry
  window is offset by an FNV-1a hash of its `slotId`, preventing thundering-herd reconnects.
- **ZLMediaKit WebRTC fallback** — H.265 receivers without WebRTC HEVC capability
  automatically fall back to WS-FLV + MSE.

## Table of contents

1. [Installation](#installation)
2. [Quick start](#quick-start)
3. [Configuration](#configuration)
4. [API reference](#api-reference)
5. [Error codes](#error-codes)
6. [State machine](#state-machine)
7. [WebRTC + WS-FLV fallback](#webrtc--ws-flv-fallback)
8. [Reconnect staggering](#reconnect-staggering)
9. [Build and publish](#build-and-publish)
10. [Roadmap](#roadmap)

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
import { hqVideoPlayer } from 'hq-video-player';

// CommonJS
const { hqVideoPlayer } = require('hq-video-player');

// Default stylesheet (auto-applied in ESM, optional in CJS)
import 'hq-video-player/style.css';
```

The bundled CSS lives at `hq-video-player/style.css` and ships with the package.

---

## Quick start

```ts
import { hqVideoPlayer, ErrorCode } from 'hq-video-player';
import 'hq-video-player/style.css';

// 1. Optional global configuration
hqVideoPlayer.configure({
  decoderBackend: 'auto',      // 'auto' | 'mse' | 'webrtc' | 'webcodecs-hw' | 'webcodecs-sw' | 'wasm-ffmpeg'
  decoderMode: 'auto',
  fitMode: 'contain',
  autoStart: false,
});

// 2. Bind one <video> per channel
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

// 3. Listen for structured state transitions and errors
slot.on('status', (status) => console.log('state ->', status));
slot.on('error', (err) => {
  // err.message is `[CODE] rest`; use the structured lastError for branching
  const stats = slot.getStats();
  if (stats.lastError?.code === ErrorCode.WS_FLV_HTTP_403) {
    alertTenantOfAuthFailure();
  }
});

// 4. Start every bound slot
hqVideoPlayer.connect();
```

For canvas backends (WebCodecs / WASM):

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

The full stress-test demo (`/demo.html`) wires 32 slots into an 8×4 grid with
`requestVideoFrameCallback` per-slot FPS and a `PerformanceObserver` long-task panel.

---

## Configuration

### `hqVideoPlayer.configure(opts)`

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `decoderBackend` | `RenderBackend \| 'auto'` | `'auto'` | Default for new bindings. |
| `decoderMode` | `DecoderMode` | `'auto'` | WebCodecs only. |
| `fitMode` | `'contain' \| 'stretch'` | `'contain'` | Default for new bindings. |
| `autoStart` | `boolean` | `true` | Auto-start on `bindVideoChannel`. |
| `decoderAssets` | `DecoderAssetOptions` | `{}` | WASM URLs for `wasm-ffmpeg`. |

### `SourceOptions`

```ts
interface SourceOptions {
  protocol: 'ws-flv' | 'ws-h264' | 'ws-h265' | 'http-flv' | 'hls' | 'webrtc' | 'webtransport';
  url: string;
  roomId?: string;
  iceServers?: RTCIceServer[];          // WebRTC only
  autoReconnect?: boolean;               // default true
  maxReconnectAttempts?: number;         // default 5 (0 = infinite)
  reconnectDelayMs?: number;             // default 2000 (per-slot jittered up to +500ms)
  signaling?: 'zlm-sdk' | 'whep';       // WebRTC only
  preferredCodec?: 'h264' | 'h265';      // WebRTC only
  fallback?: SourceOptions;              // WebRTC only; must be ws-flv / http-flv / https-flv
  receiveAudio?: boolean;
  iceDisconnectGraceMs?: number;         // default 5000
  maxIceRestartAttempts?: number;        // default 2
  firstFrameTimeoutMs?: number;          // default 8000
  headers?: Record<string, string>;      // forwarded to signaling fetch
}
```

### Render backends

| `decoderBackend` | Transport owned by pipeline? | Render target | Best for |
| --- | --- | --- | --- |
| `'mse'` (mpegts.js) | yes (`ownsTransport = true`) | `HTMLVideoElement` | Lowest CPU cost on Chromium/Firefox; native H.265 on capable browsers. |
| `'webrtc'` (ZLMediaKit) | yes | `HTMLVideoElement` | Lowest glass-to-glass latency; needs HTTPS / localhost. |
| `'webcodecs-hw'` | no | `HTMLCanvasElement` (or `<video>` via `useVideoRender`) | WebGL compositing; HW decode on Chromium / Firefox. |
| `'webcodecs-sw'` | no | `HTMLCanvasElement` | Forced software decode. |
| `'wasm-ffmpeg'` | no | `HTMLCanvasElement` | Last-resort software decode; needs `decoderUrl` / `wasmUrl`. |
| `'auto'` | n/a | target-appropriate | MSE → WebCodecs HW → WebCodecs SW → WASM. |

---

## API reference

### `hqVideoPlayer` (static)

- `hqVideoPlayer.configure(opts)` — global defaults for new bindings.
- `hqVideoPlayer.bindVideoChannel(video, source, opts?)` → `MonitorSlot`.
- `hqVideoPlayer.bindCanvasChannel(canvas, source, opts?)` → `MonitorSlot`.
- `hqVideoPlayer.connect()` — start every bound slot.
- `hqVideoPlayer.pause()` — close transports but keep renderers.
- `hqVideoPlayer.resume()` — alias for `connect`.
- `hqVideoPlayer.clear()` — remove every slot, release everything.
- `hqVideoPlayer.setFitMode(mode)` — change fit mode on every slot.
- `hqVideoPlayer.getSlotIds()` → `string[]`.
- `hqVideoPlayer.getSlot(slotId)` → `MonitorSlot | undefined`.

### `MonitorSlot`

```ts
new MonitorSlot({
  slotId: 'cam-01',
  video: myVideoElement,           // or canvas: myCanvasElement
  source: { protocol: 'ws-flv', url: '...' },
  decoderBackend: 'mse',           // optional, overrides global
  decoderMode: 'auto',
  fitMode: 'contain',
  autoStart: false,
  decoderAssets: { decoderUrl, wasmUrl },
});

slot.on('status', (status) => { /* 'idle' | 'connecting' | 'buffering' | 'playing' | 'reconnecting' | 'paused' | 'frozen' | 'error' | 'no-signal' */ });
slot.on('stats',  (stats)  => { /* see SlotStats */ });
slot.on('error',  (err)    => { /* Error with `[CODE] rest` message; structured info in stats.lastError */ });
slot.on('videoConfig', (config) => { /* VideoConfig from the demuxer */ });
slot.on('frame',  ({ frame, pts, duration }) => { /* raw VideoFrame (canvas pipelines) */ });

slot.start();
slot.pause();
slot.resume();
slot.destroy();

slot.getStats();        // SlotStats with lastError
slot.getSource();       // copy of SourceOptions
slot.getPipeline();     // underlying RenderPipeline (advanced)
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
  lastError?: PipelineError;       // cleared on successful (re)connection
}

interface PipelineError {
  code: ErrorCode;
  severity: 'warning' | 'recoverable' | 'fatal';
  message: string;
  detail?: unknown;
}
```

### Render pipeline events

```ts
pipeline.on('state', ({ status, error }) => { /* authoritative */ });
pipeline.on('configured', ({ backend }) => {});
pipeline.on('playing', () => {});
pipeline.on('buffering', () => {});
pipeline.on('frame', ({ pts, duration }) => {});
pipeline.on('fallback', ({ from, to, code, message }) => {});   // self-managed pipelines
pipeline.on('error', ({ code, severity, fatal, message, detail }) => {});
```

### Low-level helpers

```ts
import {
  ErrorCode,
  classifyError,    // (code) => 'fatal' | 'recoverable' | 'warning'
  slotIdJitterMs,   // (slotId, max?) => ms; deterministic per slotId
  supportsWebRtcHevc,
  isCodecSupportedByMSE,
  createRenderPipeline,
  autoChoose,
} from 'hq-video-player';
```

---

## Error codes

Every failure emitted through `state.error`, `slot.stats.lastError`, or
`transport.error` carries a typed `ErrorCode` value. The full list is exported
from `error-code.ts` and re-exported as the `ErrorCode` const from the package
root.

### Categories

| Prefix | Count | Source |
| --- | --- | --- |
| `WS_FLV_*` | 11 | `WebSocketFlvTransport` and `MpegtsRendererPipeline` (mpegts.js). |
| `WEBRTC_*` | 17 | `WebRtcRendererPipeline`, including signaling, ICE, fallback, recovery. |
| Generic | 4 | `TARGET_INVALID`, `PROTOCOL_UNSUPPORTED`, `MEDIA_SOURCE_UNSUPPORTED`, `PIPELINE_DISPOSED`. |

### Severity classification

`classifyError(code)` returns one of:

- `'fatal'` — never retry automatically. Examples: `WS_FLV_HTTP_403`,
  `WS_FLV_HTTP_404`, `WEBRTC_SIGNALING_AUTH_FAILED`, `WEBRTC_RECONNECT_EXHAUSTED`,
  `WS_FLV_RECONNECT_EXHAUSTED`, capability gaps (`WEBRTC_HEVC_UNSUPPORTED`,
  `MEDIA_SOURCE_UNSUPPORTED`).
- `'recoverable'` — the pipeline will retry on its own; alerts may still be useful.
- `'warning'` — degraded but not necessarily recoverable on its own (`WS_FLV_EOF_UNEXPECTED`,
  `WS_FLV_DECODE_ERROR`).

### Common patterns

```ts
import { ErrorCode, classifyError, type PipelineError } from 'hq-video-player';

slot.on('error', (err) => {
  const code = err.message.match(/^\[(\w+)\]/)?.[1] as ErrorCode | undefined;
  if (!code) return;
  if (classifyError(code) === 'fatal') {
    pageOperator({ slot: slot.slotId, code, message: err.message });
  }
});

// Or use the structured form via stats:
const stats = slot.getStats();
if (stats.lastError?.code === ErrorCode.WS_FLV_HTTP_403) {
  rotateTenantCredentials();
}
```

See [`PUBLISHING.md`](./PUBLISHING.md) for the complete release workflow and
`src/shared/error-code.ts` for the source of truth.

---

## State machine

Pipelines emit a single authoritative `state` event on every transition.
`SlotStats.status` mirrors the latest emission.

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
| `connecting` | Open/signal handshake in progress. | No |
| `buffering` | Connection OK; first frame not yet decoded. | No |
| `playing` | At least one decoded frame. | No (cleared on success) |
| `reconnecting` | Lost connection; backoff + jitter armed. | Yes |
| `paused` | User paused via `slot.pause()` / `hqVideoPlayer.pause()`. | No |
| `frozen` | Watchdog tripped (no first frame / no data for >`firstFrameTimeoutMs × 2`). | Often |
| `error` | Fatal; pipeline exhausted recovery. | Yes (fatal) |
| `no-signal` | `playing` → no frame for >5s. | Sometimes |

UI consumers should subscribe once to `pipeline.on('state', …)` (or
`slot.on('status', …)` which is the mirrored slot-level event) and avoid
hand-rolling transitions from `buffering`/`playing`.

---

## WebRTC + WS-FLV fallback

`WebRtcRendererPipeline` runs the SDP/ICE handshake directly against a
`RTCPeerConnection`. When the browser cannot receive HEVC, or all ICE restart
attempts are exhausted, the pipeline spins up an `MpegtsRendererPipeline`
against a `SourceOptions.fallback` URL:

```ts
const source: SourceOptions = {
  protocol: 'webrtc',
  url: 'webrtc://demo.zlm.example/index/api/webrtc?app=live&stream=cam01',
  signaling: 'zlm-sdk',                 // or 'whep'
  preferredCodec: 'h265',
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  iceDisconnectGraceMs: 5000,            // soft timeout before ICE restart
  maxIceRestartAttempts: 2,              // then automatic fallback
  firstFrameTimeoutMs: 8000,
  fallback: {
    protocol: 'ws-flv',                  // mandatory: ws-flv / http-flv / https-flv
    url: 'wss://demo.zlm.example/live/cam01.flv',
  },
};
```

The pipeline automatically:

- Sets HEVC codec preferences when `preferredCodec: 'h265'`.
- Detects browser HEVC capability and falls back to MSE if `preferredCodec === 'h265'`
  and the browser does not advertise HEVC support.
- Performs up to `maxIceRestartAttempts` ICE restarts (each jittered by `slotId`).
- Emits `state: reconnecting` between attempts and `state: error` when recovery
  is exhausted (or `state: reconnecting → playing` when the fallback succeeds).
- Maps HTTP 401/403 from the signaling endpoint to `WEBRTC_SIGNALING_AUTH_FAILED`
  (severity = `'fatal'`) so operators can route the alert to the auth subsystem.

---

## Reconnect staggering

When many channels reconnect at once (e.g. an upstream server restart), naive
exponential backoff would synchronize every retry, recreating the storm. The
package ships a deterministic per-slot jitter helper:

```ts
import { slotIdJitterMs } from 'hq-video-player';

const baseDelay = 2000 * Math.pow(2, attempts);
const jitter = slotIdJitterMs(slot.slotId);  // 0..500 ms
const delay = baseDelay + jitter;
```

`slotIdJitterMs` is FNV-1a 32-bit over the slotId string — same slotId always
yields the same offset, so retries remain stable across reconnects. With default
bounds (base 2s × attempt, +500ms jitter), 32 simultaneous channels spread their
retries across roughly 2.0–2.5 s × 4 attempts = up to 10 s wall-clock spread.

The jitter is applied at three call sites:

- `WebSocketFlvTransport.scheduleReconnect` — for WS-FLV / HTTP-FLV.
- `WebRtcRendererPipeline.scheduleReconnectOrFail` — for non-HEVC reconnects.
- `WebRtcRendererPipeline.restartIceOrFail` — for ICE-restart retry timing.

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
npm run publish:patch      # 0.2.0 → 0.2.1
npm run publish:minor      # 0.2.0 → 0.3.0
npm run publish:major      # 0.2.0 → 1.0.0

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
- [ ] Audio decode / playback.
- [ ] A/V sync.
- [ ] Long-running memory tests (24h × 32 channels).

---

## License

[MIT](./LICENSE)
