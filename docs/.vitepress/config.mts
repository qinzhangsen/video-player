import { defineConfig } from 'vitepress'
import { fileURLToPath } from 'node:url'
import app from '../../vite.config'
import { protocols } from './protocols'

const protocolLinks = protocols.map(({ text, link }) => ({ text, link }))
const protocolGuides = [...protocolLinks, { text: 'WS 私有头音视频', link: '/protocols/ws-media-frame' }]

const guide = [
  { text: '快速上手', link: '/guide/start' },
  { text: '在线 Demo', link: '/demo' },
  { text: '协议选型', link: '/guide/sources' },
  { text: '播放控制与录制', link: '/guide/controls' },
  { text: '多路监控墙', link: '/guide/wall' },
]
const api = [
  { text: 'Player 配置', link: '/api/options' },
  { text: '方法与事件', link: '/api/player' },
  { text: '错误排查', link: '/api/errors' },
]

export default defineConfig({
  lang: 'zh-CN',
  title: 'HQ Video Player',
  head: [['link', { rel: 'icon', href: '/mark.svg' }]],
  description: '从单路 MP4 到多路直播监控，使用 TypeScript 接入浏览器视频播放。',
  vite: {
    resolve: { alias: [
      { find: /^hq-video-player$/, replacement: fileURLToPath(new URL('../../src/index.ts', import.meta.url)) },
      ...(Array.isArray(app.resolve?.alias) ? app.resolve.alias : []),
    ] },
    define: app.define,
    worker: { format: 'es' },
    optimizeDeps: {
      // 首次选择文件时动态导入播放器，提前优化依赖，避免开发服务器重载并丢失选择。
      include: ['jmuxer', 'mp4box', '@lucide/vue', '@hq-video/mse-player > events'],
      exclude: [...(app.optimizeDeps?.exclude ?? []), 'hq-video-player'],
    },
    plugins: [{
      name: 'docs-dev-favicon',
      apply: 'serve',
      configureServer(server) {
        // 开发模式下浏览器可能先于 VitePress 注入 head 请求默认图标。
        server.middlewares.use('/favicon.ico', (_req, res) => {
          res.writeHead(302, { Location: '/mark.svg' })
          res.end()
        })
      },
    }, {
      name: 'docs-browser-player',
      enforce: 'pre',
      async resolveId(id, importer, options) {
        // 文档由静态服务器托管，可独立加载 Worker，库构建仍保持单文件。
        if (id.endsWith('?worker&inline') && importer) {
          return this.resolve(id.replace('?worker&inline', '?worker'), importer, {
            ...options, skipSelf: true,
          })
        }
        // 仅 JMuxer 的 Node createStream() 路径依赖 Duplex。
        if (id === 'stream' && importer?.includes('/jmuxer/')) return '\0jmuxer-browser-stream'
        return null
      },
      load(id) {
        if (id === '\0jmuxer-browser-stream') {
          return 'export class Duplex { constructor() { throw new Error("JMuxer.createStream requires Node.js") } }'
        }
        return null
      },
    }],
  },
  themeConfig: {
    logo: '/mark.svg',
    nav: [
      { text: '指南', link: '/guide/start', activeMatch: '^/guide/' },
      { text: '在线 Demo', link: '/demo' },
      { text: '播放协议', items: protocolGuides, activeMatch: '^/protocols/' },
      { text: 'API', link: '/api/options', activeMatch: '^/api/' },
      { text: '进阶', link: '/webrtc-candidate', activeMatch: '^/webrtc-' },
    ],
    sidebar: [
      { text: '使用指南', items: guide },
      { text: '播放协议', items: protocolGuides },
      { text: 'WebRTC 进阶', items: [
        { text: '从 MSE 切换到 WebRTC', link: '/webrtc-candidate' },
        { text: 'DataChannel 控制', link: '/webrtc-control' },
      ] },
      { text: 'API 参考', items: api },
    ],
    search: { provider: 'local', options: { locales: { root: { translations: {
      button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
      modal: { noResultsText: '未找到相关内容', resetButtonTitle: '清空搜索', footer: {
        selectText: '选择', navigateText: '切换', closeText: '关闭',
      } },
    } } } } },
    outline: { label: '本页目录', level: [2, 3] },
    docFooter: { prev: '上一篇', next: '下一篇' },
    sidebarMenuLabel: '菜单',
    returnToTopLabel: '返回顶部',
    darkModeSwitchLabel: '外观',
    footer: { message: '基于 MIT 许可发布' },
  },
})
