import TsDemuxer from '../demux/ts/ts-demuxer.js';

/**
 * MSE Player 沿用的 mpegts.js 兼容入口。
 *
 * TS 解析器已经归属本 package，但仍保留上游 BaseDemuxer 回调契约，
 * 因而旧 TransmuxingController、MSE、seek 和背压逻辑无需同步改写。
 */
export class MpegtsTsDemuxerAdapter extends TsDemuxer {}
