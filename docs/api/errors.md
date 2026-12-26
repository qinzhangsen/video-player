# 错误排查

在调用 `play()` 前注册监听器。容器为空或构造时后端与初始协议冲突会直接抛出异常，需要在创建实例处捕获。

## 处理错误

```ts
import { Player, ErrorCode, classifyError } from 'hq-video-player'

const player = new Player({ container: '#preview' })
player.on('error', ({ code, message }) => {
  const severity = classifyError(code)
  console.warn(severity, code, message)
  if (code === ErrorCode.WEBRTC_SIGNALING_AUTH_FAILED) {
    // 由业务端重新获取有效的播放凭证
    return
  }
  if (severity === 'fatal') {
    console.error('请检查播放源和浏览器能力')
  }
})
player.on('timeout', ({ code, message }) => console.warn(code, message))
player.play('wss://media.example.com/live/cam01.flv')
```

`classifyError` 返回 `warning`、`recoverable` 或 `fatal`。对可恢复错误先观察自动恢复结果。记录日志时避免输出带签名的完整 URL 或请求头。

## 常见错误码

| 错误码 | 优先检查 |
| --- | --- |
| TARGET_INVALID | 容器是否挂载，渲染目标是否匹配 |
| PROTOCOL_UNSUPPORTED | 用对象声明协议，将 decoderBackend 恢复为 auto |
| MEDIA_SOURCE_UNSUPPORTED | 浏览器是否支持 MSE 与当前视频编码 |
| WS_FLV_CONNECT_FAILED | 地址、证书与反向代理的 WebSocket 升级配置 |
| WS_FLV_NETWORK_TIMEOUT | 连接建立后是否持续收到二进制数据 |
| DEMUXER_ERROR | 确认封装格式。使用 [MEDIA_FRAME_S](../protocols/ws-media-frame) 时检查字节序、帧类型、编码编号和消息长度 |
| WS_FLV_DECODE_ERROR | 检查视频编码、关键帧及 WASM 资源。音频错误也可能使用此错误码，请结合错误消息判断 |
| WS_FLV_RECONNECT_EXHAUSTED | 重连次数已耗尽，确认服务恢复后再播放 |
| WEBRTC_SIGNALING_AUTH_FAILED | 鉴权信息及有效期 |
| WEBRTC_SIGNALING_BAD_SDP | 信令端点是否返回合法的 SDP Answer |
| WEBRTC_ICE_FAILED | 网络可达性及 STUN / TURN 配置 |
| WEBRTC_FIRST_FRAME_TIMEOUT | 远端是否发送视频轨道、关键帧和可解码的码流 |
| WEBRTC_HEVC_UNSUPPORTED | 改用 H.264 或配置可播放的 WS-FLV 回退源 |
| RECORDING_UNSUPPORTED | 浏览器媒体捕获及 MediaRecorder 支持情况 |

## Invalid MEDIA_FRAME_S length

报错中的 `bytes` 是整条消息的字节数，`LE/BE` 分别表示小端和大端读数。例如 `bytes=198`、`dwDataLen LE/BE=2852126720/170`、`wExtSize LE/BE=0/0`，只有大端读数满足 `28 + 0 + 170 = 198`。删除强制小端配置即可自动识别，也可设置 `littleEndian: false`。

如果两种读数都不符合，请检查一条 WS 消息是否正好包含一个完整协议包。若 `dwDataLen` 已含扩展区，请设置 `lengthIncludesExtension: true`。

## WS-H264 或 WS-H265 有画面但没有声音

在在线 Demo 的「实时解码信息」中查看「视频包 / 音频包」。这两个数字按当前连接的 `MEDIA_FRAME_S` 帧头计数，重连后清零。若视频包持续增加、音频包始终为 0，请先确认设备是否为当前通道和主子码流开启了音频，以及转发服务是否订阅了音频。`receiveAudio` 控制播放器是否处理音频，播放器不会自动向设备发送厂商的订阅命令。

若音频包已到达，按以下顺序检查。

1. 确认设备发送 `byFrameType = 4` 的音频包。内置映射支持 203、207、208。出现 `Unsupported MEDIA_FRAME_S audio` 时，先核实设备的真实编码，再决定是否需要自定义映射。
2. 确认播放源同时配置了 `rawPacketParser` 和 `receiveAudio: true`。构造播放器时使用 `audioMode: 'auto'` 或 `'wasm'`。
3. 查看 `player.getStats().media`。若缺少 `audioCodec`，检查每条消息是否只有一个包，以及长度是否符合[协议约定](../protocols/ws-media-frame#协议约定)。默认总长度为 `28 + wExtSize + dwDataLen`。
4. 若 `audioPath` 已为 `wasm`，检查解码器文件能否加载、音量是否大于 0，并通过用户点击调用 `player.unmute()`。

## 没有报错却看不到画面

1. 检查容器的实际宽高，尤其是隐藏标签页内初始化的窗口。
2. 用[本地 MP4 示例](../guide/start)确认浏览器能播放已知可用的文件。
3. 检查网络面板。HTTPS 信令接口、无扩展名的 MP4 和 WebSocket 裸流都应[显式传入协议](../guide/sources)。
4. 对比 `getActiveBackend()` 和 `getStats()`。若使用 WASM，检查两个解码器文件的响应内容，避免静态服务器把缺失资源重写到 HTML 首页。
