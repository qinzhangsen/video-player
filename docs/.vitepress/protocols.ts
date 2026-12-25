export const protocols = [
  { text: 'WS-FLV', link: '/protocols/ws-flv', description: '通过 WebSocket 接收 FLV 直播流，配置断线重连。', icon: 'M3 9v6m4-9v12m5-16v20m5-16v12m4-9v6' },
  { text: 'WebRTC', link: '/protocols/webrtc', description: '接入 ZLMediaKit 或 WHEP 信令，实现低延迟播放。', icon: 'M9 7H5a3 3 0 0 0-3 3v4a3 3 0 0 0 3 3h4m6 0h4a3 3 0 0 0 3-3v-4a3 3 0 0 0-3-3h-4M7 12h10' },
  { text: 'HTTP-FLV', link: '/protocols/http-flv', description: '使用 HTTP 长连接拉流，处理跨域与代理缓冲。', icon: 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0m0 0h20M12 2q-9 10 0 20 9-10 0-20' },
  { text: 'MP4', link: '/protocols/mp4', description: '用浏览器原生播放器查看本地文件和远程录像。', icon: 'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM10 8l6 4-6 4Z' },
  { text: 'WS-H264', link: '/protocols/ws-h264', description: '播放 H.264 Annex-B 裸流，设置包头长度与帧率。', icon: 'M8 5l-6 7 6 7m8-14 6 7-6 7M14 3l-4 18' },
  { text: 'WS-H265', link: '/protocols/ws-h265', description: '接入 HEVC 裸流，检查设备解码能力和参数集。', icon: 'M2 7l10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5' },
] as const
