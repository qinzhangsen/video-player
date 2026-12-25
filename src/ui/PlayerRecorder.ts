/**
 * PlayerRecorder:基于 MediaRecorder 的录像模块。
 *
 * 处理两种目标:
 * - <video>:video.captureStream() 拿到 MediaStream;再传给 MediaRecorder。
 *   注意:cross-origin / muted 的 video 元素 captureStream 时静音轨道不可用,
 *   所以最终产物通常只有视频轨。
 * - <canvas>:canvas.captureStream(fps) 拿到 MediaStream;传给 MediaRecorder。
 *
 * 提示:
 * - MediaRecorder 输出 webm/opus(vp8/vp9/h264 等)。mp4 在部分浏览器不可用,
 *   这里探测 mimeType 后回退到 webm。
 * - 调用方应保证目标元素在录音期间仍持续绘制(canvas 通过解码或合成 / video 通过播放源)。
 */

const PREFERRED_MIME_TYPES = [
  'video/mp4; codecs="avc1.42E01E"',
  'video/mp4',
  'video/webm; codecs="vp9,opus"',
  'video/webm; codecs="vp8,opus"',
  'video/webm',
];

export class PlayerRecorder {
  static pickMimeType(): string | null {
    if (typeof MediaRecorder === 'undefined') return null;
    if (!MediaRecorder.isTypeSupported) return null;
    for (const mime of PREFERRED_MIME_TYPES) {
      try {
        if (MediaRecorder.isTypeSupported(mime)) return mime;
      } catch {
        // 忽略
      }
    }
    return null;
  }

  static start(
    target: HTMLVideoElement | HTMLCanvasElement,
    state: { chunks: Blob[]; bytesRecorded: number; recorder: MediaRecorder | null; startedAt: number; mimeType: string; active: boolean },
  ): MediaRecorder | null {
    if (typeof MediaRecorder === 'undefined') return null;
    let stream: MediaStream;
    if (target instanceof HTMLVideoElement) {
      const captureFn = (target as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream
        ?? (target as HTMLVideoElement & { mozCaptureStream?: () => MediaStream }).mozCaptureStream;
      if (!captureFn) throw new Error('PlayerRecorder: video.captureStream() unsupported');
      stream = captureFn.call(target);
    } else {
      const captureFn = (target as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }).captureStream;
      if (!captureFn) throw new Error('PlayerRecorder: canvas.captureStream() unsupported');
      stream = captureFn.call(target, 60);
    }
    const releaseCapture = () => {
      const source = target instanceof HTMLVideoElement ? target.srcObject : null;
      const original = source instanceof MediaStream ? source.getTracks() : [];
      for (const track of stream.getTracks()) {
        if (!original.includes(track)) track.stop();
      }
    };
    const mimeType = PlayerRecorder.pickMimeType() ?? state.mimeType ?? 'video/webm';
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, { mimeType });
    } catch (err) {
      // 失败时回退到默认 webm
      try {
        recorder = new MediaRecorder(stream);
      } catch {
        releaseCapture();
        return null;
      }
    }
    state.mimeType = recorder.mimeType || mimeType;
    state.recorder = recorder;
    state.chunks = [];
    state.bytesRecorded = 0;
    state.startedAt = performance.now();
    state.active = true;
    recorder.addEventListener('dataavailable', (e: BlobEvent) => {
      if (e.data && e.data.size > 0) {
        state.chunks.push(e.data);
        state.bytesRecorded += e.data.size;
      }
    });
    recorder.addEventListener('stop', releaseCapture, { once: true });
    try {
      recorder.start(1000);
    } catch (error) {
      releaseCapture();
      throw error;
    }
    return recorder;
  }

  static async stop(state: { recorder: MediaRecorder | null }): Promise<void> {
    const rec = state.recorder;
    state.recorder = null;
    if (!rec || rec.state === 'inactive') return;
    // stop() 后还有最后一批 dataavailable，收到 stop 事件才能合并 Blob。
    const stopped = new Promise<void>(resolve => rec.addEventListener('stop', () => resolve(), { once: true }));
    rec.stop();
    await stopped;
  }

  static suggestFilename(name: string | undefined, ext: string): string {
    const safe = (name ?? 'record').replace(/[^\w\-_.]/g, '_');
    return `${safe}-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`;
  }

  static download(result: { blob: Blob; url: string }, filename: string): void {
    const a = document.createElement('a');
    a.href = result.url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}
