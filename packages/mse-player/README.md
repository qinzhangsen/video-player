# @hq-video/mse-player

Workspace MSE playback engine for low-latency FLV streams.

The package owns network IO, worker orchestration, MediaSource/SourceBuffer,
buffer cleanup, seeking and live-latency control. Container demuxing and fMP4
remuxing are delegated to `@hq-video/fmp4-remuxer`.

```text
FLV input
  -> IO and worker orchestration
  -> @hq-video/fmp4-remuxer
  -> MediaSource / SourceBuffer
  -> HTMLVideoElement
```

This package is private to the workspace and is bundled into `hq-video-player`.
It is derived from mpegts.js 1.8.2 under Apache-2.0. See `UPSTREAM.md`,
`README.upstream.md` and `LICENSE` for upstream attribution and documentation.

Only FLV input is supported in this build; MPEG-TS/M2TS inputs fail explicitly.
The format probe lives in `src/core/transmuxing-controller.ts`. To restore
MPEG-TS later, add an optional demux adapter at the package boundary and register
its probe/setup there, then test both main-thread and dedicated-worker playback.
Keep the FLV entry free of TS parser imports so users do not pay for unused formats.
