<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, shallowRef } from 'vue'
import { Grid2X2, Square } from '@lucide/vue'
import type { ResourceGovernor, ResourceStateSnapshot, StreamVariant } from 'hq-video-player'
import { openSession, type DemoRequest, type Session } from './demoSession'
import SourceForm from './SourceForm.vue'
import PictureControls from './PictureControls.vue'
import WallStats from './WallStats.vue'

const columns = shallowRef(2)
const batch = shallowRef(4)
const selected = shallowRef(0)
const subUrl = shallowRef('')
const active = shallowRef(false)
const loading = shallowRef(false)
const message = shallowRef('')
const state = shallowRef<ResourceStateSnapshot>()
const entries = new Map<number, Session>()
const mounts = new Map<number, HTMLElement>()
const states = reactive<Record<number,string>>({})
const muted = reactive<Record<number,boolean>>({})
const variants = reactive<Record<number,StreamVariant>>({})
const selectedPlayer = shallowRef<Session>()
const count = computed(() => columns.value ** 2)
const running = computed(() => Object.values(states).filter(s => s === 'playing').length)
const history = shallowRef<string[]>([])
function log(text: string) {
  history.value = [new Date().toLocaleTimeString() + '　' + text, ...history.value].slice(0, 100)
}
let governor: ResourceGovernor | undefined
let generation = 0
let current: DemoRequest | undefined
let childUrl = ''

function select(index: number) {
  selected.value = index
  selectedPlayer.value = entries.get(index)
}
function remove(index: number) {
  const item = entries.get(index)
  entries.delete(index)
  item?.dispose()
  delete states[index]
  delete variants[index]
  delete muted[index]
  if (selected.value === index) selectedPlayer.value = undefined
}
function stop() {
  generation++
  for (const index of Array.from(entries.keys())) remove(index)
  governor?.stop()
  governor = undefined
  state.value = undefined
  current = undefined
  active.value = loading.value = false
  selected.value = 0
  message.value = ''
  for (const key of Object.keys(states)) delete states[Number(key)]
}
async function connect(index: number, variant: StreamVariant, version: number) {
  const api = await import('hq-video-player')
  const mount = mounts.get(index)
  if (version !== generation || !current || !mount || !governor) return
  remove(index)
  const decision = governor.reserve({ cameraId: String(index + 1), preferredVariant: variant })
  if (!decision.allowed || !decision.token) {
    states[index] = '资源受限'
    message.value = decision.reason || '资源受限'
    log('通道 ' + (index + 1) + ' · ' + message.value)
    return
  }
  const actual = childUrl && decision.recommendedVariant === 'sub' ? 'sub' : variant
  const url = actual === 'sub' ? childUrl : current.source.url
  try {
    const item = openSession(api.Player, mount, {
      ...current, source: { ...current.source, url: url.split('{n}').join(String(index + 1)) },
      options: { ...current.options, muted: true },
    })
    entries.set(index, item)
    const { player } = item
    states[index] = 'connecting'
    variants[index] = actual
    muted[index] = true
    if (selected.value === index) select(index)
    player.on('state', status => {
      states[index] = status
      log('通道 ' + (index + 1) + ' · ' + status)
    })
    player.on('error', e => {
      message.value = '通道 ' + (index + 1) + ' · ' + e.message
      log('通道 ' + (index + 1) + ' · ' + e.code)
    })
    player.on('volume', e => {
      muted[index] = e.muted
      if (!e.muted) for (const other of entries.values()) if (other !== item && !other.player.isMuted()) other.player.mute()
    })
    player.on('screenshot', shot => setTimeout(() => URL.revokeObjectURL(shot.url), 30000))
    governor.commit(decision.token, { player, variant: actual, priority: index === selected.value ? 10 : 0 })
    player.play(item.source)
    player.setRotate(rotation.value)
    player.setScale(zoom.value)
  } catch (e) {
    governor.release(decision.token)
    remove(index)
    states[index] = 'error'
    message.value = String(e)
  }
}
async function start(request: DemoRequest) {
  stop()
  const version = generation
  history.value = []
  loading.value = active.value = true
  try {
    const api = await import('hq-video-player')
    if (version !== generation) return
    current = request
    childUrl = request.local || request.file ? '' : subUrl.value.trim()
    governor = new api.ResourceGovernor()
    governor.on('snapshot', snapshot => { state.value = snapshot })
    governor.on('qualityRecommended', event => { message.value = event.reason + ' · 建议切换子码流' })
    governor.on('emergencyPauseRecommended', event => { message.value = event.reason + ' · 建议暂停低优先级通道' })
    governor.start()
    await nextTick()
    for (let i = 0; i < count.value && version === generation; i++) {
      if (batch.value && i && i % batch.value === 0) await new Promise(resolve => setTimeout(resolve, 250))
      await connect(i, 'main', version)
    }
  } catch (e) { message.value = String(e) }
  finally { if (version === generation) loading.value = false }
}
function transformAll(rotation: number, scale: number) {
  for (const { player } of entries.values()) {
    player.setRotate(rotation)
    player.setScale(scale)
  }
}
const rotation = shallowRef(0)
const zoom = shallowRef(1)
onBeforeUnmount(stop)
</script>

<template>
  <SourceForm :active="active" :loading="loading" wall @play="start" @reset="stop"/>
  <div class="surface wall">
    <div class="line">
      <Grid2X2/>
      <label>布局<select v-model="columns" @change="stop">
        <option v-for="n in [1,2,3,4,5,6,8]" :key="n" :value="n">{{ n }} × {{ n }}</option>
      </select></label>
      <label>每 250 ms 启动<select v-model="batch" :disabled="loading">
        <option v-for="n in [0,1,4,8,16]" :key="n" :value="n">{{ n ? n + ' 路' : '全部' }}</option>
      </select></label>
      <input v-model="subUrl" aria-label="子码流地址" placeholder="子码流 URL（可选）">
      <button :disabled="!active" @click="stop"><Square/>全部断开</button>
    </div>
    <div class="wall-grid" :style="{gridTemplateColumns: 'repeat(' + columns + ', minmax(0,1fr))'}">
      <button v-for="n in count" :key="n" class="cell" :class="{selected: selected === n-1}" @click="select(n-1)">
        <div :ref="el => { if (el) mounts.set(n-1, el as HTMLElement); else mounts.delete(n-1) }" class="mount"></div>
        <span>{{ n }} {{ columns <= 4 ? states[n-1] || '未连接' : '' }}</span>
      </button>
    </div>
    <div class="line">
      <strong>播放 {{ running }} / {{ count }}</strong>
      <span>资源 {{ state?.level ?? '—' }}</span>
      <span>主流 {{ state?.mainPlayers ?? 0 }} · 子流 {{ state?.subPlayers ?? 0 }}</span>
      <span>缓冲 {{ Object.values(states).filter(s => s === 'buffering').length }} · 异常 {{ Object.values(states).filter(s => ['error','frozen','no-signal','资源受限'].includes(s)).length }}</span>
      <label>全部旋转<select v-model="rotation" @change="transformAll(rotation,zoom)">
        <option v-for="n in [0,90,180,270]" :key="n" :value="n">{{ n }}°</option>
      </select></label>
      <label>全部缩放<select v-model="zoom" @change="transformAll(rotation,zoom)">
        <option v-for="n in [1,1.5,2]" :key="n" :value="n">{{ n }}×</option>
      </select></label>
    </div>
    <div v-if="active" class="line">
      <strong>通道 {{ selected + 1 }}</strong>
      <button :disabled="loading" @click="connect(selected,'main',generation)">重连主流</button>
      <button :disabled="loading || !childUrl" @click="connect(selected,'sub',generation)">连接子流</button>
      <span>{{ variants[selected] === 'sub' ? '子码流' : variants[selected] === 'main' ? '主码流' : '未连接' }}</span>
    </div>
    <PictureControls v-if="selectedPlayer" :key="selectedPlayer.player.playerId" :player="selectedPlayer.player"
      :status="states[selected] || ''" :muted="muted[selected] ?? true" :recording="false" wall
      :audio-enabled="!!selectedPlayer.source.receiveAudio || selectedPlayer.source.protocol === 'mp4'"
      @stop="remove(selected)" @notice="message = $event"/>
    <output>{{ message || '可在地址中使用 {n} 代替通道序号。切换布局会断开当前连接。' }}</output>
  </div>
  <WallStats v-if="active" :state="state" :history="history" :selected="selectedPlayer?.player.playerId"/>
</template>

<style scoped>
.wall-grid { display:grid; gap:5px; background:#10182a; padding:5px; border-radius:10px; }
.wall-grid .cell { position:relative; padding:0; height:auto; aspect-ratio:16/9; background:#192439; border:2px solid transparent; color:white; overflow:hidden; border-radius:5px; }
.wall-grid .selected { border-color:#528dff; }
.cell span { position:absolute; left:2px; top:2px; font-size:11px; z-index:2; padding:0 5px; background:#0008; border-radius:4px; }
.mount { position:absolute; inset:0; }
.mount :deep(video) { width:100% !important; height:100% !important; }
</style>
