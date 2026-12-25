# 多路监控墙

为每个窗口分配独立的容器和播放器。下面的示例用两个窗口并排播放，切换页面时调用返回的清理函数。

```html
<div id="wall" style="display:grid; grid-template-columns:repeat(2,1fr); gap:8px">
  <div id="cam01" style="aspect-ratio:16/9"></div>
  <div id="cam02" style="aspect-ratio:16/9"></div>
</div>
```

```ts
import { Player } from 'hq-video-player'

function mountWall(ids: string[]) {
  const players: Player[] = []
  const dispose = () => players.splice(0).forEach(p => p.destroy())

  try {
    for (const id of ids) {
      const player = new Player({
        container: '#' + id,
        muted: true,
        mse: {
          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 30,
          autoCleanupMinBackwardDuration: 10,
          liveSync: true,
        },
      })
      players.push(player)
      player.on('error', ({ code, message }) => console.error(id, code, message))
      player.play('wss://media.example.com/live/' + id + '.flv')
    }
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}

const disposeWall = mountWall(['cam01', 'cam02'])
// 在页面卸载时调用 disposeWall()
```

## 控制资源占用

- 示例将历史缓冲清理阈值设为 30 秒，清理后保留 10 秒。若业务需要较长回看窗口，请相应调大。
- 先用低码率子码流铺满小窗口，放大时只对选中的实例调用 `play(主码流地址)`。其他窗口继续静音。
- 分页时销毁移出视图的实例。只隐藏 DOM 仍可能占用网络和解码资源。

## 定位单路卡顿

给每路的 `stats`、`state` 和 `error` 事件附加窗口 ID。先比较单路与多路的表现，再逐步增加窗口数。若低码率 FLV 成批出帧，可在单路尝试 `mse.enableStashBuffer: false` 做对照。

需要从低开销预览切到 WebRTC 时，参考[多路候选调度](../webrtc-candidate)。
