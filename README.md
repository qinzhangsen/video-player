# HQ Monitor Wall

32-channel monitor-wall-grade video player built on Vite + TypeScript.

## Architecture

```
main thread                         workers (Web Workers)
─────────────                       ────────────────────
MonitorWall ─┬─ MonitorSlot ─┬── TransportWorkerClient ── transport.worker.ts ──┐
             │               │   │                                                  │
             │               │   └── DecoderWorkerClient ─── decoder.worker.ts ──┐│
             │               │                                                  ││
             │               └── RenderPipeline (mse / webcodecs-hw / sw / wasm)││
             │                                                                       │
             │                                                                       │
             │                                                                       │
             │                                                                       │
             └── layout / DOM overlay / stats / events                           ││
                                                                                 ││
                                                              Transport+Demuxer ││
                                                              (H264/H265/AAC)   ││
                                                                                 ││
                                                              WebCodecs decoder  ││
                                                              (HW + SW fallback) ││
                                                                                 ││
                                                                                  ┘
```

### Pipeline dispatch

- **`mse`** — mpegts.js owns WS-FLV → fMP4 → MediaSource → `<video>`. The pipeline
  declares `ownsTransport = true`, so `MonitorSlot` does **not** create a
  `TransportWorkerClient` for it; `pipeline.load(source)` kicks off the player
  directly. Best for the lowest CPU cost and broadest H.265 compatibility on
  Chromium-based browsers.
- **`webcodecs-hw` / `webcodecs-sw`** — `VideoDecoder` runs in `decoder.worker.ts`,
  outputs `VideoFrame`, rendered onto a `<canvas>` via WebGL. Falls back to
  `captureStream → <video>` when `useVideoRender: true`.
- **`wasm-ffmpeg`** — FFmpeg-WASM in the same decoder worker; Y/U/V planes copied
  into a `VideoFrame` (format `'I420'`, no `format` on `copyTo`!) and uploaded to
  WebGL as three LUMINANCE textures.

## MonitorWall API

```ts
import { MonitorWall } from 'hq-video-player';
import 'hq-video-player/style.css';

MonitorWall.configure({
  capacity: 32,
  decoderBackend: 'auto',     // default backend for new bindings
  decoderMode: 'auto',
  fitMode: 'contain',
  autoStart: false,
});

const slot = MonitorWall.bindVideoChannel(videoEl, source, {
  slotId: 'slot-0',
  decoderBackend: 'mse',
});
const canvas = MonitorWall.bindCanvasChannel(canvasEl, source, {
  slotId: 'slot-3',
  decoderBackend: 'wasm-ffmpeg',
});

// ZLMediaKit WebRTC H.265 with explicit WS-FLV/MSE fallback
const lowLatencySource: SourceOptions = {
  protocol: 'webrtc',
  signaling: 'zlm-sdk',
  preferredCodec: 'h265',
  iceDisconnectGraceMs: 5000,
  maxIceRestartAttempts: 2,
  url: 'webrtc://zlm.example.com/index/api/webrtc?app=live&stream=cam01&type=play',
  fallback: {
    protocol: 'ws-flv',
    url: 'wss://zlm.example.com/live/cam01.flv',
  },
};
MonitorWall.bindVideoChannel(videoEl, lowLatencySource, { slotId: 'cam01' });

MonitorWall.connect();        // start every bound slot
MonitorWall.pause();          // close transports but keep the renderer
MonitorWall.resume();
MonitorWall.clear();          // remove every slot and release everything
MonitorWall.setFitMode('stretch');
```

`MonitorSlot` is also exposed as a building block for advanced use:

```ts
import { MonitorSlot } from 'hq-video-player';

const slot = new MonitorSlot({
  slotId: 'slot-1',
  canvas: myCanvas,                       // or video: myVideo
  source: { protocol: 'ws-flv', url: '...' },
  decoderBackend: 'webcodecs-hw',
  decoderMode: 'hardware',
  autoStart: true,
});
slot.on('stats', (stats) => console.log(stats));
```

## Pipeline selection

| `decoderBackend`     | When to use                                                                                | Render target                       |
| -------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------- |
| `'mse'`              | Live ws-flv / http-flv streams where the browser can do the heavy lifting natively.        | `HTMLVideoElement` (required)       |
| `'webrtc'`           | ZLMediaKit WebRTC native MediaStream; H.265 may explicitly fall back to WS-FLV/MSE.       | `HTMLVideoElement` (required)       |
| `'webcodecs-hw'`     | Default when you need precise frame control on Chromium/Firefox with hardware decoder.     | `HTMLCanvasElement` (or `<video>`)  |
| `'webcodecs-sw'`     | Forces software decode through `VideoDecoder` (driver-dependent fallback).                 | `HTMLCanvasElement` (or `<video>`)  |
| `'wasm-ffmpeg'`      | Last-resort software fallback. Requires `decoderUrl`/`wasmUrl` assets.                     | `HTMLCanvasElement`                 |
| `'auto'`             | Picks MSE → WebCodecs HW → WebCodecs SW → WASM, based on what the browser reports.         | target-appropriate                   |

For direct construction:

```ts
import { createRenderPipeline } from 'hq-video-player';

const pipeline = createRenderPipeline({
  slotId: 'channel-1',
  backend: 'auto',                 // or 'mse' | 'wasm-ffmpeg' | 'webcodecs-hw' | 'webcodecs-sw'
  target: { kind: 'canvas', canvas: myCanvas },
  decoderMode: 'auto',             // WebCodecs only: 'auto' | 'hardware' | 'software'
  useVideoRender: false,           // WebCodecs only: VideoFrame → MediaStream → <video>
});
```

## Status

- [x] WS-FLV transport with reconnect / bitrate stats
- [x] FLV demuxer (H264/H265 video + AAC audio, sequence header + NALU packets)
- [x] Four render pipelines (`mse`, `webcodecs-hw/sw`, `wasm-ffmpeg`)
- [x] mpegts.js backend for MSE (self-managed transport + fMP4 muxer)
- [x] WebCodecs decoder with automatic HW / SW selection
- [x] Worker boundary (transport.worker + decoder.worker)
- [x] Slot stats, status panel
- [x] MonitorWall lifecycle API (`bindVideoChannel`, `bindCanvasChannel`, `pause`, `resume`, `clear`)
- [x] NPM package build (`dist/index.js` + `dist/index.cjs` + `dist/types/index.d.ts`)
- [ ] HLS / HTTP-FLV / WebTransport transports
- [x] ZLMediaKit WebRTC H.264/H.265 native playback with explicit WS-FLV/MSE fallback
- [ ] Audio decode / playback
- [ ] Audio/video synchronization

## Run

```bash
npm install
npm run dev          # http://localhost:5173
npm run typecheck    # tsc -b --noEmit
npm run build        # production build
npm run lint         # eslint .
```

## Layout

```
src/
├── core/                  MonitorWall + MonitorSlot + WorkerClients
├── transport/             Transport interface + WS-FLV impl + WebRTC placeholder + factory
├── demuxer/               IDemuxer + FLV impl
├── renderer/              MSE (mpegts.js) / WebCodecs / WASM render pipelines
├── decoder/               WebCodecs decoder (HW/SW auto-fallback) + FFmpeg-WASM
├── codec/                 Annex-B / NALU / SPS / PPS / ADTS / codec-string
├── shared/                types + cross-thread message protocol
├── workers/               transport.worker.ts + decoder.worker.ts
└── ui/                    wall.css
```
