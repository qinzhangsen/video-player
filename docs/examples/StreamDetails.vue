<script setup lang="ts">
import { computed } from 'vue'
import { Activity } from '@lucide/vue'
import type { MediaStats, PlayerStats, SourceOptions } from 'hq-video-player'

const props = defineProps<{
  stats?: PlayerStats
  mp4Tracks?: MediaStats | null
  source?: SourceOptions
  status: string
  backend: string
  frames?: number
  fps?: number
  dropped?: number
  buffer?: number
  muted: boolean
}>()

const media = computed(() => ({ ...props.stats?.media, ...props.mp4Tracks }))
const unknown = computed(() => {
  if (!props.source) return '—'
  if (props.mp4Tracks === null) return '无法读取轨道'
  return props.status === 'playing' ? '暂未识别' : '等待播放'
})
const audio = computed(() => props.stats?.webRtcAudio)
const rtc = computed(() => props.source?.protocol === 'webrtc' && props.backend !== 'mse')
const raw = computed(() => ['ws-h264', 'ws-h265'].includes(props.source?.protocol ?? ''))
const rawPackets = computed(() => raw.value && props.stats?.transport?.rawAudioPackets != null
  ? props.stats.transport : undefined)
const videoOnly = computed(() => (raw.value && !props.source?.rawPacketParser) || media.value.hasAudio === false)
const audioPath = computed(() => {
  if (videoOnly.value || ((raw.value || rtc.value) && !props.source?.receiveAudio)) return '未启用'
  if (media.value?.audioPath === 'wasm') return 'WASM + Web Audio'
  if (media.value?.audioPath === 'native') return '浏览器原生'
  return '—'
})
const audioCodec = computed(() => {
  if (videoOnly.value) return '无音轨'
  if (audioPath.value === '未启用') return '未请求'
  const codec = audio.value?.codec ?? media.value?.audioCodec
  if (!codec && rawPackets.value) {
    return rawPackets.value.rawAudioPackets === 0
      ? '尚未收到音频包'
      : '未解析 · 编码 ' + rawPackets.value.rawAudioEncodeType
  }
  if (!codec) return rtc.value ? '等待 RTP 统计' : unknown.value
  if (/^mp4a\.40\.(2|5|29)$/i.test(codec)) return 'AAC · ' + codec
  if (/^pcma$/i.test(codec)) return 'PCMA · G.711 A-law'
  if (/^pcmu$/i.test(codec)) return 'PCMU · G.711 μ-law'
  return codec.toLowerCase() === 'opus' ? 'Opus' : codec.toUpperCase()
})
const resolution = computed(() => {
  const m = media.value
  return m?.width && m.height ? m.width + ' × ' + m.height : '—'
})
const frameRate = computed(() => {
  const fps = props.fps ?? (media.value?.framesRendered == null ? props.stats?.decoder?.fps : undefined)
  if (props.status === 'paused') return '0 FPS'
  return fps == null ? '—' : fps.toFixed(1) + ' FPS'
})
const bitrate = computed(() => props.stats?.transport?.bitrateBps)
const videoCodec = computed(() => {
  const codec = media.value?.videoCodec
  if (!codec) return unknown.value
  if (/^avc[13]/i.test(codec)) return 'H.264 · ' + codec
  if (/^(hvc1|hev1)/i.test(codec)) return 'H.265 · ' + codec
  if (/^av01/i.test(codec)) return 'AV1 · ' + codec
  if (/^vp09/i.test(codec)) return 'VP9 · ' + codec
  if (/^H26[45]$/i.test(codec)) return 'H.' + codec.slice(1)
  return codec
})
</script>

<template>
  <aside class="metrics surface" aria-label="实时解码信息">
    <div class="heading"><Activity/>实时解码信息 <span :class="{ live: status === 'playing' }">{{ status }}</span></div>
    <dl>
      <dt>视频编码</dt><dd class="codec">{{ videoCodec }}</dd>
      <dt>音频编码</dt><dd class="codec">{{ audioCodec }}</dd>
    </dl>
    <dl>
      <dt>视频后端</dt><dd>{{ backend || '—' }}</dd>
      <template v-if="media?.videoDecoder">
        <dt>解码器</dt><dd>{{ media.videoDecoder }}</dd>
      </template>
      <dt>分辨率</dt><dd>{{ resolution }}</dd>
      <dt>{{ media?.framesRendered == null ? '实时帧率' : '绘制帧率' }}</dt><dd>{{ frameRate }}</dd>
      <template v-if="media?.framesRendered != null && stats?.decoder">
        <dt>解码帧率</dt><dd>{{ status === 'paused' ? '0' : stats.decoder.fps.toFixed(1) }} FPS</dd>
      </template>
      <dt>总帧 / 丢帧</dt><dd>{{ frames ?? media?.framesDecoded ?? '—' }} / {{ dropped ?? stats?.decoder?.dropped ?? '—' }}</dd>
      <template v-if="bitrate != null">
        <dt>接收码率</dt><dd>{{ (bitrate / 1000).toFixed(1) }} kbps</dd>
      </template>
      <template v-if="buffer != null">
        <dt>前向缓冲</dt><dd>{{ buffer.toFixed(2) }} 秒</dd>
      </template>
      <template v-if="media?.videoJitterMs != null">
        <dt>抖动 / 丢包</dt><dd>{{ media.videoJitterMs.toFixed(1) }} ms / {{ media.videoPacketsLost ?? '—' }}</dd>
      </template>
    </dl>
    <dl>
      <dt>音频路径</dt><dd>{{ audioPath }}</dd>
      <template v-if="rawPackets">
        <dt>视频包 / 音频包</dt><dd>{{ rawPackets.rawVideoPackets }} / {{ rawPackets.rawAudioPackets }}</dd>
      </template>
      <template v-if="rtc">
        <dt>请求偏好</dt><dd>{{ source?.receiveAudio ? source.preferredAudioCodec || '自动' : '关闭' }}</dd>
        <dt>协商可用</dt><dd>{{ audio?.negotiatedCodecs?.join(' / ') || '—' }}</dd>
      </template>
      <dt>{{ rtc ? 'RTP 时钟' : '采样率' }}</dt>
      <dd>{{ (audio?.clockRate ?? media?.audioSampleRate) ? (audio?.clockRate ?? media?.audioSampleRate) + ' Hz' : '—' }}</dd>
      <dt>声道 / 输出</dt><dd>{{ audio?.channels ?? media?.audioChannels ?? '—' }} / {{ muted ? '静音' : '开启' }}</dd>
      <template v-if="audio?.payloadType != null">
        <dt>负载类型</dt><dd>PT {{ audio.payloadType }}</dd>
      </template>
    </dl>
  </aside>
</template>

<style scoped>
.metrics { padding: 19px 22px; font-size: 14px; line-height: 23px; }
.heading { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 16px; }
.heading svg { color: var(--vp-c-brand-1); }
.heading span { display: flex; align-items:center; gap:6px; margin-left:auto; background: var(--vp-c-bg-soft); color: var(--vp-c-text-2); font-size: 12px; padding: 1px 9px; border-radius:20px; font-weight:500; }
.heading span::before { content:''; width:6px; height:6px; border-radius:50%; background:currentColor; }
.heading .live { color: var(--vp-c-green-1); }
.metrics dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 10px 12px; margin: 17px 0 0; }
.metrics dl + dl { padding-top: 17px; border-top: 1px solid var(--vp-c-divider); }
.metrics dt { font-weight: 400; color: var(--vp-c-text-2); }
.metrics dd { text-align: right; margin: 0; font-weight: 500; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.metrics .codec { color: var(--vp-c-brand-1); font-weight: 600; }
</style>
