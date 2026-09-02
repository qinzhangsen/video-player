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
             │               └── WallRenderer (WebGL2 + YUV shader)             ││
             │                                                                  ││
             └── layout / stats / events (single-channel MVP)                   ││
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

The multi-channel canvas uses one WebGL context. Configure the grid when creating `MonitorWall`; the same slot rectangles drive WebGL and the DOM overlay layer:

```ts
const wall = new MonitorWall({
  canvas,
  overlay,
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
```

`preset` accepts `columns x rows` (`4x3`, `2x2`, or `4*3`). CSS Grid-like track definitions support `fr`, `px`, `%`, and `repeat()`; unspecified tracks default to `1fr`. `borderRadius` is applied to both the WebGL slot clip and its DOM overlay. Use `setFocusedSlot(slotId)` to make one slot fill the wall without reconnecting streams.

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

## Status (M1 MVP — single channel)

- [x] WS-FLV transport with reconnect / bitrate stats
- [x] FLV demuxer (H264/H265 video + AAC audio, sequence header + NALU packets)
- [x] WebCodecs decoder with automatic HW / SW selection
- [x] Single OffscreenCanvas WebGL2 renderer (I420 → RGB BT.601)
- [x] Worker boundary (transport.worker + decoder.worker)
- [x] Slot stats, status panel
- [ ] HLS / WebRTC / HTTP-FLV transports
- [ ] Multi-slot (1 OffscreenCanvas + instanced draw for 32 channels)
- [ ] Frame ring buffer / texture pool / priority scheduler
- [ ] WebGL instanced rendering for 32 slots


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
├── renderer/               WebGL2 YUV shader + WallRenderer (single channel)
├── decoder/               WebCodecs decoder (HW/SW auto-fallback)
├── codec/                 Annex-B / NALU / SPS parser / ADTS / codec-string
├── shared/                types + cross-thread message protocol
├── workers/               transport.worker.ts + decoder.worker.ts
└── ui/                    CSS (vanilla, no framework for now)
```
