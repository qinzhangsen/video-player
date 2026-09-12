/**
 * 播放器 UI 文案(zh-CN / en 双语)。
 *
 * 暴露一个 getText(lang, key, params?) 助手,ui 子模块不再硬编码字符串。
 * 默认语言可通过 PlayerOptions.language 覆盖;未指定时按 navigator.language 推断。
 */

export type PlayerLanguage = 'zh-CN' | 'en';

export interface PlayerTextMap {
  loading: string;
  buffering: string;
  error: string;
  reconnect: string;
  paused: string;
  playing: string;
  reconnecting: string;
  reconnectButton: string;
  play: string;
  pause: string;
  mute: string;
  unmute: string;
  volume: string;
  screenshot: string;
  record: string;
  stopRecord: string;
  fullscreen: string;
  exitFullscreen: string;
  rotate: string;
  scale: string;
  watermark: string;
  clearWatermark: string;
  destroy: string;
  back: string;
  settings: string;
  recordStarting: string;
  recordStopping: string;
  noSignal: string;
}

const ZH: PlayerTextMap = {
  loading: '加载中…',
  buffering: '缓冲中…',
  error: '播放出错',
  reconnect: '正在重连…',
  paused: '已暂停',
  playing: '正在播放',
  reconnecting: '正在重连…',
  reconnectButton: '重新连接',
  play: '播放',
  pause: '暂停',
  mute: '静音',
  unmute: '取消静音',
  volume: '音量',
  screenshot: '截图',
  record: '录制',
  stopRecord: '停止录制',
  fullscreen: '全屏',
  exitFullscreen: '退出全屏',
  rotate: '旋转',
  scale: '缩放',
  watermark: '水印',
  clearWatermark: '清除水印',
  destroy: '销毁',
  back: '返回',
  settings: '设置',
  recordStarting: '开始录制…',
  recordStopping: '正在保存…',
  noSignal: '无信号',
};

const EN: PlayerTextMap = {
  loading: 'Loading…',
  buffering: 'Buffering…',
  error: 'Playback error',
  reconnect: 'Reconnecting…',
  paused: 'Paused',
  playing: 'Playing',
  reconnecting: 'Reconnecting…',
  reconnectButton: 'Reconnect',
  play: 'Play',
  pause: 'Pause',
  mute: 'Mute',
  unmute: 'Unmute',
  volume: 'Volume',
  screenshot: 'Screenshot',
  record: 'Record',
  stopRecord: 'Stop recording',
  fullscreen: 'Fullscreen',
  exitFullscreen: 'Exit fullscreen',
  rotate: 'Rotate',
  scale: 'Scale',
  watermark: 'Watermark',
  clearWatermark: 'Clear watermark',
  destroy: 'Destroy',
  back: 'Back',
  settings: 'Settings',
  recordStarting: 'Recording…',
  recordStopping: 'Saving…',
  noSignal: 'No signal',
};

const TABLE: Record<PlayerLanguage, PlayerTextMap> = {
  'zh-CN': ZH,
  en: EN,
};

export function detectLanguage(): PlayerLanguage {
  if (typeof navigator === 'undefined') return 'en';
  const lang = navigator.language?.toLowerCase() ?? '';
  return lang.startsWith('zh') ? 'zh-CN' : 'en';
}

export function getText(lang: PlayerLanguage, key: keyof PlayerTextMap): string {
  return TABLE[lang]?.[key] ?? TABLE.en[key] ?? '';
}
