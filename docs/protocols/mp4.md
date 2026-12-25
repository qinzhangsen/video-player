# MP4

通过浏览器原生 video 播放文件。保留默认的 `decoderBackend: 'auto'`，可播放的音视频编码取决于浏览器和设备。

## 播放远程录像

```ts
import { Player } from 'hq-video-player'

const player = new Player({ container: '#preview', isLive: false })
player.play('https://media.example.com/records/cam01.mp4')

// 换成没有扩展名的下载地址时，明确指定协议
// player.play({ protocol: 'mp4', url: '/records/42' })
```

## 本地试播

选择本地 MP4 文件，数据只在当前浏览器读取。更换文件或退出页面时会释放对象地址。

<script setup>
import LocalPlayer from '../examples/LocalPlayer.vue'
</script>

<LocalPlayer />

::: details 查看 Vue 源码
<<< ../examples/LocalPlayer.vue
:::

## 播放受限

默认静音起播。如果浏览器拦截自动播放，点击「继续」再试。能够播放但无法截图时，请检查视频是否跨域以及媒体响应的跨域配置。
