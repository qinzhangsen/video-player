# Player 配置

构造函数接收 `PlayerOptions`。只有 `container` 必填。以下示例通过 `source` 和 `autoplay` 在构造后启动播放。

```ts
import { Player, type PlayerOptions } from 'hq-video-player'

const options: PlayerOptions = {
  container: '#preview',
  source: 'wss://media.example.com/live/cam01.flv',
  autoplay: true,
  muted: true,
}
const player = new Player(options)
```

## PlayerOptions

| 参数 | 类型或取值 | 默认值 | 说明 |
| --- | --- | --- | --- |
| container | string / HTMLElement | 必填 | 已挂载的 CSS 选择器或元素 |
| width / height | number | 容器尺寸 | 初始宽高，单位 px |
| fitMode | contain / stretch | contain | 等比留边或拉伸填满 |
| zIndex | number | 100 | 根节点层级 |
| source | string / SourceOptions | 未设置 | 初始数据源 |
| autoplay | boolean | false | 自动调用 play，需提供 source |
| isLive | boolean | true | MSE 直播模式 |
| muted / volume | boolean / number | true / 1 | 初始静音与音量，音量范围 0–1 |
| audioMode | auto / native / wasm / disabled | auto | 音频路径 |
| rotate / scale | number | 0 / 1 | 角度与缩放倍数 |
| heartbeat | number | 2000 | 心跳间隔，毫秒，0 禁用 |
| timeout | number | 5000 | 心跳超时，毫秒 |
| decoderBackend | string | auto | 强制后端时须与协议兼容 |
| decoderMode | auto / hardware / software | auto | WebCodecs 解码偏好 |
| wcsUseVideoRender | boolean | false | WebCodecs 使用 video 输出 |
| decoder | object | 未设置 | 解码器资源地址 |
| videoBuffer | number | 0.2 | 直播缓冲目标，秒 |
| liveBufferLatencyChasing | boolean | false | 启用跳转追赶直播 |
| mse | MsePlaybackOptions | {} | 调整 MSE 缓冲 |
| debug | boolean | false | 调试日志 |

## 解码后端

建议先用 `auto`，通过 `getActiveBackend()` 检查运行结果。MP4 只接受 `auto`。WebRTC 可以指定 `webrtc`，FLV 和裸流可以指定 `mse`。只有 WS-FLV 可显式使用 `webcodecs-hw`、`webcodecs-sw` 或 `wasm-ffmpeg`。

使用 WASM 时，将仓库 `public` 中配套的 `decoder.js` 和 `decoder.wasm` 部署到静态服务器。如果资源放在子目录，在构造时传入路径。

```ts
const player = new Player({
  container: '#preview',
  decoderBackend: 'wasm-ffmpeg',
  decoder: {
    decoderUrl: '/media/decoder.js',
    wasmUrl: '/media/decoder.wasm',
  },
})
```

## MsePlaybackOptions

| mse 字段 | 默认值 | 用途 |
| --- | --- | --- |
| autoCleanupSourceBuffer | true | 自动清理历史缓冲 |
| autoCleanupMaxBackwardDuration / autoCleanupMinBackwardDuration | 180 / 120 | 触发清理与清理后保留的秒数 |
| liveSync | false | 提高播放速度追赶直播 |
| liveSyncMaxLatency / liveSyncTargetLatency | 1.2 / 0.8 | 开始追赶与目标延迟，秒 |
| liveSyncPlaybackRate | 1.2 | 追赶倍率 |
| liveBufferLatencyChasing | false | 通过跳转追赶，可能落在非关键帧 |
| liveBufferLatencyMaxLatency / liveBufferLatencyMinRemain | videoBuffer / 其一半 | 跳转阈值与保留延迟，秒 |
| enableStashBuffer / stashInitialSize | true / 由底层决定 | 输入缓冲开关及初始大小，KB |
| enableWorkerForMSE | true | 在支持的浏览器中使用 Worker 写入缓冲 |

## SourceOptions

对象形式必须包含 `protocol` 和 `url`。各协议的完整用法见[播放源示例](../guide/sources)。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| autoReconnect | true | 允许断线重连 |
| maxReconnectAttempts | 5 | 最大重连次数，0 表示无限 |
| reconnectDelayMs | 2000 | 初始重连延迟，毫秒 |
| frameRate / rawPacketHeaderBytes | 25 / 28 | 裸流名义帧率与每条消息的头长度 |
| playback | 未设置 | 录像 startTime 和 endTime |
| signaling | zlm-sdk | WebRTC 信令，也支持 whep 或自定义适配器 |
| preferredCodec | 未设置 | h264 或 h265 |
| receiveAudio | false | WebRTC 请求音轨，WS-FLV / HTTP-FLV 启用音频 |
| preferredAudioCodec | 未设置 | 开启接收后优先协商 opus、pcma 或 pcmu，保留其他编码 |
| fallback | 未设置 | WS-FLV 备用源 |
| iceServers | 未设置 | STUN / TURN 服务器列表 |
| iceDisconnectGraceMs | 5000 | ICE 断开宽限期，毫秒 |
| maxIceRestartAttempts | 2 | ICE 重启次数上限 |
| signalingTimeoutMs / firstFrameTimeoutMs | 8000 / 8000 | 信令与首帧超时，毫秒 |
| headers | 未设置 | 请求头键值对 |
| dataChannelControl | 未设置 | [控制通道配置](../webrtc-control) |
