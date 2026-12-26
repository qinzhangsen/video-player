<script setup lang="ts">
import { Play, Radio, SlidersHorizontal, Link2, FileVideo } from '@lucide/vue'
import type { DemoRequest } from './demoSession'
import { computed, reactive, shallowRef } from 'vue'
import { withBase } from 'vitepress'
import type { PlayerOptions, RawAudioCodec, SourceOptions, SourceProtocol, WebRtcAudioCodec } from 'hq-video-player'
import { protocols } from '../.vitepress/protocols'

type Backend = NonNullable<PlayerOptions['decoderBackend']>
const props = defineProps<{ loading: boolean; active: boolean; locked?: boolean; wall?: boolean }>()
const emit = defineEmits<{
  play: [request: DemoRequest]
  switchDecoder: [backend: Backend]
  reset: []
}>()

const hints: Record<SourceProtocol, string> = {
  'ws-flv': 'wss://media.example.com/live/cam01.flv',
  'http-flv': 'https://media.example.com/live/cam01.flv',
  'ws-h264': 'wss://media.example.com/raw/h264/cam01',
  'ws-h265': 'wss://media.example.com/raw/h265/cam01',
  webrtc: 'https://media.example.com/index/api/webrtc?app=live&stream=cam01&type=play',
  mp4: 'https://media.example.com/video.mp4',
}
const protocol = shallowRef<SourceProtocol>('ws-flv')
const backend = shallowRef<Backend>('auto')
const backends = [
  { value: 'auto', label: '自动选择' },
  { value: 'mse', label: 'MSE · 浏览器解码' },
  { value: 'webcodecs-hw', label: 'WebCodecs · 硬解优先' },
  { value: 'webcodecs-sw', label: 'WebCodecs · 软解优先' },
  { value: 'wasm-ffmpeg', label: 'FFmpeg WASM · 软解' },
] as const

function changeBackend(event: Event) {
  backend.value = (event.target as HTMLSelectElement).value as Backend
  if (props.active && !props.wall) emit('switchDecoder', backend.value)
}
const url = shallowRef('')
const file = shallowRef<File>()
const signaling = shallowRef<'zlm-sdk' | 'whep' | 'local'>('zlm-sdk')
const audio = shallowRef<'auto' | 'off' | WebRtcAudioCodec>('auto')
const audioOptions = {
  auto: '自动协商',
  opus: 'Opus',
  pcma: 'PCMA · G.711 A-law',
  pcmu: 'PCMU · G.711 μ-law',
  off: '不接收音频',
}
const header = shallowRef(28)
const packetMode = shallowRef<'fixed' | 'media-frame'>('fixed')
const rawAudio = shallowRef<'auto' | 'off' | RawAudioCodec>('auto')
const fps = shallowRef(25)
const raw = computed(() => protocol.value === 'ws-h264' || protocol.value === 'ws-h265')
const hint = computed(() => protocol.value === 'webrtc' && signaling.value === 'whep'
  ? 'https://media.example.com/live/cam01/whep' : hints[protocol.value])

function select(value: SourceProtocol) {
  if (protocol.value === value) return
  emit('reset')
  protocol.value = value
  signaling.value = 'zlm-sdk'
  config.extra = error.value = ''
  backend.value = 'auto'
  url.value = ''
  file.value = undefined
}

function chooseFile(event: Event) {
  const input = event.target as HTMLInputElement
  file.value = input.files?.[0]
  if (file.value) url.value = ''
  input.value = ''
}

const expanded = shallowRef(false)
const local = computed(() => protocol.value === 'webrtc' && signaling.value === 'local')
const flv = computed(() => ['ws-flv', 'http-flv'].includes(protocol.value))
const error = shallowRef('')
const config = reactive({
  preferred: 'h264' as 'h264' | 'h265', control: false, fallback: '', ice: '', start: '', end: '',
  reconnect: true, attempts: 5, delay: 2000, heartbeat: 2000, timeout: 5000, first: 8000,
  live: true, liveSync: false, chasing: false, buffer: 0.2, stash: true, worker: true, debug: false,
  videoRender: false, sound: 'auto' as PlayerOptions['audioMode'], extra: '',
})
function demo() {
  select('webrtc')
  signaling.value = 'local'
  submit()
}
defineExpose({ demo })

function submit() {
  error.value = ''
  const source: SourceOptions = { protocol: protocol.value, url: url.value.trim() }
  if (raw.value) {
    source.frameRate = fps.value
    if (packetMode.value === 'media-frame') {
      const codec = rawAudio.value
      source.receiveAudio = codec !== 'off'
      source.rawPacketParser = {
        type: 'media-frame',
        audioCodec: codec === 'auto' || codec === 'off' ? undefined : codec,
      }
    } else {
      source.rawPacketHeaderBytes = header.value
    }
  } else if (protocol.value === 'webrtc') {
    source.preferredCodec = config.preferred
    source.dataChannelControl = { enabled: config.control || local.value }
    source.firstFrameTimeoutMs = config.first
    if (config.ice) source.iceServers = [{ urls: config.ice }]
    if (config.fallback) source.fallback = { protocol: 'ws-flv', url: config.fallback, receiveAudio: audio.value !== 'off' }
    if (signaling.value !== 'local') source.signaling = signaling.value
    source.receiveAudio = audio.value !== 'off'
    if (audio.value !== 'auto' && audio.value !== 'off') source.preferredAudioCodec = audio.value
  }
  if (flv.value) source.receiveAudio = config.sound !== 'disabled'
  source.autoReconnect = config.reconnect
  source.maxReconnectAttempts = config.attempts
  source.reconnectDelayMs = config.delay
  if (config.start) {
    if (config.end && config.end <= config.start) { error.value = '结束时间应晚于开始时间'; return }
    source.playback = { startTime: Date.parse(config.start), endTime: config.end ? Date.parse(config.end) : undefined }
  }
  try {
    const extra = config.extra.trim() ? JSON.parse(config.extra) : {}
    if (!extra || Array.isArray(extra) || typeof extra !== 'object') throw new Error('请输入 JSON 对象')
    const options = {
      isLive: protocol.value !== 'mp4' && config.live, heartbeat: config.heartbeat, timeout: config.timeout,
      videoBuffer: config.buffer, wcsUseVideoRender: config.videoRender, debug: config.debug,
      audioMode: flv.value ? config.sound : 'auto', ...extra.player,
      mse: { enableStashBuffer: config.stash, enableWorkerForMSE: config.worker, liveSync: config.liveSync,
        liveBufferLatencyChasing: config.chasing, ...extra.player?.mse },
      decoderBackend: backend.value, decoderMode: backend.value === 'webcodecs-hw' ? 'hardware' : 'auto',
    }
    emit('play', {
      options, file: file.value, local: local.value,
      source: local.value ? { protocol: 'webrtc', url: 'local://demo', autoReconnect: false, dataChannelControl: { enabled: true } }
        : { ...source, ...extra.source, url: source.url, protocol: source.protocol },
    })
  } catch (e) { error.value = String(e) }
}
</script>

<template>
  <form class="source-form surface" @submit.prevent="submit">
    <fieldset :disabled="locked || loading">
    <div class="choices" aria-label="播放协议" role="group">
      <button v-for="item in protocols" :key="item.text" type="button"
        :aria-pressed="protocol === item.text.toLowerCase()" :disabled="loading"
        @click="select(item.text.toLowerCase() as SourceProtocol)">{{ item.text }}</button>
      <button type="button" class="try" @click="demo"><Radio/>本地试播</button>
    </div>
    <div v-if="protocol === 'webrtc'" class="row">
      <label>信令方式
        <select v-model="signaling">
          <option value="zlm-sdk">ZLMediaKit</option>
          <option value="whep">WHEP</option><option value="local">本地对端</option>
        </select>
      </label>
      <label v-if="!local">音频偏好
        <select v-model="audio">
          <option v-for="(label, value) in audioOptions" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
    </div>
    <div v-if="raw" class="row">
      <label>私有头
        <select v-model="packetMode">
          <option value="fixed">跳过固定字节 · 仅视频</option>
          <option value="media-frame">MEDIA_FRAME_S</option>
        </select>
      </label>
      <label v-if="packetMode === 'fixed'">每包跳过字节数<input v-model.number="header" type="number" required min="0"></label>
      <label v-else>音频
        <select v-model="rawAudio">
          <option value="auto">自动识别</option>
          <option value="pcma">PCMA · G.711 A-law</option>
          <option value="pcmu">PCMU · G.711 μ-law</option>
          <option value="aac">AAC-LC</option>
          <option value="off">不接收音频</option>
        </select>
      </label>
      <label>帧率 (fps)<input v-model.number="fps" type="number" required min="1" max="240" step="any"></label>
    </div>
    <div class="address">
      <div class="url-box"><Link2/>
      <span v-if="local">本地 WebRTC 测试画面 · 不使用摄像头</span>
      <input v-else v-model.trim="url" class="url" aria-label="播放地址" type="url" :required="!file"
        :pattern="protocol.startsWith('ws-') ? 'wss?://.+' : 'https?://.+'"
        :title="protocol.startsWith('ws-') ? '请输入 ws 或 wss 地址' : '请输入 http 或 https 地址'"
        :placeholder="file?.name || hint" autocomplete="off" @input="file = undefined"></div>
      <label v-if="protocol === 'mp4'" class="file"><FileVideo/>本地文件
        <input type="file" accept="video/mp4,.mp4" @change="chooseFile">
      </label>
      <select v-if="protocol === 'ws-flv'" aria-label="解码方式" title="切换解码方式将重连当前流" :value="backend" @change="changeBackend">
        <option v-for="item in backends" :key="item.value" :value="item.value">{{ item.label }}</option>
      </select>
      <button class="primary" type="submit"><Play fill="currentColor"/>{{ loading ? '加载中' : active ? '重新播放' : '播放' }}</button>
      <button type="button" :aria-expanded="expanded" @click="expanded = !expanded"><SlidersHorizontal/>配置</button>
    </div>
    <section v-if="expanded" class="config">
      <div class="fields">
        <template v-if="protocol === 'webrtc' && !local">
          <label>视频编码偏好<select v-model="config.preferred"><option value="h264">H.264</option><option value="h265">H.265</option></select></label>
          <label>WS-FLV 回退地址<input v-model.trim="config.fallback" placeholder="wss://…"></label>
          <label>ICE 服务器<input v-model.trim="config.ice" placeholder="stun:…"></label>
          <label>首帧超时 (ms)<input v-model.number="config.first" type="number" min="1"></label>
        </template>
        <template v-if="flv">
          <label>音频路径<select v-model="config.sound"><option v-for="mode in ['auto','native','wasm','disabled']" :key="mode">{{ mode }}</option></select></label>
          <label>目标缓冲 (s)<input v-model.number="config.buffer" type="number" step="0.05" min="0"></label>
        </template>
        <label>心跳间隔 (ms)<input v-model.number="config.heartbeat" type="number" min="0"></label>
        <label>心跳超时 (ms)<input v-model.number="config.timeout" type="number" min="1"></label>
        <template v-if="protocol !== 'mp4' && !local">
          <label>重连上限 · 0 为无限<input v-model.number="config.attempts" type="number" min="0"></label>
          <label>重连延迟 (ms)<input v-model.number="config.delay" type="number" min="0"></label>
        </template>
        <label>回放起点<input v-model="config.start" type="datetime-local" step="1"></label>
        <label>回放终点<input v-model="config.end" type="datetime-local" step="1"></label>
      </div>
      <div class="line">
        <label v-if="protocol !== 'mp4' && !local"><input v-model="config.reconnect" type="checkbox">自动重连</label>
        <label v-if="protocol === 'webrtc' && !local"><input v-model="config.control" type="checkbox">设备控制通道</label>
        <template v-if="flv">
          <label><input v-model="config.live" type="checkbox">直播模式</label>
          <label><input v-model="config.liveSync" type="checkbox">变速追帧</label>
          <label><input v-model="config.chasing" type="checkbox">跳转追帧</label>
          <label><input v-model="config.stash" type="checkbox">输入缓冲</label>
          <label><input v-model="config.worker" type="checkbox">MSE Worker</label>
          <label v-if="protocol === 'ws-flv'"><input v-model="config.videoRender" type="checkbox">WebCodecs 视频输出</label>
        </template>
        <label><input v-model="config.debug" type="checkbox">调试日志</label>
        <a :href="withBase('/protocols/' + protocol + '.html')">协议说明 ↗</a>
      </div>
      <label>附加配置 JSON · 重新播放后生效
        <textarea v-model="config.extra" rows="2" placeholder='{"player":{"mse":{"liveSyncMaxLatency":1.5}},"source":{"iceServers":[]}}'></textarea>
      </label>
    </section>
    <div v-if="error" class="failure" role="alert">{{ error }}</div>
    </fieldset>
  </form>
</template>
