/**
 * 渲染管线共享工具
 *
 * 集中放置 3 个 RenderPipeline 实现里重复出现的工具函数:
 * - placeholderColor: 占位颜色。Mpegts(Web 视频元素) / WebCodecs / WASM
 *   共用一套语义,集中避免颜色漂移。
 * - mapDecoderErrorCode: 把解码器worker 的字符串 code 桥接到 ErrorCode。
 *   WebCodecs / WASM 两种后端共用同一份映射表。
 *
 * 渲染管线的状态机相关工具(`PlayerStatus` → 'idle' / 'buffering' / 'playing'
 * 等)见 `renderer/types.ts`。
 */

import { ErrorCode } from '../../shared/error-code';
import type { RenderStatus } from '../types';

/** 占位画面/状态浮层统一的背景色。 */
export function placeholderColor(status: RenderStatus): string {
  switch (status) {
    case 'idle': return '#1f2933';
    case 'paused': return '#2c3340';
    case 'error': return '#3a1d1d';
    case 'no-signal': return '#222';
    case 'reconnecting': return '#1c2733';
    case 'frozen': return '#3a2a1d';
    case 'buffering': return '#1c2733';
    case 'connecting': return '#1c2733';
    case 'playing': return '#000';
    default: return '#000';
  }
}

/**
 * 把解码器 worker 主动报告的字符串 code 映射为内部 ErrorCode。
 * - DECODE / UNSUPPORT → WS_FLV_DECODE_ERROR
 * - NETWORK → WS_FLV_CONNECT_FAILED
 * - TIMEOUT → WS_FLV_NETWORK_TIMEOUT
 * - 已是 ErrorCode 枚举 → 原值
 * - 否则 → WS_FLV_DECODE_ERROR(语义最接近的兜底)
 */
export function mapDecoderErrorCode(raw: string): ErrorCode {
  const code = raw.toUpperCase();
  if (code.includes('DECODE')) return ErrorCode.WS_FLV_DECODE_ERROR;
  if (code.includes('NETWORK')) return ErrorCode.WS_FLV_CONNECT_FAILED;
  if (code.includes('UNSUPPORT')) return ErrorCode.WS_FLV_DECODE_ERROR;
  if (code.includes('TIMEOUT')) return ErrorCode.WS_FLV_NETWORK_TIMEOUT;
  if (code in ErrorCode) return ErrorCode[code as keyof typeof ErrorCode];
  return ErrorCode.WS_FLV_DECODE_ERROR;
}
