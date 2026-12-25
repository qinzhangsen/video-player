import type { PlayerOptions, SourceOptions, Player, WebRtcSignalingAdapter } from 'hq-video-player'
import decoderUrl from '../../public/decoder.js?url'
import wasmUrl from '../../public/decoder.wasm?url'
import { createLocalSignaling } from '../../src/demo/candidateSignaling'

export type Backend = NonNullable<PlayerOptions['decoderBackend']>
export interface DemoRequest {
  source: SourceOptions
  options: Omit<PlayerOptions, 'container' | 'source'>
  file?: File
  local: boolean
}
export function openSession(PlayerClass: typeof Player, container: HTMLElement, request: DemoRequest) {
  const { file, local, options } = request
  let peer: ReturnType<typeof createLocalSignaling> | undefined
  const url = file ? URL.createObjectURL(file) : request.source.url
  const source = { ...request.source, url }
  if (local) {
    // pause()/resume() 可能重新协商。每次为新 Offer 创建独立对端，过期的 release 不影响新连接。
    let sequence = 0
    source.signaling = {
      async negotiate(input) {
        peer?.dispose()
        const id = String(++sequence)
        peer = createLocalSignaling()
        const answer = await peer.signaling.negotiate(input)
        return { ...answer, sessionId: id }
      },
      release(id) {
        if (id === String(sequence)) peer?.dispose()
      },
    } satisfies WebRtcSignalingAdapter
  }
  let instance: Player | undefined
  function dispose() {
    instance?.destroy()
    peer?.dispose()
    if (file) URL.revokeObjectURL(url)
  }
  try {
    instance = new PlayerClass({
      decoder: { decoderUrl, wasmUrl }, ...options, source, container, zIndex: 0, autoplay: false,
    })
    return { player: instance, source, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
export type Session = ReturnType<typeof openSession>

export function describeTime(seconds: number) {
  const n = Math.max(0, Math.floor(seconds))
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
    .map(value => String(value).padStart(2, '0')).join(':')
}
