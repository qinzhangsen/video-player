// MSE（Media Source Extensions）渲染管线。
// 将 FLV 原始音视频包重新封装为 FLV 流，追加到 MediaSource 的 SourceBuffer，
// 由浏览器硬解码后通过 <video> 原生显示。适合长稳直播流，CPU 占用极低。
//
// 限制：
// - HEVC (H.265) 仅在 Windows+Chrome + kHEVCDecoderConfigurationRecord 支持。
// - Safari 不支持 video/x-flv，HEVC 支持取决于 Safari 版本。
// - 外部应监听 videoEl 事件（play/pause/ended/error）以获知播放状态。
//
// 数据流：
//   FlvDemuxer → MseRendererPipeline → MediaSource → <video>
//                (re-muxes NALUs to FLV tags)
import type { IDemuxer } from '../demuxer/IDemuxer';
import type { AudioPacket, VideoPacket } from '../shared/media';
import { RenderPipelineEmitter, type RenderPipelineOptions } from './types';

const CODEC_ID_AVC = 7;
const CODEC_ID_HEVC = 12;
const FRAME_TYPE_KEY = 1;
const FRAME_TYPE_INTER = 2;
const AAC_SAMPLE_RATE: Record<number, number> = { 0: 5512, 1: 11025, 2: 22050, 3: 44100 };
const AAC_CHANNELS: Record<number, number> = { 0: 1, 1: 2 };

/**
 * FLV 标签写入器：将 demuxer 的原始 NALU/AAC 片段重新组装为 FLV 视频/音频标签，
 * 追加到 MSE SourceBuffer，从而让浏览器完成 H.264/H.265/AAC 硬解码。
 */
export class MseRendererPipeline extends RenderPipelineEmitter {
  readonly mode = 'mse' as const;
  readonly needsExternalVideo = false;
  readonly isMseNative = true;

  private _videoEl!: HTMLVideoElement;
  private _autoPlay: boolean;
  private _muted: boolean;
  private _createMediaSource: () => MediaSource;
  private _mediaSource: MediaSource | null = null;
  private _url: string | null = null;
  private _videoBuffer: SourceBuffer | null = null;
  private _audioBuffer: SourceBuffer | null = null;
  private _pendingInit: { video?: VideoPacket; audio?: AudioPacket } = {};
  private _codecInited = false;
  private _videoCodec = 0; // 7=avc, 12=hevc
  private _audioCodec = 0;
  private _audioSampleRate = 44100;
  private _audioChannels = 2;
  private _audioConfigEmitted = false;
  private _videoConfigEmitted = false;
  private _started = false;
  private _destroyed = false;
  // MSE 追加缓冲，防止频繁 append 造成卡顿
  private _pendingVideoChunks: Uint8Array[] = [];
  private _pendingAudioChunks: Uint8Array[] = [];
  private _updateEndTimer = 0;

  constructor(options: RenderPipelineOptions = {}) {
    super();
    this._autoPlay = options.autoPlay ?? true;
    this._muted = options.muted ?? true;
    this._createMediaSource = options.createMediaSource ?? (() => new MediaSource());
    this._videoEl = options.video ?? document.createElement('video');
  }

  get videoEl(): HTMLVideoElement { return this._videoEl; }

  async init(demuxer: IDemuxer): Promise<void> {
    const cleanup = demuxer.on('videoConfig', (config) => {
      this.emit('videoConfig', config);
      this._videoConfigEmitted = true;
    });
    demuxer.on('audioConfig', (config) => {
      this.emit('audioConfig', config);
      this._audioConfigEmitted = true;
    });
    demuxer.on('videoPacket', (pkt) => this._onVideoPacket(pkt));
    demuxer.on('audioPacket', (pkt) => this._onAudioPacket(pkt));
    demuxer.on('error', (err) => this.emit('error', { code: 'DEMUX', message: err.message }));

    this._mediaSource = this._createMediaSource();
    await this._setupMediaSource(demuxer);
  }

  private async _setupMediaSource(demuxer: IDemuxer): Promise<void> {
    const ms = this._mediaSource!;
    // 等 open 事件才能 addSourceBuffer
    await new Promise<void>((resolve, reject) => {
      if (ms.readyState === 'open') { resolve(); return; }
      const onOpen = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('MediaSource open failed')); };
      const cleanup = () => { ms.removeEventListener('open', onOpen); ms.removeEventListener('error', onError); };
      ms.addEventListener('open', onOpen);
      ms.addEventListener('error', onError);
    });

    const videoMime = this._getVideoMimeType();
    if (videoMime && MediaSource.isTypeSupported(videoMime)) {
      this._videoBuffer = ms.addSourceBuffer(videoMime);
      this._videoBuffer.mode = 'segments';
      this._videoBuffer.addEventListener('updateend', () => this._flushPending());
    } else {
      this.emit('error', { code: 'MSE_VIDEO_NOT_SUPPORTED', message: `MIME ${videoMime ?? 'unknown'} not supported` });
    }

    const audioMime = 'audio/mp4;codecs=mp4a.40.2';
    if (MediaSource.isTypeSupported(audioMime)) {
      this._audioBuffer = ms.addSourceBuffer(audioMime);
      this._audioBuffer.mode = 'segments';
    }

    this._url = URL.createObjectURL(ms);
    this._videoEl.src = this._url;
    this._videoEl.muted = this._muted;
    this._videoEl.playsInline = true;
    this._videoEl.autoplay = false;

    this.emit('ready');
  }

  async start(): Promise<void> {
    if (this._started || this._destroyed) return;
    this._started = true;
    if (this._autoPlay) {
      try {
        await this._videoEl.play();
      } catch (err) {
        // Autoplay may be blocked; caller should handle user gesture.
        console.warn('[mse] autoplay blocked', err);
      }
    }
  }

  stop(): void {
    this._started = false;
    try { this._videoEl.pause(); } catch { /* ignore */ }
  }

  destroy(): void {
    this._destroyed = true;
    this.stop();
    if (this._url) {
      URL.revokeObjectURL(this._url);
      this._url = null;
    }
    this._mediaSource?.endOfStream();
    this._mediaSource = null;
    this._videoBuffer = null;
    this._audioBuffer = null;
    this._pendingVideoChunks = [];
    this._pendingAudioChunks = [];
    this._videoEl.src = '';
    this.emit('closed', undefined as any);
  }

  private _getVideoMimeType(): string | null {
    // 优先尝试 H.264（Chrome/Edge/Safari 均支持）
    if (MediaSource.isTypeSupported('video/x-flv;codecs=avc1.42E01E')) return 'video/x-flv;codecs=avc1.42E01E';
    if (MediaSource.isTypeSupported('video/x-flv;codecs=avc1.4D401F')) return 'video/x-flv;codecs=avc1.4D401F';
    if (MediaSource.isTypeSupported('video/x-flv;codecs=avc1.64001F')) return 'video/x-flv;codecs=avc1.64001F';
    if (MediaSource.isTypeSupported('video/x-flv')) return 'video/x-flv';
    // HEVC: Windows Chrome + kHEVCDecoderConfigurationRecord
    if (MediaSource.isTypeSupported('video/x-flv;codecs=hvc1.1.6.L93.B0')) return 'video/x-flv;codecs=hvc1.1.6.L93.B0';
    return null;
  }

  private _onVideoPacket(pkt: VideoPacket): void {
    if (this._destroyed) return;
    if (pkt.isConfig) {
      // sequence header: 等待 audio config 先汇合后再初始化 buffer
      this._pendingInit.video = pkt;
      this._tryFlushInit();
      return;
    }
    if (!this._codecInited) {
      // 数据包先到但尚未初始化: 丢弃，等待配置
      return;
    }
    const flvTag = this._buildVideoTag(pkt);
    this._enqueueVideo(flvTag);
  }

  private _onAudioPacket(pkt: AudioPacket): void {
    if (this._destroyed) return;
    if (pkt.isConfig) {
      this._pendingInit.audio = pkt;
      this._tryFlushInit();
      return;
    }
    if (!this._codecInited) return;
    const flvTag = this._buildAudioTag(pkt);
    this._enqueueAudio(flvTag);
  }

  private _tryFlushInit(): void {
    const { video, audio } = this._pendingInit;
    if (!video || !this._videoBuffer) return;

    // MSE SourceBuffer 已创建（init 时 open），将 sequence header 作为第一个 FLV tag 追加
    if (video.isConfig) {
      const tag = this._buildVideoTag(video);
      this._enqueueVideo(tag);
    }
    if (audio?.isConfig && this._audioBuffer) {
      const tag = this._buildAudioTag(audio);
      this._enqueueAudio(tag);
    }
    this._codecInited = true;
    this._pendingInit = {};
  }

  // FLV tag 结构（11 字节 header）：
  //   TagType(1) + DataSize(3) + Timestamp(3) + StreamId(3)
  private _buildVideoTag(pkt: VideoPacket): Uint8Array {
    const codecId = pkt.codec === 'avc' ? CODEC_ID_AVC : CODEC_ID_HEVC;
    const frameType = pkt.isKeyFrame ? FRAME_TYPE_KEY : FRAME_TYPE_INTER;
    // AVC: packet_type(1) + composition_time(3) + NALUs
    // NALU 已由 demuxer 输出为 AVCC 长度前缀格式，直接追加
    const avcData = new Uint8Array(4 + pkt.data.byteLength);
    avcData[0] = 1; // AVC NALU
    avcData[1] = (pkt.cts >> 16) & 0xff;
    avcData[2] = (pkt.cts >> 8) & 0xff;
    avcData[3] = pkt.cts & 0xff;
    avcData.set(new Uint8Array(pkt.data), 4);

    const bodyLen = 1 + avcData.byteLength; // AVCRecordType + data
    const tagLen = 11 + bodyLen + 4; // header + body + prevTagSize
    const tag = new Uint8Array(tagLen);
    tag[0] = 0x09; // Video tag type
    tag[1] = (bodyLen >> 16) & 0xff;
    tag[2] = (bodyLen >> 8) & 0xff;
    tag[3] = bodyLen & 0xff;
    tag[4] = pkt.pts & 0xff;
    tag[5] = (pkt.pts >> 8) & 0xff;
    tag[6] = (pkt.pts >> 16) & 0xff;
    tag[7] = 0; // stream id
    tag[8] = 0;
    tag[9] = 0;
    tag[10] = (frameType << 4) | codecId;
    tag.set(avcData, 11);
    // prevTagSize at end
    const prevTag = (bodyLen + 11) >>> 0;
    tag[tagLen - 4] = prevTag & 0xff;
    tag[tagLen - 3] = (prevTag >> 8) & 0xff;
    tag[tagLen - 2] = (prevTag >> 16) & 0xff;
    tag[tagLen - 1] = (prevTag >> 24) & 0xff;
    return tag;
  }

  private _buildAudioTag(pkt: AudioPacket): Uint8Array {
    const format = 10; // AAC
    const sampleRateIdx = [5512, 11025, 22050, 44100].indexOf(this._audioSampleRate);
    const soundType = this._audioChannels > 1 ? 1 : 0;
    const soundSize = 1; // 16-bit
    const header = (format << 4) | (sampleRateIdx << 2) | (soundSize << 1) | soundType;
    // AAC raw: packet_type=1 + raw data
    const body = new Uint8Array(1 + pkt.data.byteLength);
    body[0] = 1; // AAC raw
    body.set(new Uint8Array(pkt.data), 1);
    const bodyLen = body.byteLength;
    const tagLen = 11 + bodyLen + 4;
    const tag = new Uint8Array(tagLen);
    tag[0] = 0x08; // Audio tag type
    tag[1] = (bodyLen >> 16) & 0xff;
    tag[2] = (bodyLen >> 8) & 0xff;
    tag[3] = bodyLen & 0xff;
    tag[4] = pkt.pts & 0xff;
    tag[5] = (pkt.pts >> 8) & 0xff;
    tag[6] = (pkt.pts >> 16) & 0xff;
    tag[7] = 0; tag[8] = 0; tag[9] = 0;
    tag[10] = header;
    tag.set(body, 11);
    const prevTag = (bodyLen + 11) >>> 0;
    tag[tagLen - 4] = prevTag & 0xff;
    tag[tagLen - 3] = (prevTag >> 8) & 0xff;
    tag[tagLen - 2] = (prevTag >> 16) & 0xff;
    tag[tagLen - 1] = (prevTag >> 24) & 0xff;
    return tag;
  }

  private _enqueueVideo(chunk: Uint8Array): void {
    this._pendingVideoChunks.push(chunk);
    if (!this._videoBuffer?.updating) this._flushVideo();
  }

  private _enqueueAudio(chunk: Uint8Array): void {
    if (!this._audioBuffer) return;
    this._pendingAudioChunks.push(chunk);
    if (!this._audioBuffer.updating) this._flushAudio();
  }

  private _flushVideo(): void {
    const buf = this._videoBuffer;
    if (!buf || buf.updating || this._pendingVideoChunks.length === 0) return;
    buf.appendBuffer(this._pendingVideoChunks.shift()!.buffer);
  }

  private _flushAudio(): void {
    const buf = this._audioBuffer;
    if (!buf || buf.updating || this._pendingAudioChunks.length === 0) return;
    buf.appendBuffer(this._pendingAudioChunks.shift()!.buffer);
  }

  private _flushPending(): void {
    this._flushVideo();
    this._flushAudio();
  }
}
