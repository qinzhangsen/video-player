import type { WebRtcSignalingAdapter } from '../renderer/WebRtcSignalingAdapter';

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
        const result = await post<P2pAnswer>('/video/p2p/start', { channelId, offer: offerSdp }, requestSignal);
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
  const draw = () => {
    context.fillStyle = '#173f55';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#66e3cc';
    context.fillRect((counter++ * 8) % canvas.width, 270, 50, 30);
    context.fillStyle = '#ffffff';
    context.font = '28px sans-serif';
    context.fillText('本地 WebRTC 候选画面', 45, 120);
    context.fillText(new Date().toLocaleTimeString(), 45, 175);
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
  const timer = window.setInterval(draw, 100);
  const dispose = () => {
    window.clearInterval(timer);
    stream.getTracks().forEach((track) => track.stop());
    sender.close();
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
