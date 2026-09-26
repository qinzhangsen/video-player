# @hq-video/mse-player

Workspace MSE playback engine for low-latency FLV and MPEG-TS streams.

The package owns network IO, worker orchestration, MediaSource/SourceBuffer,
buffer cleanup, seeking and live-latency control. Container demuxing and fMP4
remuxing are delegated to `@hq-video/fmp4-remuxer`.

```text
FLV / MPEG-TS input
  -> IO and worker orchestration
  -> @hq-video/fmp4-remuxer
  -> MediaSource / SourceBuffer
  -> HTMLVideoElement
```

This package is private to the workspace and is bundled into `hq-video-player`.
It is derived from mpegts.js 1.8.2 under Apache-2.0. See `UPSTREAM.md`,
`README.upstream.md` and `LICENSE` for upstream attribution and documentation.
