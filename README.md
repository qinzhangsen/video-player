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
             │               └── VideoFrame ── MultiSlotRenderer Worker          ││
             │                                  (one OffscreenCanvas/WebGL2)     ││
             │                                                                  ││
             └── layout / DOM overlay / stats / events                           ││
                                                                                 ││
                                                              Transport+Demuxer ││
                                                              (H264/H265/AAC)   ││
                                                                                 ││
                                                              WebCodecs decoder  ││
                                                              (HW + SW fallback) ││
                                                                                 ││
                                                              <── VideoFrame ──── ┘│
                                                                                  │
                                                                                  ┘
```

## MonitorWall layout configuration

### npm usage

```bash
npm install hq-video-player
```

```ts
import { MonitorWall } from 'hq-video-player';
import 'hq-video-player/style.css';

const wall = new MonitorWall({
  container: '#monitor-wall',
  autoStart: false,
  fitMode: 'contain',        // default: preserve source aspect ratio
  decoder: {
    decoderUrl: '/assets/decoder.js',
    wasmUrl: '/assets/decoder.wasm',
  },
});

wall.bindChannels([
  {
    slotId: 'main',
    title: 'Main camera',
    source: { protocol: 'ws-flv', url: 'ws://example/live/main.flv' },
  },
]);
wall.connect();

// Switch at runtime without reconnecting channels:
wall.setFitMode('stretch'); // fill every slot, allowing distortion
wall.setFitMode('contain'); // restore source aspect ratio with letterboxing

// Vue: create in onMounted and call wall.destroy() in onBeforeUnmount.
// React: keep the instance in useRef and destroy it in useEffect cleanup.
```

When `container` is provided, the library creates and owns the shared canvas
inside it. Overlay DOM is intentionally not created or managed by the library:
the host application can render Vue/React/native controls from the `layout` and
`slotState` callbacks. `clear()` removes channels but keeps the renderer;
`destroy()` permanently releases workers, WebGL and owned canvas nodes.

The published library bundles the transport and decoder Workers inline. WASM
fallback assets still need to be served by your application; set `decoderUrl`
and `wasmUrl` to the public URLs where `decoder.js` and `decoder.wasm` are hosted.

Use `decoderMode: 'auto'` for camera compatibility. It prefers hardware
WebCodecs and falls back to FFmpeg-WASM when the browser rejects the stream's
exact codec configuration. Some cameras advertise non-standard AVC profile or
level bytes (for example `avc1.641093`); `decoderMode: 'hardware'` intentionally
fails for those streams instead of changing the codec metadata.

The multi-channel canvas uses one WebGL context. Configure the grid when creating `MonitorWall`; the calculated slot rectangles are emitted for external DOM overlays:

```ts
const wall = new MonitorWall({
  canvas,
  container: wallElement,
  layout: {
    preset: '4x3',                 // or '2x2', '4*3'
    gap: 8,                        // CSS pixels between slots
    borderRadius: 6,
    gridAutoFlow: 'row',           // 'column' is also supported
    // gridTemplateColumns: '1fr 2fr 1fr',
    // gridTemplateRows: 'repeat(3, 1fr)',
  },
  // top-level values remain available as shorthand:
  // gap: 8,
  // borderRadius: 6,
});

wall.bindChannels(channels);
wall.on('layout', (rects) => {
  // Position your Vue/React/native overlay nodes with rect.x/y/width/height.
});
wall.on('slotState', ({ slotId, state }) => {
  // Update labels, alarms and controls outside the player core.
});
```

`preset` accepts `columns x rows` (`4x3`, `2x2`, or `4*3`). CSS Grid-like track definitions support `fr`, `px`, `%`, and `repeat()`; unspecified tracks default to `1fr`. `borderRadius` is applied to the WebGL slot clip. Use `setFocusedSlot(slotId)` to make one slot fill the wall without reconnecting streams.

`fitMode` controls how each decoded frame is drawn inside its slot. The default
`'contain'` preserves the source aspect ratio and may leave black bars. Set it to
`'stretch'` to fill the complete slot rectangle. The same setting is used by the
shared WebGL canvas and the optional HTMLVideoElement renderer.

Texture upload uses two fixed pools in the same WebGL context:

- high: up to five 2560x1440 layers for focused/main cameras;
- wall: up to twenty-seven 1280x720 layers for ordinary wall cameras.

Set renderProfile to 'high', 'wall', or 'auto' (the default), and use
renderPriority to choose which channels win the five high-quality layers.
Calling setFocusedSlot() promotes that slot automatically:

```ts
wall.bindChannels([
  { slotId: 'main', renderProfile: 'high', renderPriority: 100, source: mainSource },
  { slotId: 'ch2', renderProfile: 'wall', source: source2 },
  { slotId: 'ch3', renderProfile: 'auto', renderPriority: 10, source: source3 },
]);
wall.setFocusedSlot('main');
```

If a wall-profile stream arrives at 2K, it is downscaled to the wall-pool
limit before upload; high-profile streams retain the high-pool resolution.

Uploads try TEXTURE_2D_ARRAY direct first, then per-slot TEXTURE_2D direct,
and finally a shared OffscreenCanvas staging surface. Canvas conversion is
therefore limited to browsers/drivers that reject direct VideoFrame uploads.

For an asymmetric layout (one large video in the first column and two stacked videos in the second), use named grid areas:

```ts
const wall = new MonitorWall({
  canvas, overlay, container: wallElement,
  layout: {
    gridTemplateAreas: ['"main sideTop"', '"main sideBottom"'],
    gridTemplateColumns: '1fr 1fr',
    gridTemplateRows: '1fr 1fr',
    gap: 8,
    borderRadius: 6,
  },
});

wall.bindChannels([
  { slotId: 'main', gridArea: 'main', source: mainSource },
  { slotId: 'ch2', gridArea: 'sideTop', source: sideTopSource },
  { slotId: 'ch3', gridArea: 'sideBottom', source: sideBottomSource },
]);
```

## Status

- [x] WS-FLV transport with reconnect / bitrate stats
- [x] FLV demuxer (H264/H265 video + AAC audio, sequence header + NALU packets)
- [x] WebCodecs decoder with automatic HW / SW selection
- [x] One OffscreenCanvas WebGL2 renderer for multiple slots (fixed texture pools + instanced draws); main-thread fallback for older browsers
- [x] Worker boundary (transport.worker + decoder.worker)
- [x] Slot stats, status panel
- [x] MonitorWall lifecycle API (`bindChannels`, `unbind`, `clear`, `pause`, `resume`, `destroy`)
- [x] CSS-Grid-like presets, named areas, gaps, rounded corners and focus mode
- [ ] HLS / WebRTC / HTTP-FLV transports
- [ ] Decoder session scheduler (prioritize the focused slot when hardware sessions are limited)
- [ ] Decoder worker pool (2–4 workers with slot hashing)
- [ ] Audio decode/playback and single-channel audio focus
- [ ] Audio/video synchronization
- [x] Fixed high/wall texture pools with priority promotion and upload fallback
- [ ] Frame ring buffer


## Jessibuca-compatible `<video>` rendering

The decoder worker outputs `VideoFrame` objects. A `VideoFrame` cannot be assigned directly to a `<video>` element, so the compatible bridge is:

```text
VideoFrame → MediaStreamTrackGenerator → MediaStream → video.srcObject
```

The project now exposes both rendering paths:

```ts
const video = document.querySelector('video')!;
const wall = new MonitorWall({ decoderMode: 'auto' });
wall.bindVideoChannel('ch1', video, {
  protocol: 'ws-flv',
  url: 'ws://127.0.0.1:8080/live/stream01.flv',
});
```

This is the same essential approach as Jessibuca's `useWCS + wcsUseVideoRender` path. It requires a browser that exposes `MediaStreamTrackGenerator` (currently mainly Chromium/WebCodecs). Keep the existing canvas/WebGL target as the fallback for browsers without this API.

The demo page has a **render target** selector:

- `canvas / WebGL`: existing WebGL renderer;
- `video / Jessibuca WCS`: generated-track renderer backed by an HTML `<video>` element.

The video renderer keeps only the newest pending frame to avoid accumulating latency, sets `muted`, `autoplay`, and `playsInline`, and closes consumed `VideoFrame` objects.
## Run

```bash
npm install
npm run dev          # http://localhost:5173
npm run typecheck    # tsc -b --noEmit
npm run build        # production build
```

## Dist demo

`demo.html` is a standalone integration example that imports the packaged
library from `./dist`. Run `npm run build:package`, start the dev server, and
open [http://localhost:5173/demo.html](http://localhost:5173/demo.html). It
covers main-left plus 4x4/6x4 matrix layouts, runtime gap/radius updates,
focus/fullscreen, alarms, worker/slot stats, and wall lifecycle methods.

## Renderer stress page

`stress.html` creates synthetic `VideoFrame` objects without opening any media
connection. It exercises 16, 25, and 32 slots through the one shared
OffscreenCanvas/WebGL2 renderer, exposes the frame handoff rate, and can test
WebGL context loss/recovery when the browser exposes `WEBGL_lose_context`. Run
`npm run dev` and open [http://localhost:5173/stress.html](http://localhost:5173/stress.html).

## Try it locally

The MVP needs a WS-FLV source. Easiest options:

1. **node-rtsp-rtmp-server + ffmpeg**: pipe a local RTSP / file to FLV over WS.
2. **media-server-go** (Joy4 / GB28181): many existing WS-FLV demos.
3. **nginx-rtmp + ws-flv module**: production-grade test source.

URL pattern (default): `ws://127.0.0.1:8080/live/stream01.flv`

## Layout

```
src/
├── core/                  MonitorWall + MonitorSlot + WorkerClients
├── transport/             Transport interface + WS-FLV impl + factory
├── demuxer/               IDemuxer + FLV impl
├── renderer/               shared texture-array renderer + OffscreenCanvas Worker proxy
├── decoder/               WebCodecs decoder (HW/SW auto-fallback)
├── codec/                 Annex-B / NALU / SPS parser / ADTS / codec-string
├── shared/                types + cross-thread message protocol
├── workers/               transport.worker.ts + decoder.worker.ts
└── ui/                    CSS (vanilla, no framework for now)
```
