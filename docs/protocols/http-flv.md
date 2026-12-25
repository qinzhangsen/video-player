# HTTP-FLV

通过 HTTP 或 HTTPS 长连接持续接收 FLV 数据。此协议需要浏览器支持 MSE，以及流中的音视频编码。

## 连接直播流

```ts
import { Player } from 'hq-video-player'

const player = new Player({
  container: '#preview',
  mse: { liveSync: true },
})
player.play({
  protocol: 'http-flv',
  url: 'https://media.example.com/live/cam01.flv',
})
```

使用相对路径时也应显式声明 `protocol`。如果传入完整的 HTTP(S) FLV 地址，可以直接调用 `player.play(url)`。

## 检查网络传输

1. 在网络面板确认响应持续接收数据。正常直播请求会长时间保持打开。
2. 跨域时检查媒体服务器是否允许页面来源。HTTPS 页面使用 HTTPS 播放地址。
3. 如果每隔几秒才收到大块数据，先检查反向代理是否缓冲了上游响应，再对照[播放器缓冲选项](../api/options#mseplaybackoptions)。
