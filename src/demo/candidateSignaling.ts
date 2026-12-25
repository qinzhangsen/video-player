import type { WebRtcSignalingAdapter } from '../renderer/WebRtcSignalingAdapter';
import { WEBRTC_CONTROL_LABEL, WEBRTC_CONTROL_PROTOCOL } from '../renderer/WebRtcControlChannel';

/** 演示端业务响应结构；接入实际管理端时在此处适配字段和鉴权。 */
interface ApiResult<T> { code: number; data: T; msg?: string }
interface IceConfig { iceServers: RTCIceServer[] }
interface P2pAnswer { answer: string; sessionId: string }

/**
 * 管理端信令示例：先查 ICE，再把播放器生成的完整 Offer 交给视频服务。
 * 浏览器不直接访问设备 MQTT；服务端负责等待设备 Ack 并返回 Answer。
 */
export async function createApiSignaling(
  baseUrl: string,
  channelId: number,
  token: string,
  signal: AbortSignal,
): Promise<{ iceServers: RTCIceServer[]; signaling: WebRtcSignalingAdapter }> {
  const base = baseUrl.trim().replace(/\/$/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token.trim()) headers.Authorization = `Bearer ${token.trim().replace(/^Bearer\s+/i, '')}`;

  async function post<T>(path: string, body: object, requestSignal: AbortSignal): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method: 'POST', headers, credentials: 'include', body: JSON.stringify(body), signal: requestSignal,
    });
    if (!response.ok) throw new Error(`业务接口返回 HTTP ${response.status}`);
    const result = await response.json() as ApiResult<T>;
    if (result.code !== 0) throw new Error(result.msg || `业务接口失败：${result.code}`);
    return result.data;
  }

  const ice = await post<IceConfig>('/video/p2p/ice', {}, signal);
  if (!Array.isArray(ice?.iceServers)) throw new Error('ICE 响应缺少 data.iceServers 数组');
  return {
    iceServers: ice.iceServers,
    signaling: {
      async negotiate({ offerSdp, signal: requestSignal }) {
        // 初始通道、码流通过 P2pStart 确定，控制通道打开后不重复发送初始化消息。
        const result = await post<P2pAnswer>('/video/p2p/start', {
          channelId, streamType: 0, playType: 'live', offer: offerSdp,
        }, requestSignal);
        if (!result?.answer || !result.sessionId) throw new Error('P2P 响应缺少 answer 或 sessionId');
        return { answerSdp: result.answer, sessionId: result.sessionId };
      },
      // 当前业务契约未定义 P2P 停止接口，因此不虚构 release 请求。
      // 正式接入时应补上真实的会话释放回调；后端仍需负责失联/超时回收。
    },
  };
}

/**
 * 本地对端只用于演示：以 canvas 测试画面作为发送端，生成真实 WebRTC Answer。
 * 不访问设备，不申请摄像头权限，也不验证 MQTT、metaRTC 或 NAT 穿透能力。
 */
export function createLocalSignaling(): { signaling: WebRtcSignalingAdapter; dispose: () => void } {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const context = canvas.getContext('2d');
  if (!context || typeof canvas.captureStream !== 'function') throw new Error('浏览器不支持画布媒体流');
  let counter = 0;
  let streamType = 0;
  let mediaEpoch = 1;
  const colors = ['#88a8ff', '#52c9ff', '#57e7cb', '#f6d56c', '#ff876c', '#d596ff'];
  const background = context.createLinearGradient(0, 0, 640, 360);
  background.addColorStop(0, '#0c1932');
  background.addColorStop(1, '#163b72');
  const draw = () => {
    const scale = canvas.width / 640;
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.fillStyle = background;
    context.fillRect(0, 0, 640, 360);
    context.fillStyle = '#ffffff0c';
    for (let i = 0; i < 640; i += 40) {
      context.fillRect(i, 0, 1, 360);
      context.fillRect(0, i, 640, 1);
    }
    context.fillStyle = '#5ae9c3';
    context.fillRect(40, 41, 9, 9);
    context.fillStyle = '#dbeaff';
    context.font = '600 16px sans-serif';
    context.fillText('WebRTC   /   ' + (streamType ? '子码流' : '主码流'), 60, 52);
    context.fillText(canvas.width + ' × ' + canvas.height, 518, 52);
    context.fillStyle = '#ffffff';
    context.font = '600 68px monospace';
    context.fillText(new Date().toTimeString().slice(0, 8), 36, 180);
    context.fillStyle = '#a4c4f7';
    context.font = '16px monospace';
    context.fillText('HQ VIDEO   /   LOCAL TEST', 40, 218);
    const phase = counter++ % 60;
    for (let i = 0; i < 60; i++) {
      const angle = (i / 30 - 0.5) * Math.PI;
      const size = i % 5 ? 3 : 5;
      context.fillStyle = i <= phase ? '#6ee4ff' : '#446595';
      context.fillRect(506 + Math.cos(angle) * 72, 168 + Math.sin(angle) * 72, size, size);
    }
    context.font = '500 30px monospace';
    context.fillStyle = '#ffffff';
    context.fillText(String(phase).padStart(2, '0'), 491, 180);
    colors.forEach((color, i) => {
      context.fillStyle = color;
      context.fillRect(40 + i * 94, 282, 90, 28);
    });
  };
  draw();
  const stream = canvas.captureStream(10);
  // 构造失败时也要停止画布轨道；启动成功后才创建绘制定时器。
  // 在不支持 WebRTC 或资源不足的浏览器中，不能留下后台发送任务。
  let peer: RTCPeerConnection | undefined;
  try {
    peer = new RTCPeerConnection({ iceServers: [] });
    for (const track of stream.getTracks()) peer.addTrack(track, stream);
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    peer?.close();
    throw error;
  }
  const sender = peer;
  const results = new Map<string, { payload: string; result: string }>();
  sender.ondatachannel = ({ channel }) => {
    if (channel.label !== WEBRTC_CONTROL_LABEL || channel.protocol !== WEBRTC_CONTROL_PROTOCOL) {
      channel.close();
      return;
    }
    channel.onmessage = ({ data }) => {
      // 此处模拟的是设备端命令执行，业务命令不能放进播放器的通用传输层。
      if (typeof data !== 'string') return;
      let request: { type?: string; requestId?: string; command?: string; params?: { streamType?: number } };
      try { request = JSON.parse(data); } catch { return; }
      if (!request || request.type !== 'request' || !request.requestId) return;
      const cached = results.get(request.requestId);
      if (cached) {
        if (cached.payload === data) channel.send(cached.result);
        return;
      }
      // 模拟端仅实现切流。实际设备的不支持/失败错误码由后端统一定义。
      if (request.command !== 'switchStream'
        || (request.params?.streamType !== 0 && request.params?.streamType !== 1)) return;
      if (request.params.streamType !== streamType) {
        streamType = request.params.streamType;
        mediaEpoch += 1;
        canvas.width = streamType === 0 ? 640 : 320;
        canvas.height = streamType === 0 ? 360 : 180;
        draw();
      }
      const result = JSON.stringify({
        type: 'response', requestId: request.requestId, command: request.command, code: 0, msg: 'ok',
        data: {
          status: 'playing', streamType, mediaEpoch,
          codec: sender.getSenders().find((item) => item.track?.kind === 'video')
            ?.getParameters().codecs[0]?.mimeType.split('/')[1]?.toLowerCase() ?? 'unknown',
        },
      });
      results.set(request.requestId, { payload: data, result });
      channel.send(result);
    };
  };
  const timer = window.setInterval(draw, 100);
  const dispose = () => {
    window.clearInterval(timer);
    stream.getTracks().forEach((track) => track.stop());
    sender.close();
    results.clear();
  };

  return {
    dispose,
    signaling: {
      async negotiate({ offerSdp, signal }) {
        const onAbort = () => dispose();
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (signal.aborted) throw new Error('本地协商已取消');
          await sender.setRemoteDescription({ type: 'offer', sdp: offerSdp });
          await sender.setLocalDescription(await sender.createAnswer());
          await waitForLocalIce(sender, signal);
          return { answerSdp: sender.localDescription!.sdp, sessionId: 'local-demo' };
        } catch (error) {
          dispose();
          throw error;
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },
      release: dispose,
    },
  };
}

/** 本地演示也使用完整 SDP；取消、超时、收集成功都必须解绑监听并清理定时器。 */
function waitForLocalIce(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      window.clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', onChange);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onChange = () => { if (peer.iceGatheringState === 'complete') finish(); };
    const onAbort = () => finish(new Error('本地协商已取消'));
    const timer = window.setTimeout(() => finish(new Error('本地 ICE 收集超时')), 5_000);
    peer.addEventListener('icegatheringstatechange', onChange);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    else onChange();
  });
}
