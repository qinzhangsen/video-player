# WebRTC

适合低延迟预览。将服务端提供的信令端点传给播放器，使用 `protocol: 'webrtc'` 区分 HTTPS 信令请求和 HTTP-FLV 拉流。

## 选择信令方式

在页面中准备[播放容器](../guide/start)，按服务端支持的接口选择一组代码。

::: code-group

```ts [ZLMediaKit]
import { Player } from 'hq-video-player'

const player = new Player({ container: '#preview' })
player.play({
  protocol: 'webrtc',
  signaling: 'zlm-sdk',
  url: 'https://media.example.com/index/api/webrtc?app=live&stream=cam01&type=play',
  receiveAudio: true,
})
```

```ts [WHEP]
import { Player } from 'hq-video-player'

const player = new Player({ container: '#preview' })
player.play({
  protocol: 'webrtc',
  signaling: 'whep',
  url: 'https://media.example.com/live/cam01/whep',
})
```

:::

`receiveAudio` 默认关闭。开启后仍需远端发送音轨，用户点击按钮时调用 `player.unmute()` 才能听到声音。

## 音频协商

在[在线 Demo](../demo)中选择 WebRTC，填写实际信令地址，选择音频偏好并播放。播放器通过浏览器的 WebRTC 接收器解码。默认静音不会阻止接收 RTP 包。

| preferredAudioCodec | 编码 | RTP 时钟频率 |
| --- | --- | --- |
| `opus` | Opus | 48000 Hz |
| `pcma` | G.711 A-law | 8000 Hz |
| `pcmu` | G.711 μ-law | 8000 Hz |

```ts
player.on('stats', ({ webRtcAudio }) => {
  if (!webRtcAudio) return
  console.log('协商可用', webRtcAudio.negotiatedCodecs)
  if (!webRtcAudio.codec) return
  const { codec, clockRate, channels, payloadType } = webRtcAudio
  console.log('实际接收', codec, clockRate, channels, payloadType)
})
player.play({
  protocol: 'webrtc',
  url: 'https://media.example.com/live/cam01/whep',
  signaling: 'whep',
  receiveAudio: true,
  preferredAudioCodec: 'pcma',
})
```

偏好只调整浏览器提供的编码顺序。浏览器不支持调整顺序或不支持所选编码时，仍按默认能力协商。服务端可能选择其他编码。切换偏好后需重新播放，使用候选切换时也可在 `prepareCandidate()` 传入相同的两个音频选项。

实际结果根据收到的音频 RTP 包与对应的编码报告确定。视频首帧后等候几个统计周期，仍然没有结果时，请检查远端音轨、浏览器统计能力及是否已回退到 FLV。

## H.265 回退到 WS-FLV

当接收端缺少 WebRTC HEVC 能力时，可以提供同一摄像头的备用地址。请先[单独验证 WS-FLV](./ws-flv) 在目标浏览器中能播放。

```ts
player.on('backendChange', ({ backend, reason }) => console.log(backend, reason))
player.play({
  protocol: 'webrtc',
  url: 'https://media.example.com/index/api/webrtc?app=live&stream=cam01&type=play',
  preferredCodec: 'h265',
  fallback: {
    protocol: 'ws-flv',
    url: 'wss://media.example.com/live/cam01.flv',
  },
})
```

## 连接与控制

信令成功后仍无画面时，根据[错误码](../api/errors)区分 ICE 连通性和首帧超时。跨网络连接可用 `iceServers` 配置 STUN / TURN。

- 管理平台负责交换 SDP 或需要先用 MSE 起播时，参见[候选切换](../webrtc-candidate)。
- 设备支持发送业务命令时，参见[DataChannel 控制](../webrtc-control)。
