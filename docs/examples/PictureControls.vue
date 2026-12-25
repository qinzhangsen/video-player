<script setup lang="ts">
import { onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { Play, Pause, Square, Volume2, VolumeX, Camera, Circle, Maximize, RotateCw, RotateCcw, Scan, StretchHorizontal, Minus, Plus } from '@lucide/vue'
import type { Player, VideoFitMode } from 'hq-video-player'
import { describeTime } from './demoSession'

const props = defineProps<{ player: Player; status: string; muted: boolean; audioEnabled: boolean; recording: boolean; wall?: boolean }>()
const emit = defineEmits<{ stop: []; notice: [message: string]; finished: [] }>()
const fit = shallowRef<VideoFitMode>('contain')
const scale = shallowRef(props.player.getScale())
const rotation = shallowRef(props.player.getRotate())
const volume = shallowRef(props.player.getVolume())
const elapsed = shallowRef(0)
const busy = shallowRef(false)
let timer: ReturnType<typeof setInterval> | undefined

function setFit(value: VideoFitMode) {
  props.player.setFitMode(value)
  fit.value = value
}
function setScale(value: number) {
  props.player.setScale(Math.max(0.5, Math.min(3, value)))
  scale.value = props.player.getScale()
}
function setVolume(value: number) {
  if (!props.audioEnabled) return
  props.player.setVolume(value)
  volume.value = props.player.getVolume()
}
function rotate(value: number) {
  props.player.setRotate(value)
  rotation.value = props.player.getRotate()
}
function reset() {
  setFit('contain')
  rotate(0)
  setScale(1)
}
function toggle() {
  if (props.status === 'paused') props.player.resume()
  else props.player.pause()
}
async function capture() {
  try {
    if (!await props.player.screenshot('hq-video')) emit('notice', '截图失败，请检查视频首帧和跨域权限。')
  } catch (error) { emit('notice', String(error)) }
}
async function record() {
  if (busy.value) return
  busy.value = true
  try {
    if (props.recording) {
      clearInterval(timer)
      try {
        if (!await props.player.stopRecord()) emit('notice', '没有收到可保存的录像数据')
      } finally { emit('finished') }
    } else if (props.player.startRecord('hq-video')) {
      elapsed.value = 0
      const start = Date.now()
      timer = setInterval(() => { elapsed.value = (Date.now() - start) / 1000 }, 500)
    }
  } catch (error) { emit('notice', String(error)) }
  finally { busy.value = false }
}
async function fullscreen() {
  try {
    if (props.player.isFullscreen()) await props.player.quitFullscreen()
    else await props.player.fullscreen()
  } catch (error) { emit('notice', String(error)) }
}
function keyboard(e: KeyboardEvent) {
  if (e.ctrlKey || e.altKey || e.metaKey || e.repeat || e.defaultPrevented || e.isComposing) return
  if (document.querySelector('.VPLocalSearchBox') || (e.target instanceof HTMLElement &&
    (e.target.isContentEditable || e.target.closest('input,textarea,select,dialog') ||
     (e.code === 'Space' && e.target.closest('button,summary,a'))))) return
  const actions: Record<string, () => void> = {
    Space: toggle, KeyM: () => { if (props.audioEnabled) props.player.toggleMute() },
    KeyF: fullscreen, KeyS: capture, ArrowLeft: () => setVolume(volume.value - 0.05),
    ArrowRight: () => setVolume(volume.value + 0.05),
    Escape: () => { if (props.player.isFullscreen()) void fullscreen() },
  }
  const action = actions[e.code]
  if (action) { e.preventDefault(); action() }
}
onMounted(() => document.addEventListener('keydown', keyboard))
const offRotate = props.player.on('rotate', e => { rotation.value = e.rotate })
const offScale = props.player.on('scale', e => { scale.value = e.scale })
onBeforeUnmount(() => {
  offRotate()
  offScale()
  document.removeEventListener('keydown', keyboard)
  clearInterval(timer)
})
</script>

<template>
  <div class="tools">
    <div class="line">
      <button :title="status === 'paused' ? '继续' : '暂停'" :aria-label="status === 'paused' ? '继续' : '暂停'" @click="toggle">
        <Play v-if="status === 'paused'" fill="currentColor"/><Pause v-else fill="currentColor"/>
      </button>
      <button title="停止" aria-label="停止" :disabled="recording" @click="emit('stop')"><Square fill="currentColor"/></button>
      <button :disabled="!audioEnabled" :title="muted ? '开启声音' : '静音'" :aria-label="muted ? '开启声音' : '静音'" @click="player.toggleMute()">
        <VolumeX v-if="muted"/><Volume2 v-else/>
      </button>
      <input :value="volume" aria-label="音量" type="range" min="0" max="1" step="0.05" :disabled="!audioEnabled"
        @input="setVolume(Number(($event.target as HTMLInputElement).value))">
      <small>{{ Math.round(volume * 100) }}%</small>
      <i/>
      <button :disabled="!['playing','paused'].includes(status)" @click="capture"><Camera/>截图</button>
      <button v-if="!wall" :class="{ recording }" :disabled="busy || (!recording && status !== 'playing')" @click="record">
        <Circle class="rec-dot" fill="currentColor"/>{{ recording ? '结束 ' + describeTime(elapsed) : '录像' }}
      </button>
      <button title="全屏" aria-label="全屏" @click="fullscreen"><Maximize/></button>
    </div>
    <div class="line">
      <button :aria-pressed="fit === 'contain'" @click="setFit('contain')"><Scan/>等比</button>
      <button :aria-pressed="fit === 'stretch'" @click="setFit('stretch')"><StretchHorizontal/>拉伸</button>
      <button @click="rotate(rotation + 90)"><RotateCw/>旋转 {{ rotation }}°</button>
      <i/>
      <button aria-label="缩小" @click="setScale(scale - 0.1)"><Minus/></button>
      <small>{{ scale.toFixed(1) }}×</small>
      <button aria-label="放大" @click="setScale(scale + 0.1)"><Plus/></button>
      <button @click="reset"><RotateCcw/>复位</button>
    </div>
  </div>
</template>
