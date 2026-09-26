# @hq-video/mse-player upstream origin

`@hq-video/mse-player` is based on mpegts.js 1.8.2 and retains the upstream
Apache-2.0 license and copyright notices. The package was renamed because its
workspace role is now MSE playback orchestration rather than MPEG-TS parsing.

Local changes are intentionally limited to:

- FLV SoundFormat 7/8 detection for G.711 A-law and mu-law;
- external audio config/data/reset events across both worker paths;
- original FLV video packet PTS events across both worker paths;
- video-only MP4 remuxing when G.711 is selected;
- a bounded startup queue and MSE-timeline timestamp normalization;
- Set-based logging configuration fan-out for 32/64-player monitor walls.
- optional `@hq-video/fmp4-remuxer` integration behind the
  `remuxerImplementation` configuration switch;
- unified FLV demuxing through `MpegtsFlvDemuxerAdapter`; the duplicated
  upstream FLV/AMF demux implementation has been removed.
- unified MPEG-TS demuxing through `MpegtsTsDemuxerAdapter`; the upstream TS,
  elementary stream and timed-metadata parsers now live in
  `@hq-video/fmp4-remuxer`.
- all maintained files under `src/` use TypeScript; generated browser bundles
  under `dist/` remain JavaScript.

Keep these changes isolated when rebasing onto a newer upstream release.
