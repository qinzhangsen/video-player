---
title: 在线 Demo
layout: page
sidebar: false
aside: false
---

<script setup>
import PlaybackDemo from './examples/PlaybackDemo.vue'
</script>

<PlaybackDemo />

<div class="vp-doc demo-help">

## 试播与调试

- **本地试播** 在当前浏览器建立一对 WebRTC 连接，生成无声测试画面，无需访问摄像头。打开「WebRTC 控制」可以切换主子码流或发送自定义指令。要验证音频协商，请接入带音轨的真实播放源。
- **单路播放** 支持输入地址或选择本地 MP4。点击「配置」修改缓冲、重连和回放起点等参数，或通过 JSON 补充 `player` 和 `source` 选项。点击「重新播放」应用设置。
- **多路监控** 默认 2 × 2，可调整布局与启动批次。地址中的 `{n}` 会替换为从 1 开始的通道序号。点击画面后可以单独操作该路，新增连接会经过资源检查。切换布局或模式会断开当前连接。
- **候选切换** 在 MSE 主路播放时，打开「WebRTC 控制」并连接本地对端或管理端 API。候选首帧就绪后点击「切换画面」。默认回退时重新连接主路，勾选「保留主路连接」可让主路在后台暂停。
- **录像** 在单路播放时点击开始，再点击结束下载 MP4 或 WebM。录制格式和音轨取决于浏览器的 MediaRecorder 和捕获能力，Canvas 录制仅包含画面。请在离开页面前结束录像。水印只叠加在预览中。

## 如何切换软解

1. 选择 **WS-FLV**，输入 WebSocket FLV 地址。
2. 把「解码方式」设为 **FFmpeg WASM · 软解**，点击播放。如果已在播放，切换选项会立即重连当前地址，声音和画面控制恢复初始值。
3. 在「实时解码信息」里确认视频后端为 `wasm-ffmpeg`，再观察帧率和丢帧。若需对比，可在同一路切回 MSE、WebCodecs 或自动选择。

| 选项 | 适用场景 |
| --- | --- |
| 自动选择 | WS-FLV 优先尝试 MSE，由播放器根据浏览器能力选择后端 |
| MSE | 浏览器管理解码，不指定硬件或软件路径 |
| WebCodecs · 硬解优先 | 使用 WebCodecs 硬件加速偏好，实际执行取决于设备与浏览器；需要支持 WebCodecs 的安全上下文 |
| WebCodecs · 软解优先 | 请求浏览器通过 WebCodecs 使用软件解码偏好。浏览器不支持当前编码的该配置时会报告错误 |
| FFmpeg WASM · 软解 | Worker 中运行软件解码，使用 WebGL 绘制；需要可访问的 decoder.js 和 decoder.wasm |

HTTP-FLV、WS-H264、WS-H265 的视频使用 MSE。WebRTC 和 MP4 使用浏览器原生媒体能力。WS-H264 和 WS-H265 的私有头音频使用 WASM 解码，视频后端仍显示 `mse`。

::: details 在业务代码中启用 WS-FLV 软解
```ts
import { Player } from 'hq-video-player'

const player = new Player({
  container: '#preview',
  decoderBackend: 'wasm-ffmpeg',
  decoder: { decoderUrl: '/decoder.js', wasmUrl: '/decoder.wasm' },
})
player.on('stats', ({ decoder, media }) => console.log(decoder, media))
player.play({
  protocol: 'ws-flv',
  url: 'wss://media.example.com/live/cam01.flv',
  receiveAudio: true,
})
```

切换后端时先调用 `player.destroy()`，再用新配置创建实例并播放原地址。仅调用 `play()` 更换地址不会修改构造时的后端设置。
:::

## 查看统计与控制画面

统计约每秒更新一次。video 路径按浏览器累计帧数的增量估算帧率。Canvas 路径分别展示解码帧率与实际绘制帧率，解码较快时部分帧可能在绘制前被新帧替换。前向缓冲表示播放位置到当前缓冲区末端的距离。RTP 时钟频率与设备输出采样率是两个不同指标。

- 等比会保留原始比例，拉伸会填满播放区域。复位同时恢复等比、0° 和 1 倍缩放。
- 截图会下载 PNG，截取媒体画面，不包含控件和 CSS 旋转、缩放效果。跨域视频需允许像素读取。
- 「视频编码」和「音频编码」显示媒体格式。WebRTC 根据收到的 RTP 包识别编码，协商可用列表仅用于对照。WS-H264 和 WS-H265 根据私有头或指定的音频编码显示结果。
- MP4 通过独立 Worker 读取文件中第一条视频和音频轨道的元数据。本地文件留在浏览器内。远程文件会额外请求部分文件数据，若跨域限制、服务器不支持分段读取或索引过大，可能显示「无法读取轨道」，不影响原生播放。
- 「—」表示当前后端或浏览器没有上报该项。明确没有音频轨道时显示「无音轨」。

## 音频与协议

| 播放源 | 音频支持 | 验证方式 |
| --- | --- | --- |
| [WebRTC](./protocols/webrtc) | Opus、PCMA、PCMU 等浏览器支持的编码 | 在音频偏好中选择编码，比较实际接收结果 |
| [WS-FLV](./protocols/ws-flv)、[HTTP-FLV](./protocols/http-flv) | AAC 与 G.711 A-law / μ-law | 默认 MSE 路径下 AAC 随视频播放，G.711 使用 WASM 解码 |
| [MP4](./protocols/mp4) | 浏览器支持的文件音轨 | 选择含音轨的文件，点击「开启声音」 |
| [WS-H264](./protocols/ws-h264)、[WS-H265](./protocols/ws-h265) | 私有头模式支持 G.711A、G.711U、AAC-LC | 选择 MEDIA_FRAME_S，查看音频编码与 WASM 输出路径 |

默认静音起播。HTTPS 页面请使用 HTTPS 或 WSS，跨域请求需要服务端允许当前来源。出现错误时请对照[错误码说明](./api/errors)。

## 试播 WS 私有头音视频

1. 根据设备的视频编码选择 **WS-H264** 或 **WS-H265**。将「私有头」设为 **MEDIA_FRAME_S**，按设备填写视频帧率。
2. 「音频」默认自动识别 203、207、208。也可以指定编码，或选择「不接收音频」只看画面。
3. 输入设备地址，点击「播放」，再点击「开启声音」。在「实时解码信息」中查看音频编码、采样率、声道和音频路径。

播放器默认自动识别大小端。需要强制按大端解析时，可在「配置」的「附加配置 JSON」中填入以下内容，然后重新播放。`source.rawPacketParser` 会整体替换表单生成的解析配置。

```json
{
  "source": {
    "rawPacketParser": { "type": "media-frame", "littleEndian": false },
    "receiveAudio": true
  }
}
```

纯视频请选择「跳过固定字节 · 仅视频」。直接发送 Annex-B 时填 0，带固定头时填实际字节数。其他私有协议可在业务代码中使用[自定义解析函数](./protocols/ws-media-frame#自定义解析函数)。

</div>
