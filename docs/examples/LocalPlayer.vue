<script setup lang="ts">
import { onBeforeUnmount, shallowRef, useTemplateRef } from 'vue'
import type { Player } from 'hq-video-player'

const screen = useTemplateRef<HTMLDivElement>('screen')
const status = shallowRef('等待选择文件')
const errorMessage = shallowRef('')
const loading = shallowRef(false)
const player = shallowRef<Player>()
let url = ''

function release() {
  player.value?.destroy()
  player.value = undefined
  if (url) URL.revokeObjectURL(url)
  url = ''
}

async function openFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  input.value = ''
  release()
  loading.value = true
  errorMessage.value = ''
  status.value = '正在加载…'
  try {
    const { Player } = await import('hq-video-player')
    if (!screen.value) return
    url = URL.createObjectURL(file)
    const source = { protocol: 'mp4', url } as const
    const instance = new Player({ container: screen.value, source, isLive: false, zIndex: 0 })
    player.value = instance
    instance.on('state', state => { status.value = state })
    instance.on('error', ({ code, message }) => { errorMessage.value = code + ' · ' + message })
    instance.play(source)
  } catch (error) {
    release()
    errorMessage.value = String(error)
  } finally {
    loading.value = false
  }
}

onBeforeUnmount(release)
</script>

<template>
  <section class="demo">
    <div class="stage">
      <div ref="screen" class="screen"></div>
      <div v-if="!player" class="placeholder">
        <svg width="56" height="56" viewBox="0 0 56 56" fill="none" aria-hidden="true">
          <circle cx="28" cy="28" r="26" stroke="currentColor" stroke-width="2"/>
          <path d="M23 17v22l17-11Z" fill="currentColor"/>
        </svg>
        {{ loading ? '正在加载…' : '选择本地 MP4 文件试播' }}
      </div>
    </div>
    <div class="controls">
      <label>选择 MP4
        <input type="file" accept="video/mp4,.mp4" :disabled="loading" @change="openFile">
      </label>
      <button :disabled="!player" @click="player?.pause()">暂停</button>
      <button :disabled="!player" @click="player?.resume()">继续</button>
      <button :disabled="!player" @click="player?.toggleMute()">切换静音</button>
    </div>
    <output :class="{ error: errorMessage }">{{ errorMessage || status }}</output>
  </section>
</template>

<style scoped>
.demo { border: 1px solid var(--vp-c-divider, #ddd); border-radius: 12px; overflow: hidden; }
.stage { position: relative; aspect-ratio: 16 / 9; background: radial-gradient(ellipse at 50% 0, #23385f, #101826); }
.screen { position: absolute; inset: 0; }
.placeholder { position: absolute; inset: 0; display: grid; justify-items: center; align-content: center; gap: 14px; color: #c2d7fa; font-size: 14px; }
.controls { display: flex; flex-wrap: wrap; gap: 8px; padding: 14px; }
.controls label, .controls button { position: relative; cursor: pointer; padding: 5px 12px; border-radius: 5px; font-size: 14px; line-height: 22px; }
.controls label { background: #0052d9; color: white; }
.controls label:hover { background: #266fe8; }
.controls button { border: 1px solid var(--vp-c-divider, #ddd); }
.controls button:enabled:hover { color: var(--vp-c-brand-1, #0052d9); border-color: currentColor; }
.controls label:focus-within { outline: 2px solid currentColor; outline-offset: -4px; }
.controls input { position: absolute; inset: 0; width: 100%; opacity: 0; cursor: pointer; }
.controls button:disabled { opacity: .45; cursor: default; }
.demo output { display: block; padding: 0 14px 14px; font-size: 13px; color: var(--vp-c-text-2, #505a6b); overflow-wrap: anywhere; }
.demo output.error { color: var(--vp-c-danger-1, #c53030); }
</style>
