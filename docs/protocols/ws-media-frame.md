# WS 私有头音视频

`ws-h264` 和 `ws-h265` 都支持同一 WebSocket 交替发送音频和视频。每条二进制消息包含一个完整的协议包。使用内置解析器时，传输 Worker 负责分流。视频仍由 JMuxer 和 MSE 播放，音频由现有 FFmpeg WASM 解码为 PCM。

## 使用 MEDIA_FRAME_S

```ts
import { Player } from 'hq-video-player'

const player = new Player({ container: '#preview' })
player.play({
  protocol: 'ws-h264', // H.265 改用 ws-h265
  url: 'wss://media.example.com/cam01',
  rawPacketParser: { type: 'media-frame' },
  frameRate: 25,
  receiveAudio: true,
})
// 在用户点击事件中解除默认静音
document.querySelector('#sound')?.addEventListener('click', () => player.unmute())
```

部署时需提供 `/decoder.js` 和 `/decoder.wasm`，路径可通过 [Player 配置](../api/options#解码后端)修改。在[在线 Demo](../demo#试播-ws-私有头音视频)中选择对应的 WS 协议，将「私有头」设为「MEDIA_FRAME_S」，再将「音频」设为「自动识别」。

| byFrameType | byEncodeType | 处理方式 |
| --- | --- | --- |
| 1 直播、2 回放 | 1 H.264、2 H.265 | 按所选协议校验，传入 Annex-B 视频 |
| 4 音频 | 203 G.711A、207 G.711U | 按头中采样率和声道数配置解码器 |
| 4 音频 | 208 AAC-LC | 单个 ADTS 帧或无 ADTS 的 AAC 访问单元 |
| 3、5、6 及其他类型 | 任意 | 忽略 |

不支持的音频编码、视频协议不匹配或包长度错误会触发非致命的 `DEMUXER_ERROR`，该包会被丢弃。关闭 `receiveAudio` 时仍会过滤音频。省略 `rawPacketParser` 则沿用原有的纯视频模式，按 `rawPacketHeaderBytes` 跳过固定长度。

### 协议约定

固定头长 28 字节。每条消息默认依次包含固定头、扩展区和载荷，总字节数应为 `28 + wExtSize + dwDataLen`。扩展区后置或长度包含扩展区时，请调整[解析配置](../api/options#ws-私有头解析配置)。

播放器按消息长度和可选的魔术字自动判断大小端，同一连接的长度、时间戳和采样率使用相同字节序。两种读法均匹配时暂按小端读取，直到能唯一判断。重连后重新识别。已知设备为大端时可以指定 `littleEndian: false`。

| 字节偏移 | 字段 | 解析方式 |
| --- | --- | --- |
| 0–1 | wMagic | 设置 `magic` 后才校验 |
| 4–7 | dwDataLen | 无符号 32 位长度，默认只计算载荷 |
| 8、10 | byFrameType、byEncodeType | 先判断帧类型，再按编码编号分流 |
| 16–19 | dwTimeStamp | 无符号 32 位毫秒时间戳，支持计数器回绕 |
| 20、22–23 | byChnCnt、wSampleRate | 音频包读取声道数（1 或 2）和采样率（Hz） |
| 24–25 | wExtSize | 扩展区字节数 |

内置解析器不校验 `byCheckSum`。需要过滤通道、检查版本或校验和时，请使用下方回调。

内置解析器只在第一包视频到达后发送音频包，以该视频的时间戳作为零点。音视频应共用毫秒时钟，`frameRate` 应与实际视频帧率一致。G.711 沿用播放器的固定块播放队列。

以下为可选配置示例，按实际设备修改。

```ts
const rawPacketParser = {
  type: 'media-frame',
  littleEndian: false, // 大端设备
  magic: 0x1234, // 可选，换为实际魔术字
  extensionPosition: 'after', // 扩展在载荷之后
  lengthIncludesExtension: true, // dwDataLen 含扩展区
  audioCodec: { 203: 'pcma', 207: 'pcmu', 208: 'aac' }, // 也可固定为 'pcma'
} as const
```

裸 AAC 默认根据采样率和声道数生成 AAC-LC 的 AudioSpecificConfig，也可通过 `aacConfig` 传入配置字节的 ArrayBuffer。

## 自定义解析函数

函数在主线程同步执行，接收未裁剪的完整消息，不会再跳过 `rawPacketHeaderBytes`。返回视频或音频对象，返回 `null` 则忽略。下面示例使用自定义 5 字节头，第一个字节表示类型，随后 4 字节是小端毫秒时间戳。

```ts
import type { RawPacketParser } from 'hq-video-player'

const parse: RawPacketParser = (bytes) => {
  if (bytes.length <= 5) return null
  const pts = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1, true)
  const data = bytes.subarray(5)
  if (bytes[0] === 1) return { type: 'video', pts, data }
  if (bytes[0] === 4) {
    return { type: 'audio', pts, data, codec: 'pcma', sampleRate: 8000, numberOfChannels: 1 }
  }
  return null
}

player.play({
  protocol: 'ws-h265',
  url: 'wss://media.example.com/custom',
  receiveAudio: true,
  rawPacketParser: parse,
})
```
