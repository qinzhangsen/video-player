# WS-FLV

适用于通过 WebSocket 持续发送 FLV 数据的直播服务。播放器优先使用 MSE。服务端如果只发送 Annex-B 裸码流，请选择 [WS-H264](./ws-h264) 或 [WS-H265](./ws-h265)。

## 连接直播流

在[准备好播放容器](../guide/start)后，传入 WebSocket 地址。HTTPS 页面应使用 WSS。

```ts
import { Player } from 'hq-video-player'

const player = new Player({ container: '#preview', muted: true })
player.on('state', state => console.log(state))
player.play({
  protocol: 'ws-flv',
  url: 'wss://media.example.com/live/cam01.flv',
  autoReconnect: true,
  maxReconnectAttempts: 5,
  reconnectDelayMs: 2000,
})
```

## 解码与切换

打开[在线 Demo](../demo#如何切换软解)可对同一地址比较 MSE、WebCodecs 与 FFmpeg WASM 软解。需要播放音频时，在源对象里加上 `receiveAudio: true`。解码后端在构造时确定，切换时会重新连接播放源。

## 重连与缓冲

- 重连延迟单位为毫秒。达到次数上限后先确认服务可用，再手动播放。自动重连期间避免重复创建实例。
- 连接成功后应收到二进制数据。若只收到 JSON，请确认是否需要先向服务端申请真实播放地址。
- 延迟随时间增加时可在创建播放器时开启 `mse.liveSync`。低码率流成批出帧时，可尝试关闭 `mse.enableStashBuffer`。

同时展示多个摄像头时，参见[多路监控墙](../guide/wall)。
