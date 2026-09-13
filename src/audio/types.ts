/**
 * 统一音频层的公开数据结构。
 *
 * native 表示浏览器直接播放 MediaSource / WebRTC 的音轨；wasm 表示项目取得了
 * 编码音频包，并由 Jessibuca FFmpeg-WASM 解码后交给 Web Audio 播放。
 */
export type AudioPath = 'native' | 'wasm' | 'disabled';
export type AudioMode = 'auto' | AudioPath;

/** 从解码 Worker 转移到主线程的平面 Float32 PCM。 */
export interface PcmAudioFrame {
  pts: number;
  sampleRate: number;
  channels: number;
  /** 每个元素是一条声道的 Float32Array.buffer。 */
  planes: ArrayBuffer[];
}
