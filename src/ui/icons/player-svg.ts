/**
 * 内联 SVG 图标集合。避免对外部 CDN / 字体文件的依赖,所有图标直接随产物打包。
 * 每个图标都是一个返回字符串的工厂,接受 size 与 className 与 color。
 *
 * 设计原则:
 * - 24x24 viewBox,stroke 风格,描边色由 currentColor 控制。
 * - 单一闭合路径,填充简洁,易于在 hover 时染色。
 */

export interface IconOptions {
  size?: number;
  className?: string;
  fill?: string; // 'currentColor' 表示跟随 CSS color
}

export type IconName =
  | 'play'
  | 'pause'
  | 'volume'
  | 'mute'
  | 'screenshot'
  | 'record'
  | 'record-stop'
  | 'fullscreen'
  | 'fullscreen-exit'
  | 'rotate'
  | 'rotate-left'
  | 'scale'
  | 'watermark'
  | 'watermark-clear'
  | 'destroy'
  | 'reconnect'
  | 'error'
  | 'buffering'
  | 'loading'
  | 'logo'
  | 'settings'
  | 'close';

const ICON_PATHS: Record<IconName, string> = {
  play: '<path d="M8 5v14l11-7z"/>',
  pause: '<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>',
  volume: '<path d="M3 10v4h4l5 5V5l-5 5z"/><path d="M16 8a5 5 0 0 1 0 8"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  mute: '<path d="M3 10v4h4l5 5V5l-5 5z"/><path d="M16 9l5 5M21 9l-5 5"/>',
  screenshot: '<path d="M5 7h3l2-2h4l2 2h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z"/><circle cx="12" cy="13" r="3.5"/>',
  record: '<circle cx="12" cy="12" r="6"/>',
  'record-stop': '<rect x="7" y="7" width="10" height="10" rx="1"/>',
  fullscreen: '<path d="M4 9V5a1 1 0 0 1 1-1h4M20 9V5a1 1 0 0 0-1-1h-4M4 15v4a1 1 0 0 0 1 1h4M20 15v4a1 1 0 0 1-1 1h-4"/>',
  'fullscreen-exit': '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  rotate: '<path d="M3 12a9 9 0 0 1 15.5-6.3M21 4v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.3M3 20v-5h5"/>',
  'rotate-left': '<path d="M21 12a9 9 0 1 1-9-9v3l-4-4 4-4v3a9 9 0 0 1 9 9"/>',
  scale: '<path d="M3 9V3h6M21 9V3h-6M3 15v6h6M21 15v6h-6"/>',
  watermark: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 17h10M7 13h6"/>',
  'watermark-clear': '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M5 5l14 14"/>',
  destroy: '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M5 6l1 14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-14"/>',
  reconnect: '<path d="M3 12a9 9 0 0 1 15-6.7L21 3M21 12a9 9 0 0 1-15 6.7L3 21"/>',
  error: '<circle cx="12" cy="12" r="10"/><path d="M12 7v6M12 17h.01"/>',
  buffering: '<path d="M21 12a9 9 0 0 1-9 9M3 12a9 9 0 0 1 9-9"/><path d="M16 8a5 5 0 0 1 0 8"/>',
  loading: '<circle cx="12" cy="12" r="9" stroke-dasharray="42 9" stroke-dashoffset="14"/>',
  logo: '<path d="M3 6l9-3 9 3v12l-9 3-9-3zM3 6l9 3 9-3M12 9v12"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h.1a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
};

export function icon(name: IconName, opts: IconOptions = {}): string {
  const size = opts.size ?? 18;
  const className = opts.className ? ` ${opts.className}` : '';
  const fill = opts.fill ?? 'currentColor';
  const inner = ICON_PATHS[name] ?? '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${fill}" class="hq-icon${className}" aria-hidden="true">${inner}</svg>`;
}

export function loadingSpinner(size = 38, color = '#4ad6ff'): string {
  // 旋转的圆形 loader(独立于 icon,用于居中 loading 占位)。
  const stroke = 3;
  return `<svg class="hq-loading-spinner" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 50 50" aria-hidden="true">
    <circle cx="25" cy="25" r="20" fill="none" stroke="rgba(255,255,255,.12)" stroke-width="${stroke}"/>
    <circle cx="25" cy="25" r="20" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="80 200" stroke-dashoffset="40">
      <animateTransform attributeName="transform" type="rotate" from="0 25 25" to="360 25 25" dur="0.9s" repeatCount="indefinite"/>
    </circle>
  </svg>`;
}
