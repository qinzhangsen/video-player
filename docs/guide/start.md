# 快速上手

`hq-video-player` 是浏览器端 TypeScript 库。每个窗口创建一个 `Player`，由应用提供容器和控制按钮。

已有播放地址？打开[在线 Demo](../demo)，切换协议并检查实际播放状态。

## 安装

::: code-group

```sh [pnpm]
pnpm add hq-video-player
```

```sh [npm]
npm install hq-video-player
```

```sh [yarn]
yarn add hq-video-player
```

:::

MSE 播放器已打入库产物，无需额外安装工作区包或导入样式表。

## 播放第一个文件

把浏览器可解码的 MP4 放在站点的 `/demo.mp4`。先给容器设置高度，再在 DOM 挂载后创建实例。

```html
<div id="preview" style="width:100%; aspect-ratio:16/9"></div>
```

```ts
import { Player } from 'hq-video-player'

const player = new Player({ container: '#preview', isLive: false })
player.on('error', ({ code, message }) => console.error(code, message))
player.on('state', state => console.log(state))
player.play('/demo.mp4')
```

`play()` 返回 `void`。通过 `state` 观察是否进入 `playing`，再次调用 `play()` 可以换源。离开页面或移除容器前调用 `player.destroy()`。

## Vue 3 示例

选择本地文件即可试播，文件只在浏览器中读取。默认静音，点击「切换静音」开启声音。示例使用 Vue 3.5 的 `useTemplateRef`，在用户选取文件后加载播放器，适用于服务端渲染页面。

<script setup>
import LocalPlayer from '../examples/LocalPlayer.vue'
</script>

<LocalPlayer />

::: details 查看完整 Vue 源码
<<< ../examples/LocalPlayer.vue
:::

本地文件生成的 `blob:` 地址没有扩展名，示例显式声明了 `protocol: 'mp4'`。如果接入摄像头，请按[选择播放源](./sources)配置直播协议。
