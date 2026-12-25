<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, useTemplateRef } from 'vue'
import type { MediaStats, Player, ResourceGovernor, ResourceStateSnapshot, PlayerStats, SourceOptions } from 'hq-video-player'
import TrackWorker from './mp4Tracks?worker'
import { LayoutGrid, Monitor, Play, CircleHelp } from '@lucide/vue'
import { openSession, type Backend, type DemoRequest, type Session } from './demoSession'
import PlayerInspector from './PlayerInspector.vue'
import MonitorWall from './MonitorWall.vue'
import './playground.css'
import SourceForm from './SourceForm.vue'
import PictureControls from './PictureControls.vue'
import StreamDetails from './StreamDetails.vue'

const form = useTemplateRef<InstanceType<typeof SourceForm>>('form')
const wall = shallowRef(false)
const local = shallowRef(false)
const logs = shallowRef<string[]>([])
const resource = shallowRef<ResourceStateSnapshot>()
const recording = shallowRef(false)
let session: Session | undefined
let governor: ResourceGovernor | undefined
let last: DemoRequest | undefined
let generation = 0

function log(message: string) {
  logs.value = [new Date().toLocaleTimeString() + '　' + message, ...logs.value].slice(0, 100)
}
function setMode(multi: boolean) {
  if (multi === wall.value || recording.value) return
  stop()
  wall.value = multi
}
const screen = useTemplateRef<HTMLDivElement>('screen')
const player = shallowRef<Player>()
const source = shallowRef<SourceOptions>()
const muted = shallowRef(true)
const loading = shallowRef(false)
const status = shallowRef('未播放')
const backend = shallowRef('')
const failure = shallowRef('')
const stats = shallowRef<PlayerStats>()
const quality = shallowRef<{ frames?: number; dropped?: number; fps?: number; buffer?: number }>({})
const mp4Tracks = shallowRef<MediaStats | null>()
const audioEnabled = computed(() => source.value?.protocol === 'mp4'
  ? mp4Tracks.value?.hasAudio !== false
  : !!source.value?.receiveAudio && stats.value?.media?.hasAudio !== false)
let trackWorker: Worker | undefined


function inspectMp4(input: File | string) {
  try {
    const worker = trackWorker = new TrackWorker()
    const finish = (result: MediaStats | null) => {
      if (worker !== trackWorker) return
      mp4Tracks.value = result
      worker.terminate()
      trackWorker = undefined
    }
    worker.onmessage = event => finish(event.data)
    worker.onerror = () => finish(null)
    worker.postMessage(input)
  } catch {
    trackWorker?.terminate()
    trackWorker = undefined
    mp4Tracks.value = null
  }
}

function stop() {
  trackWorker?.terminate()
  trackWorker = undefined
  mp4Tracks.value = undefined
  generation++
  loading.value = local.value = recording.value = false
  last = undefined
  session?.dispose()
  session = undefined
  governor?.stop()
  governor = undefined
  resource.value = undefined
  player.value = undefined
  source.value = undefined
  muted.value = true
  status.value = '未播放'
  failure.value = backend.value = ''
  stats.value = undefined
  quality.value = {}
}

function observe(instance: Player) {
  let previous: VideoPlaybackQuality | undefined
  let canvasSample: { time: number; frames: number } | undefined
  instance.on('state', state => {
    log('播放状态 · ' + state)
    status.value = state
    if (state === 'playing') failure.value = ''
    if (state === 'reconnecting') {
      stats.value = undefined
      previous = undefined
      canvasSample = undefined
      quality.value = {}
    }
  })
  instance.on('volume', event => { muted.value = event.muted })
  instance.on('backendChange', event => {
    backend.value = event.backend
    log('解码后端 · ' + event.backend)
  })
  instance.on('handover', event => {
    log('切换画面 · ' + event.active)
    backend.value = instance.getActiveBackend() ?? ''
    stats.value = undefined
    quality.value = {}
    previous = undefined
  })
  instance.on('streamEnd', () => log('媒体流结束'))
  instance.on('recordStart', () => {
    recording.value = true
    log('开始录像')
  })
  instance.on('recordStop', file => {
    recording.value = false
    log('保存录像 · ' + file.suggestedFilename + ' · ' + (file.blob.size / 1024).toFixed(1) + ' KB')
    setTimeout(() => URL.revokeObjectURL(file.url), 30000)
  })
  instance.on('screenshot', file => {
    log('已截图 · ' + file.width + ' × ' + file.height)
    setTimeout(() => URL.revokeObjectURL(file.url), 30000)
  })
  instance.on('stats', snapshot => {
    if (instance !== player.value) return
    stats.value = snapshot
    if (snapshot.currentSource) source.value = snapshot.currentSource
    backend.value = instance.getActiveBackend() ?? snapshot.decoder?.backend ?? ''
    const video = instance.container.getVideoElement()
    const current = video?.getVideoPlaybackQuality?.()
    const sample: typeof quality.value = {}
    if (current) {
      sample.frames = current.totalVideoFrames
      sample.dropped = current.droppedVideoFrames
      if (previous && current.creationTime > previous.creationTime && current.totalVideoFrames >= previous.totalVideoFrames) {
        sample.fps = (current.totalVideoFrames - previous.totalVideoFrames) * 1000 / (current.creationTime - previous.creationTime)
      }
      previous = current
    } else if (snapshot.media?.framesRendered != null) {
      const frames = snapshot.media.framesRendered
      const time = performance.now()
      if (canvasSample && frames >= canvasSample.frames && time > canvasSample.time) {
        sample.fps = (frames - canvasSample.frames) * 1000 / (time - canvasSample.time)
      }
      canvasSample = { time, frames }
    }
    if (video && !video.srcObject) {
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) {
          sample.buffer = video.buffered.end(i) - video.currentTime
          break
        }
      }
    }
    quality.value = sample
  })
  instance.on('timeout', event => log('心跳超时 · ' + event.code))
  instance.on('fullscreen', event => log(event.fullscreen ? '进入全屏' : '退出全屏'))
  instance.on('error', ({ code, message }) => { log('错误 · ' + code); failure.value = code + ' · ' + message })
}

async function start(request: DemoRequest) {
  if (loading.value || recording.value) return
  stop()
  const version = generation
  loading.value = true
  try {
    const api = await import('hq-video-player')
    if (!screen.value || version !== generation) return
    last = request
    local.value = request.local
    session = openSession(api.Player, screen.value, request)
    const { player: instance, source: input } = session
    source.value = input
    player.value = instance
    muted.value = instance.isMuted()
    observe(instance)
    governor = new api.ResourceGovernor()
    governor.on('snapshot', snapshot => { resource.value = snapshot })
    governor.register({ player: instance })
    log('打开 ' + input.protocol.toUpperCase())
    instance.play(input)
    if (input.protocol === 'mp4') inspectMp4(request.file ?? input.url)
    backend.value = instance.getActiveBackend() ?? ''
  } catch (error) {
    if (version !== generation) return
    stop()
    failure.value = String(error)
  } finally {
    if (version === generation) loading.value = false
  }
}

function switchDecoder(value: Backend) {
  if (last?.source.protocol !== 'ws-flv') return
  void start({ ...last, options: {
    ...last.options, decoderBackend: value, decoderMode: value === 'webcodecs-hw' ? 'hardware' : 'auto',
  } })
}

onBeforeUnmount(stop)
</script>

<template>
  <div class="demo-shell">
    <section class="playground">
      <div class="demo-header">
        <h1>在线 Demo</h1>
        <div class="modes" role="group" aria-label="播放模式">
          <button :aria-pressed="!wall" @click="setMode(false)"><Monitor/>单路播放</button>
          <button :disabled="recording" :aria-pressed="wall" @click="setMode(true)"><LayoutGrid/>多路监控</button>
        </div>
      </div>
      <MonitorWall v-if="wall"/>
      <template v-else>
        <SourceForm ref="form" :active="!!player" :loading="loading" :locked="recording"
          @play="start" @reset="stop" @switch-decoder="switchDecoder"/>
        <div class="monitor">
          <div class="preview surface">
            <div class="stage" :class="{ idle: !player }">
              <div ref="screen" class="screen"></div>
              <button v-if="!player" class="start-demo" :disabled="loading" @click="form?.demo()">
                <span><Play fill="currentColor"/></span>
                {{ loading ? '正在加载播放器' : '播放本地测试画面' }}
              </button>
            </div>
            <PictureControls v-if="player" :key="player.playerId" :player="player" :status="status"
              :muted="muted" :audio-enabled="audioEnabled" :recording="recording"
              @finished="recording = false" @stop="stop" @notice="failure = $event"/>
            <div v-else class="tip"><CircleHelp/>输入播放地址，或点击画面直接试播</div>
            <div v-if="failure" class="failure" role="alert">{{ failure }}</div>
          </div>
          <StreamDetails :stats="stats" :mp4-tracks="mp4Tracks" :backend="backend" :status="status" :source="source" :muted="muted" v-bind="quality" />
        </div>
        <PlayerInspector :player="player" :backend="backend" :recording="recording" :status="status" :logs="logs"
          :resource="resource" :local="local" @log="log" @clear="logs = []"/>
      </template>
    </section>
  </div>
</template>
