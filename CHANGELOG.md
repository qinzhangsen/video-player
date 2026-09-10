# Changelog

All notable changes to `hq-video-player` are documented in this file. The format
is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project adheres to [Semantic Versioning](https://semver.org/).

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
