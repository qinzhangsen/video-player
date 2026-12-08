# MSE 起播后切换 WebRTC：演示与管理端接入

本能力适用于先通过媒体服务器播放 HTTP-FLV / WS-FLV，再尝试设备 WebRTC 的场景。组件不理解设备协议：管理端负责 RTSP 起播、权限、ICE 配置、业务信令、共享流计数和多屏排队；播放器负责 PeerConnection、出帧检查、显示层切换与本地回退。

同一个 `WebRtcSignalingAdapter` 也可以直接注入主路：`player.play({ protocol: 'webrtc', url: 'injected://signaling', signaling: adapter })`。主路会像候选路一样消费 Answer 并建立连接，但不做 MSE → WebRTC 的画面切换和帧数确认；需要“先 FLV 兜底、出帧稳定后再切 WebRTC”时仍使用本指南的候选接口。

## 1. 在 main 演示中使用

运行 `pnpm dev`，打开页面后选择顶部的“单路演示”。

1. 在“视频源”选择 `ws-flv` 或 `http-flv`，填写已可播放的 FLV 地址并连接。地址应由管理端先调用起播 API、确认流上线后取得。页面不调用 RTSP 起流/停止接口。
2. 等待状态为 `playing`。在“MSE → WebRTC 候选切换”中选择信令来源。
3. 点击“连接候选”。此时 MSE 继续显示，候选必须呈现至少两帧后才会显示就绪。
4. 点击“切换画面”。示例采用默认提交策略：关闭浏览器 MSE 连接，将 WebRTC 显示出来。
5. 点击“取消 / 回退”恢复 MSE；也可在协商期间取消。断开/重连播放器会取消旧任务，迟到结果不能操作新的播放器。

页面保留原有模式切换行为：切回监控墙不会自动断开单路播放器。验证结束后先点单路“断开”，再开始多屏压测，避免测试连接继续占用资源。

候选接入示例位于 [src/main.ts](../src/main.ts)、[src/demo/CandidateDemo.ts](../src/demo/CandidateDemo.ts) 与 [src/demo/candidateSignaling.ts](../src/demo/candidateSignaling.ts)。面板、交互编排和信令适配分别维护，演示代码不会打进库的公共入口。

### 本地测试画面

该模式在当前浏览器创建一个发送端 PeerConnection，以 canvas 生成时间和移动色块，通过真实 Offer/Answer 向播放器传输。无需平台接口、metaRTC 设备或摄像头权限，但仍需一个正在播放的 MSE 主路作为切换前提。

此模式用于检查“候选准备 → 出帧 → 提交 → 截图/音量控件目标 → 取消回退”的接线。它没有音轨，也不验证设备编码兼容、MQTT 应答、远端网络和 NAT 穿透。页面需运行在支持 WebRTC 的浏览器和可用的安全上下文中，通常使用 localhost 或 HTTPS。

### 管理端业务 API

该模式演示实时视频，填写以下信息：

| 输入 | 用途 |
| --- | --- |
| 业务 API 前缀 | 默认 `/admin-api`；跨域时填写 `https://平台地址/admin-api` |
| 通道 ID | 正整数 `channelId`，与主路播放的通道保持一致 |
| 访问令牌 | 可选，作为 `Authorization: Bearer ...`；使用登录 Cookie 时可留空 |

请求携带 `credentials: 'include'`；实际鉴权、租户/项目请求头和跨域配置请按管理端实现调整。示例不记录令牌到 localStorage，也不输出到日志。

请求顺序与示例期望的响应如下：

```text
POST /admin-api/video/p2p/ice
请求体：{}
响应：{"code":0,"data":{"iceServers":[{"urls":"stun:服务器地址"}]},"msg":""}

POST /admin-api/video/p2p/start
请求体：{"channelId":123,"offer":"播放器生成的完整 SDP"}
响应：{"code":0,"data":{"answer":"设备完整 SDP","sessionId":"业务会话 ID"},"msg":""}
```

`iceServers` 使用浏览器的 ICE Server 结构，可包含多个 STUN/TURN 地址及 TURN 临时凭据。如果后端字段不同，在 `createApiSignaling()` 中做映射。演示为 ICE 请求到出帧设置 40 秒外部上限，播放器准备总时限设为 30 秒，单次信令应答时限设为 20 秒。

当前业务接口清单没有定义 P2P 停止路径，因此示例未实现 `release` HTTP 请求。正式管理端需要接入实际会话停止/超时回收能力。浏览器关闭 PeerConnection 不等同于服务端已回收设备会话。

监控墙可选择 `5×5 = 25`；当前候选交互入口在单路演示中，监控墙不会自动为所有窗口同时启动候选。

## 2. 管理端与播放器的职责

| 管理端/视频服务 | 播放器 |
| --- | --- |
| RTSP 起播，等媒体服务器确认上线，返回 FLV URL | `play()` 播放 MSE 主路 |
| 判断主路稳定，排入全局队列，获取 ICE | `prepareCandidate()` 创建接收端与完整 SDP Offer |
| 注入 `negotiate()`，通过 API → IoT/MQTT → metaRTC 设备交换信令 | 消费 Answer，建连并确认帧在推进 |
| 决定提交时机，处理业务暂停、seek、停止 | `commitCandidate()` 交换可见 video 和音频目标 |
| 共享 RTSP 引用计数、回放会话及异常资源回收 | 候选失败保留/恢复主路，销毁浏览器连接 |

管理端应将业务调用注入回调，不能提前用另一条 PeerConnection 生成 Offer 再把 Answer 塞入播放器。SDP 与生成它的 PeerConnection 绑定，Offer 必须来自当前候选。

## 3. 最小接入代码

下面的 `api` 是管理端封装，处理 `/admin-api`、鉴权与 `code/data/msg` 解包。

```ts
import { Player, type WebRtcSignalingAdapter } from 'hq-video-player';

const rtsp = await api.startVideo(channelId); // 等待媒体服务器确认上线
const player = new Player({ container: '#camera', decoderBackend: 'mse', isLive: true });
player.play({ protocol: 'ws-flv', url: rtsp.wssFlv });

// 应在主路出帧且满足管理端稳定策略后进入该函数；不要紧接 play() 直接调用。
async function upgrade(signal: AbortSignal) {
  const ice = await api.getP2pIce({ signal });
  const signaling: WebRtcSignalingAdapter = {
    async negotiate({ offerSdp, signal }) {
      const data = await api.startP2p({ channelId, offer: offerSdp }, { signal });
      return { answerSdp: data.answer, sessionId: data.sessionId };
    },
    // 在这里接入实际存在的会话释放方法；不要使用未经后端确认的停止路径。
    // release: (sessionId, reason) => applicationSessionManager.release(sessionId, reason),
  };
  const id = await player.prepareCandidate({
    signaling, iceServers: ice.iceServers, signal,
    readyFrameCount: 2, readyTimeoutMs: 30_000, signalingTimeoutMs: 20_000,
  });
  if (signal.aborted) { player.cancelCandidate(id); return; }
  try {
    player.commitCandidate(id);
  } catch (error) {
    player.cancelCandidate(id); // 例如主路已经暂停或录制未结束
    throw error;
  }
}

// 交给管理端全局调度器触发；catch 负责业务提示/退避，MSE 可继续播放。
const attempt = new AbortController();
// await upgrade(attempt.signal);
// 移除窗口时先撤销任务，再销毁播放器；共享流引用释放由管理端执行。
// attempt.abort(); player.destroy();
```

组件只检查当前主路是否 `playing`，并不自动判断其已连续稳定多少秒。管理端应结合帧时间、错误、可见性和业务策略决定启动时机。取消队列中的任务与关闭已激活的候选是两件事：播放器仍须被取消或销毁。

## 4. API、参数与事件

| 方法 | 行为 |
| --- | --- |
| `prepareCandidate(options): Promise<string>` | 仅支持当前正在播放的、video 渲染的 MSE 主路；准备成功返回候选 ID；再次准备会替换原候选 |
| `commitCandidate(id, options?): void` | 校验候选 ID、帧新鲜度、主路状态及录制状态后切换；失败抛错，管理端决定重试或取消 |
| `cancelCandidate(id?): void` | 无 ID 则取消当前候选；传旧 ID 不影响新候选；激活后取消会恢复 MSE |

`prepareCandidate()` 返回的是“就绪”而不是“已切换”。播放器不把预热失败转换为主路的 `error` 状态；管理端需要同时捕获 Promise 拒绝并监听 `candidateState`。

| `PlayerCandidateOptions` 字段 | 默认值/语义 |
| --- | --- |
| `signaling` | 必填：异步 `negotiate({ offerSdp, signal })` 返回 `{ answerSdp, sessionId? }` |
| `iceServers` | 默认空数组；管理端提供 STUN/TURN 配置 |
| `signal` | 可选取消信号，准备期间及激活后均可撤销候选 |
| `receiveAudio` | `false`；需要设备音频时显式启用 |
| `preferredCodec` | 可选 `h264` / `h265`；具体编码支持取决于浏览器、设备和 SDP |
| `sourceUrl` | 统计标识，默认 `injected://signaling`；不会向此地址请求信令 |
| `playback` | 可选回放起止时间锚点；不下发设备播放控制 |
| `readyFrameCount` | `2`；不同 PTS 的呈现帧计数，不保证内容质量/花屏检测 |
| `readyTimeoutMs` | `30000` 毫秒；从候选启动到足够帧确认的总时限 |
| `signalingTimeoutMs` | 管线默认 `8000` 毫秒；设备长应答场景建议显式配置 |
| `firstFrameTimeoutMs` | 管线默认 `8000` 毫秒；轨道/首帧等待时限 |
| `frameTimeoutMs` | `5000` 毫秒；出帧后的无新帧阈值，按约 1 秒周期检测，暂停期间跳过 |

帧数应传正整数，超时应传有限正数。业务接口的 ICE 获取在 `prepareCandidate()` 之前，由管理端单独设置取消和超时。

`WebRtcSignalingAdapter.release(sessionId, reason)` 是可选的资源清理通知，原因为 `cancelled` / `failed` / `stopped` / `replaced`。本地清理不等待回调成功，也不会重试。业务请求忽略取消信号时，播放器仍会结束等待；迟到应答若带有会话 ID，会尝试通知释放。如果 HTTP 请求已经取消而浏览器从未拿到会话 ID，必须由服务端幂等/超时策略负责清理。不要把 `reason` 当成设备命令字直接下发，管理端应自行映射。

| 事件 | 含义 |
| --- | --- |
| `candidateState` | `{ candidateId, state, error? }`，状态为 `connecting/ready/active/failed/cancelled` |
| `handover` | `{ active: 'candidate' \| 'primary', candidateId }`，表示可见层已切换，不代表回退主路已重新出帧 |
| `streamEnd` | 轨道自然结束向管理端报告，需处理回放结束/停止；不会自动重播旧回放 |

## 5. 显示切换、回退与资源策略

候选使用第二个 video 并静音预热，出帧后交换可见层与音频状态。复用同一个 video 会覆盖原 src/srcObject 并重新初始化缓冲，因此此实现使用双元素。截图和新录制读取当前活动元素，旋转/缩放作用于两路。

连续出帧检查可避免在仅 ICE connected 或只有轨道时就切换，但不是画面内容检测：设备花屏、黑帧、编码错误以及浏览器合成/自动播放问题仍需联调，不能承诺绝对无黑屏。MSE 与设备直连的实时延迟不同，切换可能发生时间跳变。

默认 `commitCandidate(id)` 关闭本地 MSE 传输/解码，节约 25 路分屏资源。运行中的候选断流时会恢复原 MSE 地址，但须重新连接和缓冲，期间可能出现空白/等待。后台原 RTSP 已被管理端停止时，需要管理端重新起流和更新有效地址，播放器无法代替业务重建。

`commitCandidate(id, { keepPrimaryPlaying: true })` 当前实现保留 MSE 会话并软暂停主视频，而非持续保持两路同步播放；带宽和缓冲保留行为由 MSE 管线控制，不能保证回切到最新实时帧。生产项目若需要定时回收、持续保温或“回退首帧后再隐藏旧画面”，应先定义资源策略再扩展该能力。

提交候选前必须结束现有录制，否则 `commitCandidate()` 会抛错。激活后新录制可以使用候选元素；回退前应由管理端停止录制，否则录制仍绑定旧元素，无法跨路无缝续录。

## 6. 25 路调度示例

并发协商额度与长期活跃连接数量是两个概念。推荐先以最多 2 条准备任务并行、启动间隔 500 毫秒进行压测；这只是起点，不代表浏览器能承载 25 路给定分辨率。选中/可见窗口应优先，窗口移除须撤销任务，失败应退避后重新排队。

下面是管理端的有限批次示例。每个 job 持有独立的 signal，并执行上一节 `upgrade()` 的“ICE → prepare → commit”流程。整个页面只运行一个批次调度器；新增/轮巡任务需合并到同一队列，不能反复为每批窗口创建新调度器。

```ts
type Job = { signal: AbortSignal; run(): Promise<void> };

async function upgradeVisibleWindows(jobs: Job[]) {
  const running = new Set<Promise<void>>();
  for (const job of jobs) {
    if (job.signal.aborted) continue;
    if (running.size >= 2) await Promise.race(running);
    if (job.signal.aborted) continue;
    const task = job.run().catch((error) => {
      if (!job.signal.aborted) console.warn('当前窗口保留 MSE，候选失败', error);
    }).finally(() => { running.delete(task); });
    running.add(task);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await Promise.all(running);
}
```

队列额度应覆盖 ICE 配置请求到出帧/提交完成，而不仅限制 `/p2p/start` HTTP 请求。每个播放器内部会禁止候选自动重连；失败重新入队的时机由管理端控制。切换成功不意味浏览器硬件解码数量充足，要在目标设备评估 CPU/GPU、内存、网络、首帧时延和页面隐藏时的节流行为。

## 7. metaRTC、回放和联调

设备框架不影响注入接口，只要 metaRTC 对端与浏览器 WebRTC 的 SDP、ICE、DTLS/SRTP 和编码兼容即可。本协议不使用 Trickle ICE；浏览器收集完候选再发送 Offer，设备也需要把完整候选放进 Answer。直连失败可经 TURN 中继，TURN 服务器会承载媒体，IFAS 业务服务不承载媒体。

管理端演示仅发送实时 `{ channelId, offer }`，未实现回放、seek、倍速和文件 DataChannel。回放扩展时，管理端应在 `negotiate()` 中带上 `playType/startTime/endTime`，统一接口的毫秒/秒单位，并利用 `actualStartTime` 对齐回放时间轴。`playback` 只提供播放器时间显示锚点，不会自动对齐两路、seek 到当前 MSE 进度，也不会停止旧 RTSP 回放。当前通用回退会重新使用原 MSE 地址，回放业务应自行确保其时间位置正确。

建议按以下顺序联调：

1. 本地画面能就绪并切换；预热取消、激活回退、断开后重连均无残留 PeerConnection。
2. 真设备 ICE/Answer 返回符合契约；离线、权限拒绝、空 SDP、信令超时和只有轨道无帧时保留主路。
3. 主路暂停或正在录像时不提交；设备断流会回退，回放自然结束由管理端停止会话。
4. 用目标部署网络验证 host/srflx/relay 路径，再逐步从 1 路增加到 25 路，观察并发和本地资源回收。
