# 方法与事件

## 生命周期

| 方法 | 返回值 | 说明 |
| --- | --- | --- |
| play(url 或 SourceOptions) | void | 启动或替换当前源 |
| pause() / resume() | void | 暂停或继续播放 |
| pauseMedia() / resumeMedia() | void / Promise&lt;void&gt; | WebRTC 本地媒体控制 |
| getActiveBackend() | 后端标识或 null | 当前生效的后端 |
| getStats() | PlayerStats | 统计快照 |
| getCurrentTime() | number | 相对播放秒数，未取得时间时为 0 |
| getPlaybackTime() | PlayerTimeUpdatePayload | 相对位置、时间戳与可用的录像时间 |
| destroy() / isDestroyed() | void / boolean | 释放实例或检查是否已销毁 |

## 交互方法

| 方法 | 说明 |
| --- | --- |
| setVolume(n) / getVolume() | 设置或读取 0–1 的音量 |
| mute() / unmute() / toggleMute() / isMuted() | 静音、取消、切换、查询 |
| setRotate(deg) / getRotate() | 设置或读取旋转角度，按 360 取模 |
| setScale(n) / getScale() | 设置或读取缩放，设置值限制在 0.1–4 |
| setFitMode(mode) | 即时切换 `contain` 等比显示和 `stretch` 拉伸填充 |
| fullscreen() / quitFullscreen() / isFullscreen() | 异步进入、退出全屏，同步查询状态 |
| screenshot(name?) | 异步返回 PlayerScreenshotResult 或 null |
| startRecord(name?) | 返回 PlayerRecordHandle 或 null |
| stopRecord() | 异步返回 PlayerRecordResult 或 null |

参见[播放控制与录制示例](../guide/controls)。

## WebRTC 方法

| 方法 | 说明 |
| --- | --- |
| prepareCandidate(options) | MSE 主路播放时准备候选，异步返回 ID |
| commitCandidate(id, options?) | 将就绪的候选切到前台 |
| cancelCandidate(id?) | 取消候选 |
| getWebRtcControl() | 获取当前控制句柄，不可用时返回 null |

切换条件详见[候选切换](../webrtc-candidate)。发送业务命令前先检查[控制通道状态](../webrtc-control)。

## 事件订阅

`on` 返回取消函数。也可用 `off(事件名, 原监听函数)` 移除同一个监听器。

```ts
import type { Player } from 'hq-video-player'

function observe(player: Player) {
  const stopStats = player.on('stats', ({ status, decoder }) => {
    console.log(status, decoder?.fps)
  })
  const stopBackend = player.on('backendChange', ({ previous, backend, reason }) => {
    console.log(previous, backend, reason)
  })
  return () => {
    stopStats()
    stopBackend()
  }
}
```

| 事件 | 监听参数 |
| --- | --- |
| state | PlayerStatus 字符串 |
| play / pause / destroy | 无 |
| stats | PlayerStatsPayload，包含 currentSource |
| backendChange | previous、backend、reason |
| timeUpdate / rawFlvPts | 播放时间快照 / 带 rawFlvPtsMs 的对象 |
| streamEnd | StreamEndPayload |
| error / timeout | 错误对象，含 code 和 message |
| volume | volume、muted |
| fullscreen / rotate / scale | 含对应同名属性的对象 |
| screenshot | PlayerScreenshotResult |
| recordStart / recordStop | PlayerRecordHandle / PlayerRecordResult |
| candidateState | candidateId、state、可选 error |
| handover | active、candidateId |
| webrtcControlChange | control、可选 error |

## 媒体统计

使用 `player.on('stats', callback)` 订阅或通过 `player.getStats()` 读取快照。具体字段取决于播放路径，缺失值表示暂未获取。参见[在线 Demo](../demo)。

| 字段 | 含义 |
| --- | --- |
| decoder.backend / fps / dropped | 当前后端、管线上报帧率、累计丢帧 |
| media.videoCodec / width / height | 视频编码和画面宽高 |
| media.audioCodec / audioSampleRate / audioChannels | 音频编码、采样率（Hz）及声道数 |
| media.audioPath | 音频输出路径 native、wasm 或 disabled |
| media.videoDecoder / framesDecoded | WebRTC 解码器实现及管线上报的累计解码帧数 |
| media.framesRendered | Canvas 路径累计绘制的帧数 |
| media.videoPacketsLost / videoJitterMs | WebRTC 视频丢包数及抖动（毫秒） |

## WebRTC 音频统计

`stats.webRtcAudio` 和 `player.getStats().webRtcAudio` 反映 WebRTC 的接收能力与实际音频。未请求音轨或尚未采集统计时，该字段为 `undefined`。缺少 RTP 编码报告时，可以读取协商列表，实际编码字段为空。参见[音频协商](../protocols/webrtc#音频协商)。

| 字段 | 含义 |
| --- | --- |
| negotiatedCodecs | 接收器协商可用的音频编码列表，排除舒适噪声、冗余与电话事件 |
| codec | 来自实际 RTP codec 报告的编码名，统一为小写 |
| clockRate | RTP 时钟频率，Hz |
| channels | RTP 编码参数中的声道数 |
| payloadType | RTP 负载类型编号，0 也是有效值 |

## 播放状态

正常起播常见的状态顺序为 `idle → connecting → buffering → playing`。按实际事件更新界面，部分后端可能跳过中间状态。

- `paused` 表示暂停。原生 MP4 播放到结尾也会进入此状态。
- `reconnecting` 表示正在重连，避免同时在业务层反复调用 `play()`。
- `frozen`、`no-signal` 和 `error` 分别表示画面冻结、无信号和错误。结合[错误码](./errors)定位原因。
