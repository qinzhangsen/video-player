# 协议选型

先确认服务端返回的内容。以下示例沿用[快速上手](./start)中的 `player`，直播时使用默认的 `isLive: true`，并将示例域名替换成实际地址。

## 协议速查

| 服务端输出 | protocol | 自动选择的播放路径 |
| --- | --- | --- |
| MP4 文件 | [`mp4`](../protocols/mp4) | 原生 video |
| WebSocket FLV | [`ws-flv`](../protocols/ws-flv) | 优先 MSE，按能力选择 WebCodecs 或 WASM |
| HTTP(S) FLV | [`http-flv`](../protocols/http-flv) | MSE |
| WebSocket H.264 Annex-B | [`ws-h264`](../protocols/ws-h264) | JMuxer + MSE |
| WebSocket H.265 Annex-B | [`ws-h265`](../protocols/ws-h265) | JMuxer + MSE |
| 同一 WebSocket 交替发送带私有头的视频包和音频包 | 按视频编码选择 `ws-h264` 或 `ws-h265`，配置[私有头解析](../protocols/ws-media-frame) | 视频 JMuxer + MSE，音频 WASM + Web Audio |
| ZLMediaKit 或 WHEP 信令 | [`webrtc`](../protocols/webrtc) | RTCPeerConnection |

传入字符串时优先识别路径末尾的 `.mp4`（可带查询参数或片段），然后按 `ws(s)://`、`http(s)://`、`webrtc://` 分别推断 WS-FLV、HTTP-FLV 和 WebRTC。其他字符串默认按 WS-FLV 处理。

## 同一连接播放视频和音频

设备使用 `MEDIA_FRAME_S` 时，请显式声明协议。即使只看画面，也要保留 `rawPacketParser`，这样播放器才能过滤音频和图片。只跳过 28 字节会把每个包的剩余内容都送给视频解码链路。

```ts
player.play({
  protocol: 'ws-h265',
  url: 'wss://media.example.com/cam01',
  rawPacketParser: { type: 'media-frame' },
  receiveAudio: true,
})
```

音频需要部署[解码器资源](../api/options#解码后端)。默认静音，请在用户点击事件中调用 `player.unmute()`。

## 录像回放时间

让服务端地址指向实际录像，使用 `playback` 标注这段录像的时间范围。时间参数支持 ISO 字符串、Unix 秒或毫秒。该配置用于映射播放时间，录像检索和选段由业务端完成。

```ts
player.on('timeUpdate', time => console.log(time.currentTime, time))
player.play({
  protocol: 'ws-flv',
  url: 'wss://media.example.com/recording/42.flv',
  playback: {
    startTime: '2026-01-01T08:00:00+08:00',
    endTime: '2026-01-01T08:10:00+08:00',
  },
})
```
