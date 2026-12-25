import { createFile, MP4BoxBuffer } from 'mp4box'
import type { MediaStats } from 'hq-video-player'

// MP4Box returns the next offset to parse, skipping mdat when the index is at the end.
const blockSize = 256 * 1024

async function readBlock(input: File | string, offset: number) {
  if (typeof input !== 'string') return input.slice(offset, offset + blockSize).arrayBuffer()
  const response = await fetch(input, {
    headers: { Range: 'bytes=' + offset + '-' + (offset + blockSize - 1) },
  })
  const size = Number(response.headers.get('Content-Length'))
  const smallFile = offset === 0 && response.status === 200 && size > 0 && size <= blockSize
  if (!smallFile && response.status !== 206) {
    await response.body?.cancel()
    throw new Error('Range request unavailable')
  }
  return response.arrayBuffer()
}

async function inspect(input: File | string) {
  const parser = createFile(false)
  let result: MediaStats | undefined
  parser.onReady = ({ videoTracks, audioTracks }) => {
    const video = videoTracks[0]
    const audio = audioTracks[0]
    result = {
      videoCodec: video?.codec,
      audioCodec: audio?.codec,
      hasAudio: audioTracks.length > 0,
      audioChannels: audio?.audio?.channel_count,
      audioSampleRate: audio?.audio?.sample_rate,
    }
  }
  parser.onError = () => { throw new Error('Cannot parse MP4 tracks') }
  let offset = 0
  for (let i = 0; i < 16 && !result; i++) {
    const bytes = await readBlock(input, offset)
    if (!bytes.byteLength) break
    const next = parser.appendBuffer(MP4BoxBuffer.fromArrayBuffer(bytes, offset))
    if (!Number.isSafeInteger(next) || next <= offset) break
    offset = next
  }
  return result ?? null
}

self.onmessage = async ({ data }: MessageEvent<File | string>) => {
  self.postMessage(await inspect(data).catch(() => null))
}
