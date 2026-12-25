<script setup lang="ts">
import { onBeforeUnmount, shallowRef } from 'vue'
import type { Player, WebRtcControl, WebRtcAudioCodec } from 'hq-video-player'
import { createApiSignaling, createLocalSignaling } from '../../src/demo/candidateSignaling'
import { switchDemoStream } from '../../src/demo/controlCommands'

const props = defineProps<{ player: Player; backend: string; recording: boolean; status: string }>()
const emit = defineEmits<{ log: [message: string] }>()
const remote = shallowRef(false)
const base = shallowRef('')
const channel = shallowRef(1)
const token = shallowRef('')
const keep = shallowRef(false)
const enable = shallowRef(true)
const codec = shallowRef<'h264' | 'h265'>('h264')
const audio = shallowRef<WebRtcAudioCodec | 'off'>('off')
const phase = shallowRef('')
const state = shallowRef('未开启')
const message = shallowRef('')
const command = shallowRef('switchStream')
const params = shallowRef('{"streamType":1}')
const custom = shallowRef(false)
const paused = shallowRef(false)
const busy = shallowRef(false)
let disposePeer: (() => void) | undefined
let abort: AbortController | undefined
let candidateId: string | undefined
let unsubscribe: Array<() => void> = []

function show(text: string) {
  message.value = text
  emit('log', text)
}
function bind(control: WebRtcControl | null) {
  unsubscribe.forEach(stop => stop())
  state.value = control?.state.status ?? '未开启'
  unsubscribe = control ? [
    control.onStateChange(next => { state.value = next.status }),
    control.onResponse(({ response, late }) => emit('log', (late ? '迟到响应 ' : '设备响应 ') + response.command + ' · ' + response.code)),
    control.onEvent(event => emit('log', '设备事件 · ' + event.event)),
  ] : []
}
bind(props.player.getWebRtcControl())
const off = props.player.on('webrtcControlChange', event => bind(event.control))
const offCandidate = props.player.on('candidateState', event => {
  phase.value = event.state
  if (['failed','cancelled'].includes(event.state)) {
    disposePeer?.()
    disposePeer = undefined
    candidateId = undefined
    paused.value = false
  }
  show('候选连接 · ' + event.state + (event.error ? ' · ' + event.error.message : ''))
})

async function prepare() {
  const controller = new AbortController()
  abort = controller
  phase.value = 'connecting'
  try {
    const peer = remote.value
      ? await createApiSignaling(base.value, channel.value, token.value, controller.signal)
      : createLocalSignaling()
    if ('dispose' in peer) disposePeer = peer.dispose
    if (controller.signal.aborted) return
    const id = await props.player.prepareCandidate({
      signaling: peer.signaling, signal: controller.signal,
      iceServers: 'iceServers' in peer ? peer.iceServers : [],
      preferredCodec: codec.value, receiveAudio: audio.value !== 'off',
      preferredAudioCodec: audio.value === 'off' ? undefined : audio.value,
      dataChannelControl: { enabled: enable.value },
    })
    if (!controller.signal.aborted) candidateId = id
  } catch (e) {
    if (controller.signal.aborted) return
    phase.value = 'failed'
    disposePeer?.()
    show(String(e))
  }
}
function commit() {
  try {
    if (candidateId) props.player.commitCandidate(candidateId, { keepPrimaryPlaying: keep.value })
  } catch (e) { show(String(e)) }
}
function cancel() {
  abort?.abort()
  props.player.cancelCandidate(candidateId)
  disposePeer?.()
  candidateId = undefined
  phase.value = ''
}
async function send(type?: 0 | 1) {
  busy.value = true
  try {
    if (type != null) {
      const result = await switchDemoStream(props.player, type)
      show((result.streamType ? '子码流' : '主码流') + ' · ' + result.codec + ' · 序号 ' + result.mediaEpoch)
    } else {
      const control = props.player.getWebRtcControl()
      if (!control) return
      const response = await control.request({ command: command.value.trim(), params: JSON.parse(params.value) })
      message.value = JSON.stringify(response)
    }
  } catch (e) { show(String(e)) }
  finally { busy.value = false }
}
async function pauseMedia() {
  try {
    if (paused.value) await props.player.resumeMedia()
    else props.player.pauseMedia()
    paused.value = !paused.value
  } catch (e) { show(String(e)) }
}
onBeforeUnmount(() => {
  off()
  offCandidate()
  bind(null)
  abort?.abort()
  disposePeer?.()
})
</script>

<template>
  <section class="rtc">
    <div v-if="backend === 'mse' || phase === 'active'">
      <div class="line">
        <strong>候选切换</strong>
        <select v-model="remote" aria-label="候选信令">
          <option :value="false">本地测试画面</option><option :value="true">管理端 API</option>
        </select>
        <select v-if="remote" v-model="codec" aria-label="候选视频编码"><option value="h264">H.264</option><option value="h265">H.265</option></select>
        <select v-if="remote" v-model="audio" aria-label="候选音频"><option v-for="item in ['off','opus','pcma','pcmu']" :key="item">{{ item }}</option></select>
        <label><input v-model="enable" type="checkbox">设备控制</label>
        <label><input v-model="keep" type="checkbox">保留主路连接</label>
      </div>
      <div v-if="remote" class="fields">
        <label>管理端地址<input v-model.trim="base" placeholder="https://…"></label>
        <label>通道 ID<input v-model.number="channel" type="number" min="1"></label>
        <label>令牌（可选）<input v-model="token" type="password" autocomplete="off"></label>
      </div>
      <div class="line">
        <button :disabled="recording || status !== 'playing' || ['connecting','ready','active'].includes(phase) || (remote && !base)" @click="prepare">连接候选</button>
        <button :disabled="recording || phase !== 'ready'" @click="commit">切换画面</button>
        <button :disabled="recording || !['connecting','ready','active'].includes(phase)" @click="cancel">取消 / 回退</button>
      </div>
    </div>
    <div class="line">
      <strong>控制通道 · {{ state }}</strong>
      <button v-if="backend === 'webrtc'" @click="pauseMedia">{{ paused ? '恢复本地画面' : '暂停本地画面' }}</button>
      <button :disabled="busy || state !== 'open'" @click="send(0)">切主码流</button>
      <button :disabled="busy || state !== 'open'" @click="send(1)">切子码流</button>
      <button :disabled="state !== 'open'" @click="custom = !custom">自定义指令</button>
    </div>
    <div v-if="custom" class="line">
      <input v-model="command" aria-label="指令名称"><input v-model="params" aria-label="参数 JSON">
      <button :disabled="busy || !command || state !== 'open'" @click="send()">发送指令</button>
    </div>
    <output>{{ message || 'MSE 主路播放后可准备候选。设备控制需要对端支持，也可直接使用本地试播。' }}</output>
  </section>
</template>
