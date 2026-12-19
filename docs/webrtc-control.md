# WebRTC 通用 DataChannel 控制

组件库负责创建、销毁控制通道、请求关联、串行发送及超时重发；管理平台封装 `switchStream` 等业务命令并解释设备的 `code/data`；设备执行命令。业务命令不写进播放器核心。

## 开启控制通道

直接播放 WebRTC 时在 `SourceOptions` 配置；从 MSE 预热候选时在 `prepareCandidate()` 配置：

```ts
const candidateId = await player.prepareCandidate({
  signaling: {
    async negotiate({ offerSdp, signal }) {
      // startP2p 是管理平台自己的接口封装；响应已解开 CommonResult.data。
      const result = await startP2p({
        channelId,
        streamType: 0,
        playType: 'live',
        offer: offerSdp,
      }, signal);
      return { answerSdp: result.answer, sessionId: result.sessionId };
    },
  },
  dataChannelControl: {
    enabled: true,
    requestTimeoutMs: 5000,
    maxRetryCount: 1,
    retryWindowMs: 60000,
  },
});
player.commitCandidate(candidateId);
```

组件库在首次 `createOffer()` 前创建一个可靠、有序的通道：默认 `label=hq-video-control`、`protocol=hq-video-control.v1`、`ordered=true`、`negotiated=false`。设备固件使用不同契约时，可在 `dataChannelControl.label` / `protocol` 中覆盖；非法值只让控制通道不可用，不影响视频协商。设备 Answer 必须接受相应 SCTP 协商。平台完整透传 SDP；`channelId` 和初始 `streamType` 已由 P2pStart 确定，打开控制通道后不发送初始化消息。

默认关闭该能力，不影响已有 ZLM/WHEP 用法。播放视频成功不代表设备支持控制通道；创建或运行控制通道失败只通知控制状态，不直接触发媒体播放失败。

每个 PeerConnection 一个控制通道。同设备两个视频通道分别 P2pStart、分别建连；label/protocol 可以相同。候选尚未提交时，`player.getWebRtcControl()` 只返回当前播放面的控制句柄，不返回后台候选句柄。

## 管理平台封装切流

```ts
import type { Player } from 'hq-video-player';

interface StreamResult {
  streamType: 0 | 1;
  status: string;
  codec: string;
  mediaEpoch: number;
}

async function switchStream(player: Player, streamType: 0 | 1) {
  // 每次取当前句柄；分屏、换源、回退或销毁后，旧句柄不能继续使用。
  const control = player.getWebRtcControl();
  if (!control) throw new Error('当前播放会话没有控制通道');

  const response = await control.request<StreamResult>({
    command: 'switchStream',
    params: { streamType },
  });

  if (player.getWebRtcControl() !== control) throw new Error('播放会话已更换');
  // 非零业务码原样返回，由管理平台解释；通用传输层只拒绝传输、超时等错误。
  if (response.code !== 0) {
    throw Object.assign(new Error(response.msg || '设备切流失败'), { deviceCode: response.code });
  }
  if (!response.data || (response.data.streamType !== 0 && response.data.streamType !== 1)) {
    throw new Error('设备未返回有效的实际码流类型');
  }
  return response.data;
}
```

`request()` 只发送 `type/requestId/command/params`，自动生成 requestId，缺省 params 为 `{}`；单条 UTF-8 JSON 不超过 16 KiB。`code: 0` 表示成功，非零业务错误码由后端定义。泛型只提供类型提示，实际 `data` 的业务字段仍由平台校验。

DataChannel 处于 connecting 时，请求会等待打开；等待上限为 requestTimeoutMs。发送后每次等待同样的时限，默认最多重发一次，重发使用完全相同的字符串。重发只在 retryWindowMs 内进行；该窗口不得超过协议约定的 60 秒。

同一控制句柄的请求按调用顺序串行执行。设备仍需对 requestId 去重并至少缓存完成结果 120 秒，浏览器重发不能代替设备去重。

## 状态、事件和迟到响应

```ts
let unsubscribe: Array<() => void> = [];

const stopWatching = player.on('webrtcControlChange', ({ control, error }) => {
  unsubscribe.forEach((stop) => stop());
  unsubscribe = [];
  if (!control) {
    // 控制不可用时保持现有视频播放；error 可用于控制能力诊断。
    console.info(error?.message ?? '控制句柄已释放');
    return;
  }
  unsubscribe = [
    control.onStateChange((state) => {
      // pendingRequestId/outcomeUnknown 是本地状态，不发送给设备。
      console.info(state.status, state.pendingRequestId, state.outcomeUnknown);
    }),
    control.onResponse(({ response, late }) => {
      if (late) {
        // 超时不代表设备未执行，迟到结果仍需按设备实际值更新业务状态。
        console.info('迟到设备结果', response);
      }
    }),
    control.onEvent((event) => {
      // 原样透传 state.changed、session.error 等设备事件，不自动改变播放器状态。
      console.info(event.event, event.data);
    }),
  ];
});

// 页面卸载时调用：
// stopWatching();
// unsubscribe.forEach((stop) => stop());
```

最终超时会拒绝 request Promise，并设置 `outcomeUnknown=true`。此时后续排队请求直接拒绝，不再发送；收到匹配的迟到响应后解除阻止，并通过 `onResponse({ late: true })` 通知平台。一直没有结果时由平台决定重新连接；不提供跳过未确认请求的接口。

控制句柄状态为 connecting/open/closed/error；连接重建会生成新句柄。设备 response 必须匹配 requestId 和 command，code 为整数且包含 data；非法 JSON、错误关联和超过限制的消息被忽略。

销毁由播放器管理。平台拿到的 `WebRtcControl` 接口不提供 dispose，也不暴露原始 RTCDataChannel。销毁、故障回退和重建会拒绝旧请求并解除监听；不发送 hello、getState、ping 或 stop。

## 暂停与后端变化

DataChannel 的 pause 只控制设备；本地 video 可能仍停在最后一帧。需要同时暂停本地渲染时调用 `player.pauseMedia()`，它会暂停 video 和播放器心跳，但保留 PeerConnection/DataChannel；`player.resumeMedia()` 恢复。不要用 `player.pause()` 处理 P2P 暂停——主路 WebRTC 的 pause 会卸载管线并触发重新协商。

`player.getActiveBackend()` 与 `backendChange` 事件提供实际生效的渲染后端，候选提交/取消也会通知，适合在 P2P/MSE 之间切换控制路由和 UI 标识，不必等待 stats 轮询。

## 媒体与资源调度

request 成功仅表示收到设备最终响应，不能证明浏览器已呈现新码流。平台使用实际返回的 streamType 更新状态，并结合现有出帧、断帧监测确认画面持续正常。普通帧事件无法证明某帧属于新 mediaEpoch，精确关联需要额外的 RTP 时间映射约定。

平台资源紧张时优先用当前 WebRTC 句柄请求子码流；控制不可用或设备返回不兼容时，继续由平台决定是否重建候选或恢复 MSE。多屏的批次、并发和降级优先级留在平台，不能每个 Player 自行发起整墙切换。编码切换若不符合当前 SDP，仍需重新起播；本功能不增加 SDP 重协商或设备回放控制。

## 本地验证

运行 `pnpm dev`，在 main 的“单路演示”中连接可播放的 MSE 主路，选择“本地测试画面”，勾选设备控制，再连接并提交候选。控制通道打开后使用“切主码流 / 切子码流”。模拟设备改变同一 canvas 媒体轨道的分辨率和画面标签，并返回实际 streamType、协商的编码信息和 mediaEpoch；不会新建 PeerConnection。

业务封装示例位于 `src/demo/controlCommands.ts`，模拟设备位于 `src/demo/candidateSignaling.ts`；二者均不打包进播放器公共入口。ZLM 普通播放端点不能执行本协议，需要使用这个本地模拟端或支持协议的真实设备验证。

自动检查：`node --test tests/*.test.mjs`、`pnpm run lint`、`pnpm run typecheck`、`pnpm run build:package`。发布新版本后，管理平台再更新依赖并接入上述业务封装。
