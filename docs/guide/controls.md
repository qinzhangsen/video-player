# 播放控制与录制

以下函数复用[快速上手](./start)的 `player`。将它们绑定到应用自己的按钮，避免在页面加载时请求全屏或开启声音。

## 暂停与继续

```ts
function pause() { player.pause() }
function resume() { player.resume() }

const unsubscribe = player.on('state', state => {
  console.log('暂停按钮可用', state === 'playing')
})
// 移除控制栏时取消订阅
// unsubscribe()
```

使用 WebRTC 时，如果只想暂停本地媒体展示，可调用 `pauseMedia()` 和 `await resumeMedia()`。需要暂停服务端推流时请结合[控制通道](../webrtc-control)处理。

## 声音与画面

```ts
function enableAudio() {
  player.setVolume(0.6)
  player.unmute()
}

function rotate() {
  player.setRotate(player.getRotate() + 90)
}

function zoomIn() {
  player.setScale(player.getScale() + 0.25)
}

async function toggleFullscreen() {
  if (player.isFullscreen()) await player.quitFullscreen()
  else await player.fullscreen()
}
```

音量和静音是独立状态。WebRTC 需要在播放源中启用 `receiveAudio`，并确认服务端发送音轨。恢复原始画面可调用 `setRotate(0)` 和 `setScale(1)`。

## 截图

等画面出现后再截图。成功时播放器触发下载，也可以使用返回的 Blob 上传至自己的存储服务。

```ts
async function capture() {
  const result = await player.screenshot('cam01')
  if (!result) return
  console.log(result.width, result.height, result.blob.size)
}
```

跨域视频可能可以播放却无法导出像素。排查时先用同源文件验证。

## 录制

```ts
function startRecording() {
  const handle = player.startRecord('cam01')
  if (!handle) console.warn('录制未启动，请检查 error 事件')
}

async function finishRecording() {
  const result = await player.stopRecord()
  if (result) console.log(result.blob.type, result.blob.size)
}
```

浏览器需要支持相应的媒体捕获和 MediaRecorder 能力。停止后播放器会触发下载。切换候选画面或销毁实例之前，先等待 `stopRecord()` 完成。
