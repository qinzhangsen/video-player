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
| DEMUXER_ERROR / WS_FLV_DECODE_ERROR | 确认是 FLV 还是裸流，检查编码与关键帧 |
| WS_FLV_RECONNECT_EXHAUSTED | 重连次数已耗尽，确认服务恢复后再播放 |
| WEBRTC_SIGNALING_AUTH_FAILED | 鉴权信息及有效期 |
| WEBRTC_SIGNALING_BAD_SDP | 信令端点是否返回合法的 SDP Answer |
| WEBRTC_ICE_FAILED | 网络可达性及 STUN / TURN 配置 |
| WEBRTC_FIRST_FRAME_TIMEOUT | 远端是否发送视频轨道、关键帧和可解码的码流 |
| WEBRTC_HEVC_UNSUPPORTED | 改用 H.264 或配置可播放的 WS-FLV 回退源 |
| RECORDING_UNSUPPORTED | 浏览器媒体捕获及 MediaRecorder 支持情况 |

## 没有报错却看不到画面

1. 检查容器的实际宽高，尤其是隐藏标签页内初始化的窗口。
2. 用[本地 MP4 示例](../guide/start)确认浏览器能播放已知可用的文件。
3. 检查网络面板。HTTPS 信令接口、无扩展名的 MP4 和 WebSocket 裸流都应[显式传入协议](../guide/sources)。
4. 对比 `getActiveBackend()` 和 `getStats()`。若使用 WASM，检查两个解码器文件的响应内容，避免静态服务器把缺失资源重写到 HTML 首页。
