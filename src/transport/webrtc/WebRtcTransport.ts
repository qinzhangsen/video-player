/**
 * WebRTC transport 占位实现。
 *
 * 当前阶段:
 * - ITransport 接口已声明(SourceProtocol 已包含 'webrtc'),但 RTCPeerConnection、
 *   SDP offer/answer、ICE candidate 交换、信令协议(websocket signaling)尚未实现。
 * - 这里只抛出一个清晰错误并 emit 'error',让上层重连逻辑可以捕获,不会静默死锁。
 *
 * 未来实现路径(本文件后续 TODO):
 * 1. 选定信令协议:推荐使用独立 ws 连接(或后端提供的 HTTP 端点)交换 SDP/ICE。
 *    SourceOptions.url 可以作为信令端点,SourceOptions.roomId 作为房间号。
 * 2. 拉流方:createOffer → 经信令送到推流方 → setRemoteDescription → ontrack → 提取
 *    RTCRtpReceiver.track 中的 NALU/Annex-B 帧 → 走 ws-h264 路径已有的 demuxer。
 * 3. 推流方(可选):createAnswer,把本地 MediaStream / Canvas 推过去。
 * 4. ICE:SourceOptions.iceServers(RTCIceServer)直接传入 RTCPeerConnection.setConfiguration。
 * 5. 错误恢复:oniceconnectionstatechange 走 close + 自动重连。
 */

import type { SourceOptions } from '../../shared/protocol';
import type { ITransport, ITransportEvents } from '../ITransport';
import { TypedEmitter } from '../ITransport';
import type { TransportStats } from '../../shared/stats';

export class WebRtcTransport extends TypedEmitter<ITransportEvents> implements ITransport {
  readonly type = 'webrtc' as const;
  readonly latencyHint = 'low' as const;
  readonly url: string;

  private readonly opts: SourceOptions;
  private closedByUser = false;
  private stats: TransportStats = {
    bytesReceived: 0,
    packetsReceived: 0,
    reconnectCount: 0,
    currentRttMs: 0,
    bitrateBps: 0,
  };

  constructor(url: string, opts: SourceOptions) {
    super();
    this.url = url;
    this.opts = opts;
    void this.opts; // 占位:实现阶段使用,目前仅做 url 透传
  }

  async connect(): Promise<void> {
    // TODO: 实现 RTCPeerConnection + 信令协议
    //   1. const pc = new RTCPeerConnection({ iceServers: this.opts.iceServers ?? [] });
    //   2. pc.addTransceiver('video', { direction: 'recvonly' });
    //   3. const offer = await pc.createOffer();
    //   4. await pc.setLocalDescription(offer);
    //   5. 经 this.opts.url(this.opts.roomId) 与对端交换 SDP/ICE;
    //   6. pc.ontrack = (ev) => {
    //        // ev.streams[0] 直接给 <video>,或者
    //        // 通过 RTCRtpReceiver.getSynchronizationSources() + RTCRtpScriptTransform 提取 NALU
    //        // 走现有 ws-h264 demuxer 路径
    //      };
    //   7. resolve() after ICE 'connected'
    const message =
      'WebRTC transport is reserved for a future release; ' +
      'signaling protocol, SDP/ICE negotiation and RTP payload extraction are pending. ' +
      'Use ws-flv / http-flv / ws-h264 / ws-h265 for now.';
    // 让上层重连逻辑感知到失败,而非静默挂起。
    queueMicrotask(() => {
      this.emit('error', new Error(message));
      this.emit('close', { reason: 'webrtc-not-implemented' });
    });
    throw new Error(message);
  }

  async close(_reason?: string): Promise<void> {
    this.closedByUser = true;
    // TODO: pc.close()
    this.removeAllListeners();
  }

  getStats(): TransportStats {
    return { ...this.stats };
  }

  /** 测试用:是否被用户主动关闭 */
  isClosedByUser(): boolean {
    return this.closedByUser;
  }
}
