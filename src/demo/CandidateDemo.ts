import type { Player } from '../core/Player';
import type { PlayerEventsMap } from '../core/PlayerEvents';
import { createApiSignaling, createLocalSignaling } from './candidateSignaling';

/** 单路演示面板的候选接入区；所有输入仅保存在当前页面内存中。 */
export const candidateDemoMarkup = `
  <div class="single-card" id="candidate-demo">
    <div class="single-title">MSE → WebRTC 候选切换</div>
    <div class="single-row">
      <label for="c-mode">信令来源</label>
      <select id="c-mode">
        <option value="local">本地测试画面</option>
        <option value="api">管理端业务 API</option>
      </select>
    </div>
    <div id="c-api-options" hidden>
      <div class="single-row">
        <label for="c-api-base">业务 API 前缀</label>
        <input id="c-api-base" value="/admin-api" placeholder="https://平台地址/admin-api" />
      </div>
      <div class="single-row">
        <label for="c-channel">通道 ID</label>
        <input id="c-channel" type="number" min="1" step="1" placeholder="channelId" />
      </div>
      <div class="single-row">
        <label for="c-token">访问令牌（可选）</label>
        <input id="c-token" type="password" autocomplete="off" placeholder="使用登录 Cookie 时可留空" />
      </div>
    </div>
    <div class="single-btns">
      <button class="single-btn" id="c-prepare" disabled>连接候选</button>
      <button class="single-btn" id="c-commit" disabled>切换画面</button>
      <button class="single-btn" id="c-cancel" disabled>取消 / 回退</button>
    </div>
    <p id="c-status" role="status" aria-live="polite" style="font-size:12px;line-height:1.6;overflow-wrap:anywhere">
      请先连接 MSE 视频，等待正常播放后连接候选。
    </p>
  </div>
`;

/**
 * 演示控制器只编排一次候选尝试，不把管理端业务依赖带入 Player。
 * 手动点击便于观察每一步；多屏生产接入应由一个共享队列调用相同 Player API。
 */
export function wireCandidateDemo(isRecording: () => boolean) {
  const mode = document.getElementById('c-mode') as HTMLSelectElement;
  const apiOptions = document.getElementById('c-api-options')!;
  const apiBase = document.getElementById('c-api-base') as HTMLInputElement;
  const channel = document.getElementById('c-channel') as HTMLInputElement;
  const token = document.getElementById('c-token') as HTMLInputElement;
  const prepare = document.getElementById('c-prepare') as HTMLButtonElement;
  const commit = document.getElementById('c-commit') as HTMLButtonElement;
  const cancel = document.getElementById('c-cancel') as HTMLButtonElement;
  const status = document.getElementById('c-status')!;
  let player: Player | null = null;
  let controller: AbortController | null = null;
  let candidateId: string | null = null;
  let phase: PlayerEventsMap['candidateState']['state'] | 'idle' | 'fetching' = 'idle';
  let disposeLocal: (() => void) | undefined;
  let subscriptions: Array<() => void> = [];

  const labels: Record<PlayerEventsMap['candidateState']['state'], string> = {
    connecting: '正在协商，MSE 继续播放…',
    ready: '候选已出帧，可以点击“切换画面”。',
    active: '当前播放 WebRTC，点击“取消 / 回退”恢复 MSE。',
    failed: '候选失败，播放器保留或恢复 MSE。',
    cancelled: '候选已取消，使用 MSE 主路。',
  };

  /** 每次状态更新都重算按钮，避免主路暂停/失败或录制时提交候选。 */
  function refresh(): void {
    const stats = player?.getStats();
    const msePlaying = stats?.status === 'playing' && stats.decoder?.backend === 'mse';
    prepare.disabled = !msePlaying || controller !== null || isRecording();
    commit.disabled = phase !== 'ready' || !msePlaying || isRecording();
    cancel.disabled = controller === null && candidateId === null;
    mode.disabled = controller !== null;
    for (const input of [apiBase, channel, token]) input.disabled = controller !== null;
  }

  /**
   * 先使异步任务失效再取消媒体路；旧 API 返回时只能丢弃，不能操作新建的 Player。
   * 销毁播放器时仅调用 reset，不在这里擅自请求设备停止或释放共享 RTSP。
   */
  function reset(): void {
    const previous = controller;
    controller = null;
    previous?.abort();
    disposeLocal?.();
    disposeLocal = undefined;
    subscriptions.forEach((unsubscribe) => unsubscribe());
    subscriptions = [];
    player = null;
    candidateId = null;
    phase = 'idle';
    status.textContent = '请先连接 MSE 视频，等待正常播放后连接候选。';
    refresh();
  }

  function bind(next: Player): void {
    reset();
    player = next;
    subscriptions = [
      next.on('candidateState', (event) => {
        phase = event.state;
        candidateId = event.state === 'failed' || event.state === 'cancelled' ? null : event.candidateId;
        status.textContent = `${labels[event.state]}${event.error ? ` ${event.error.code}: ${event.error.message}` : ''}`;
        if (event.state === 'failed' || event.state === 'cancelled') {
          controller = null;
          disposeLocal?.();
          disposeLocal = undefined;
        }
        refresh();
      }),
      next.on('stats', refresh),
      next.on('state', refresh),
      next.on('recordStart', refresh),
      next.on('recordStop', refresh),
      next.on('destroy', reset),
    ];
    refresh();
  }

  prepare.addEventListener('click', async () => {
    const current = player;
    if (!current || prepare.disabled) return;
    const attempt = new AbortController();
    controller = attempt;
    phase = 'fetching';
    status.textContent = '正在准备候选连接…';
    refresh();
    // ICE API 本身也需要时限；候选内部另有 30 秒总就绪时限。
    const timeout = window.setTimeout(() => attempt.abort(), 40_000);
    try {
      let config;
      if (mode.value === 'api') {
        const channelId = Number(channel.value);
        if (!Number.isSafeInteger(channelId) || channelId <= 0) throw new Error('请填写有效的通道 ID');
        config = await createApiSignaling(apiBase.value, channelId, token.value, attempt.signal);
      } else {
        const local = createLocalSignaling();
        disposeLocal = local.dispose;
        config = { iceServers: [], signaling: local.signaling };
      }
      // fetch 可能恰好在用户断开或换源后返回，必须复查本次任务是否仍有效。
      if (controller !== attempt || player !== current || attempt.signal.aborted) return;
      await current.prepareCandidate({
        ...config,
        signal: attempt.signal,
        receiveAudio: false,
        readyFrameCount: 2,
        readyTimeoutMs: 30_000,
        // 设备 Ack 的等待通常长于普通 HTTP 请求，仍须受总就绪时限约束。
        signalingTimeoutMs: 20_000,
      });
    } catch (error) {
      if (controller !== attempt || player !== current) return;
      controller = null;
      current.cancelCandidate();
      candidateId = null;
      phase = 'failed';
      disposeLocal?.();
      disposeLocal = undefined;
      status.textContent = `候选准备失败，保留 MSE：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      window.clearTimeout(timeout);
      refresh();
    }
  });

  commit.addEventListener('click', () => {
    if (!candidateId || !player) return;
    try {
      player.commitCandidate(candidateId);
    } catch (error) {
      // 提交失败不代表必须销毁候选，例如用户仍在录像；可结束录像后再试。
      status.textContent = `尚未切换：${error instanceof Error ? error.message : String(error)}`;
    }
    refresh();
  });

  cancel.addEventListener('click', () => {
    const previous = controller;
    controller = null;
    previous?.abort();
    player?.cancelCandidate();
    disposeLocal?.();
    disposeLocal = undefined;
    candidateId = null;
    phase = 'cancelled';
    status.textContent = labels.cancelled;
    refresh();
  });
  mode.addEventListener('change', () => { apiOptions.hidden = mode.value !== 'api'; });
  return { bind, reset, refresh };
}
