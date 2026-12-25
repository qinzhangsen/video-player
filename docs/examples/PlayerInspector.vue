<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import { Activity, Clock3, Keyboard, Radio, Stamp, Trash2, Cpu } from '@lucide/vue'
import type { Player, PlaybackTimeSnapshot, ResourceStateSnapshot } from 'hq-video-player'
import RtcPanel from './RtcPanel.vue'
import { describeTime } from './demoSession'

const props = defineProps<{
  player?: Player; backend: string; recording: boolean; status: string; logs: string[]
  resource?: ResourceStateSnapshot; local?: boolean
}>()
const emit = defineEmits<{ log: [message: string]; clear: [] }>()
const sections = [
  { name: '播放时间', icon: Clock3 }, { name: '水印', icon: Stamp }, { name: 'WebRTC 控制', icon: Radio },
  { name: '资源监控', icon: Cpu }, { name: '事件日志', icon: Activity }, { name: '快捷键', icon: Keyboard },
]
const tab = shallowRef('播放时间')
const watermark = shallowRef('')
const label = shallowRef('CAM-01')
const corner = shallowRef('top right')
const interval = shallowRef(1000)
const time = shallowRef<PlaybackTimeSnapshot>()
const position = shallowRef(0)
const duration = shallowRef(0)
const rate = shallowRef(1)
const heap = computed(() => props.resource?.browser.jsHeap)
let refresh: ReturnType<typeof setInterval> | undefined
function clearMark() {
  clearInterval(refresh)
  watermark.value = ''
}
function applyMark() {
  clearMark()
  const text = label.value.trim()
  if (!text) return
  const tick = () => { watermark.value = text + (interval.value ? '  ' + new Date().toLocaleTimeString() : '') }
  tick()
  if (interval.value) refresh = setInterval(tick, Math.max(100, interval.value))
}
watch(() => props.player, (p, _, cleanup) => {
  clearMark()
  rate.value = 1
  time.value = undefined
  position.value = duration.value = 0
  if (!p) return
  tab.value = props.local ? 'WebRTC 控制' : '播放时间'
  const timer = setInterval(() => {
    time.value = p.getPlaybackTime()
    const video = p.container.getVideoElement()
    const mp4 = p.getActiveBackend() === 'native-mp4'
    duration.value = mp4 && video && Number.isFinite(video.duration) ? video.duration : 0
    position.value = mp4 && video ? video.currentTime : p.getCurrentTime()
  }, 300)
  cleanup(() => clearInterval(timer))
}, { immediate: true })
function seek(event: Event) {
  const v = props.player?.container.getVideoElement()
  if (v && duration.value) v.currentTime = Number((event.target as HTMLInputElement).value)
}
function speed() {
  const v = props.player?.container.getVideoElement()
  if (v && duration.value) v.playbackRate = rate.value
}
onBeforeUnmount(clearMark)
</script>

<template>
  <section class="inspector surface">
    <div class="choices" aria-label="调试工具">
      <button v-for="item in sections" :key="item.name" :aria-pressed="tab === item.name" @click="tab = item.name">
        <component :is="item.icon"/>{{ item.name }}
      </button>
    </div>
    <div v-if="tab === '播放时间'" class="line">
      <Clock3/><strong>{{ describeTime(position) }}</strong>
      <template v-if="duration">
        <input class="seek" aria-label="播放进度" type="range" :value="position" min="0" :max="duration" step="0.1" @input="seek">
        <span>{{ describeTime(duration) }}</span>
        <select v-model="rate" aria-label="播放速度" @change="speed">
          <option v-for="n in [0.5,1,1.25,1.5,2]" :key="n" :value="n">{{ n }}×</option>
        </select>
      </template>
      <span>画面 PTS　{{ time?.pts == null ? '—' : Math.round(time.pts) + ' ms' }}</span>
      <span>显示时间　{{ time?.displayTimeMs == null ? '—' : Math.round(time.displayTimeMs) + ' ms' }}</span>
      <span v-if="!duration">FLV 原始 PTS　{{ time?.rawFlvPtsMs ?? '—' }}</span>
      <span>录像时间　{{ time?.recordingTimeMs ? new Date(time.recordingTimeMs).toLocaleString() : '—' }}</span>
    </div>
    <div v-if="tab === '水印'" class="line">
      <label>文字<input v-model="label" maxlength="80"></label>
      <label>位置<select v-model="corner"><option value="top right">右上</option><option value="top left">左上</option><option value="bottom right">右下</option><option value="bottom left">左下</option></select></label>
      <label>时钟间隔 (ms) <input v-model.number="interval" type="number" min="0" max="60000" step="100" style="width:92px"></label>
      <button :disabled="!player" @click="applyMark">设置水印</button>
      <button @click="clearMark">清除</button>
      <small>0 为静态文字，仅叠加在预览画面上。</small>
    </div>
    <Teleport v-if="player && watermark" :to="player.container.root">
      <span class="hq-mark" :class="corner">{{ watermark }}</span>
    </Teleport>
    <div v-show="tab === 'WebRTC 控制'">
      <RtcPanel v-if="player" :key="player.playerId" :player="player" :backend="backend" :recording="recording" :status="status" @log="emit('log', $event)"/>
      <p v-else>点击「本地试播」体验设备控制，或连接 MSE 主路后切换到 WebRTC。</p>
    </div>
    <div v-if="tab === '资源监控'" class="line">
      <strong>{{ resource?.level ?? '等待采样' }}</strong>
      <span>JS 堆 {{ heap ? (heap.usedBytes / 1048576).toFixed(1) + ' MB' : '—' }}</span>
      <span>主线程延迟 {{ resource?.browser.eventLoop.lagMs.toFixed(1) ?? '—' }} ms</span>
      <span>长任务 {{ resource?.browser.eventLoop.longTaskCount ?? '—' }}</span>
      <span>新增通道 {{ resource ? resource.canStart ? '可用' : '受限' : '—' }}</span>
      <span>建议码流 {{ resource?.recommendedVariant ?? '—' }}</span>
    </div>
    <div v-if="tab === '事件日志'" class="events">
      <button @click="emit('clear')"><Trash2/>清空</button>
      <pre>{{ logs.join('\n') || '暂无事件' }}</pre>
    </div>
    <div v-if="tab === '快捷键'" class="line">
      <span v-for="(action,key) in {Space:'暂停 / 继续',M:'静音',F:'全屏',Esc:'退出全屏',S:'截图','← / →':'音量'}" :key="key"><kbd>{{ key }}</kbd> {{ action }}</span>
    </div>
  </section>
</template>

<style scoped>
.hq-mark { pointer-events:none; position:absolute; z-index:5; color:white; background:#0005; padding:4px 10px; border-radius:4px; font:500 14px/1.6 system-ui; max-width:90%; overflow-wrap:anywhere; }
.top { top:14px; } .right { right:14px; } .bottom { bottom:14px; } .left { left:14px; }
.seek { flex:1; min-width:120px; }
.events pre { max-height:210px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; font-size:12px; }
.events button { float:right; }
</style>
