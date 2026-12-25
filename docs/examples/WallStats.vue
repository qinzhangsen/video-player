<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import type { ResourceStateSnapshot } from 'hq-video-player'

const props = defineProps<{ state?: ResourceStateSnapshot; history: string[]; selected?: string }>()
const series = shallowRef<{ at: number; fps: number }[]>([])
const total = computed(() => props.state?.players.reduce((sum, p) => sum + (p.totalFrames ?? 0), 0) ?? 0)
const fps = computed(() => series.value[series.value.length - 1]?.fps)
const current = computed(() => props.state?.players.find(p => p.playerId === props.selected))
const heap = computed(() => props.state?.browser.jsHeap)
const path = computed(() => {
  const peak = Math.max(1, ...series.value.map(v => v.fps))
  const end = series.value[series.value.length - 1]?.at ?? 0
  return series.value.map(v => [600 - (end - v.at) / 100, 58 - 54 * v.fps / peak].join(',')).join(' ')
})
let last: ResourceStateSnapshot | undefined
watch(() => props.state, snapshot => {
  if (!snapshot) return
  if (!last) { last = snapshot; return }
  const elapsed = snapshot.sampledAt - last.sampledAt
  if (elapsed < 500) return
  const baseline = new Map(last.players.map(p => [p.playerId, p.totalFrames]))
  const sum = snapshot.players.reduce((acc, p) => {
    const prev = baseline.get(p.playerId)
    return acc + (p.totalFrames != null && prev != null ? Math.max(0, p.totalFrames - prev) * 1000 / elapsed : p.fps)
  }, 0)
  last = snapshot
  const at = snapshot.sampledAt
  series.value = [...series.value.filter(v => at - v.at < 60000), { at, fps: sum }]
}, { immediate: true })
</script>

<template>
  <section class="surface trend">
    <div class="line">
      <strong>近 60 秒 · 汇总帧率 {{ fps?.toFixed(1) ?? '—' }} FPS</strong>
      <span>连接 {{ state?.activePlayers ?? 0 }}</span>
      <span>累计帧数 {{ total.toLocaleString() }}</span>
      <span>当前通道 {{ current?.backend || '—' }} · 丢帧 {{ current?.droppedFrames ?? '—' }}</span>
    </div>
    <svg viewBox="0 0 600 60" preserveAspectRatio="none" aria-label="总帧率趋势">
      <polyline :points="path" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/>
    </svg>
    <div class="line">
      <span>JS 堆 {{ heap ? (heap.usedBytes / 1048576).toFixed(1) + ' MB' : '—' }}</span>
      <span>事件循环延迟 {{ state?.browser.eventLoop.lagMs.toFixed(1) ?? '—' }} ms</span>
      <span>长任务 {{ state?.browser.eventLoop.longTaskCount ?? '—' }} · 最长 {{ state?.browser.eventLoop.worstLongTaskMs.toFixed(1) ?? '—' }} ms</span>
      <span>建议码流 {{ state?.recommendedVariant || '—' }}</span>
    </div>
    <details><summary>通道日志</summary><pre>{{ history.join('\n') }}</pre></details>
  </section>
</template>

<style scoped>
.trend { padding: 18px; }
.trend svg { width: 100%; height: 80px; margin: 12px 0; color: var(--accent); background: repeating-linear-gradient(0deg, var(--line) 0 1px, transparent 1px 25%); }
details { margin-top: 14px; }
summary { cursor: pointer; }
pre { font-size: 12px; max-height: 180px; overflow: auto; }
</style>
