/**
 * PlayerScreenshot:从 <video> 或 <canvas> 抓取当前帧。
 *
 * 实现要点:
 * - <video>:HTMLVideoElement.videoWidth/Height 为真实像素,ctx.drawImage(video, ...);
 *   注意 video 必须满足 readyState >= 2 才能 drawImage（currentTime 也一样）。
 * - <canvas>:直接 canvas.toBlob(...) 即可(不需要先 drawImage,因为 canvas 已经在显示视频)。
 *
 * 返回 PlayerScreenshotResult；由外部负责调用 revokeObjectURL。
 */

import type { PlayerScreenshotResult } from '../core/PlayerEvents';

export class PlayerScreenshot {
  /** 抓取 <video> 当前帧。 */
  static captureFromVideo(video: HTMLVideoElement, format: 'image/png' | 'image/jpeg' = 'image/png'): Promise<PlayerScreenshotResult | null> {
    return new Promise((resolve) => {
      const w = video.videoWidth || video.clientWidth || 0;
      const h = video.videoHeight || video.clientHeight || 0;
      if (w <= 0 || h <= 0) {
        resolve(null);
        return;
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(null);
        return;
      }
      try {
        ctx.drawImage(video, 0, 0, w, h);
        canvas.toBlob((blob) => {
          if (!blob) {
            resolve(null);
            return;
          }
          resolve({
            blob,
            url: URL.createObjectURL(blob),
            width: w,
            height: h,
            capturedAt: performance.now(),
          });
        }, format);
      } catch {
        resolve(null);
      }
    });
  }

  /** 抓取 <canvas> 当前帧。 */
  static captureFromCanvas(canvas: HTMLCanvasElement, format: 'image/png' | 'image/jpeg' = 'image/png'): Promise<PlayerScreenshotResult | null> {
    return new Promise((resolve) => {
      try {
        canvas.toBlob((blob) => {
          if (!blob) {
            resolve(null);
            return;
          }
          resolve({
            blob,
            url: URL.createObjectURL(blob),
            width: canvas.width,
            height: canvas.height,
            capturedAt: performance.now(),
          });
        }, format);
      } catch {
        resolve(null);
      }
    });
  }

  /** 通用入口:优先 video,其次 canvas。 */
  static async capture(target: HTMLVideoElement | HTMLCanvasElement): Promise<PlayerScreenshotResult | null> {
    if (target instanceof HTMLVideoElement) return PlayerScreenshot.captureFromVideo(target);
    return PlayerScreenshot.captureFromCanvas(target);
  }

  /** 推荐文件名(jessibuca 约定:`name` + 时间戳 + 后缀) */
  static suggestFilename(name: string | undefined, ext: string): string {
    const safe = (name ?? 'capture').replace(/[^\w\-_.]/g, '_');
    return `${safe}-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`;
  }

  /** 触发浏览器下载。 */
  static download(result: PlayerScreenshotResult, filename: string): void {
    const a = document.createElement('a');
    a.href = result.url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}
