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