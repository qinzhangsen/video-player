import type { Player } from '../core/Player';

export type ResourceLevel = 'normal' | 'warning' | 'constrained' | 'critical';
export type StreamVariant = 'main' | 'sub';

export interface BrowserResourceSnapshot {
  /** 该快照采集时的 performance 时间戳，单位毫秒。 */
  sampledAt: number;
  /** 浏览器支持时提供的 JS Heap 信息；不代表 Edge GPU 进程或整机物理内存。 */
  jsHeap?: {
    usedBytes: number;
    totalBytes: number;
    limitBytes: number;
    usedRatio: number;
  };
  /** measureUserAgentSpecificMemory 的异步结果；可能因浏览器或隔离策略而缺失。 */
  userAgentMemoryBytes?: number;
  /** 主线程健康信号；不能直接解释为 CPU 使用率。 */
  eventLoop: {
    lagMs: number;
    longTaskCount: number;
    worstLongTaskMs: number;
  };
}

export interface PlayerResourceSnapshot {
  playerId: string;
  priority: number;
  /** 当前由业务确认正在播放的档位。 */
  variant: StreamVariant;
  visible: boolean;
  sampledAt: number;
  backend?: string;
  bufferedAheadSeconds: number;
  readyState: number;
  paused: boolean;
  totalFrames?: number;
  droppedFrames?: number;
  /** 连续达到配置数量的完整采样窗口后确认的最高掉帧等级。 */
  sustainedDropLevel: ResourceLevel;
  /** 最近一个完整采样窗口的掉帧率；单独出现不会触发降级。 */
  droppedRatio: number;
  fps: number;
  lastFrameAgeMs: number;
  playbackStalled: boolean;
}

export interface ResourceStateSnapshot {
  /** 多个浏览器与播放器信号归并后的全局等级。 */
  level: ResourceLevel;
  /** 是否允许新增一路；false 时 reserve() 会拒绝并给出原因。 */
  canStart: boolean;
  /** 下一路建议使用的码流档位；不允许新增时为 null。 */
  recommendedVariant: StreamVariant | null;
  sampledAt: number;
  browser: BrowserResourceSnapshot;
  players: PlayerResourceSnapshot[];
  activePlayers: number;
  mainPlayers: number;
  subPlayers: number;
  reason?: string;
}

export interface ResourceAdmissionRequest {
  /** 业务摄像头标识，随拒绝事件返回，播放器库不解释其格式。 */
  cameraId?: string;
  /** 降级排序优先级，数值越小越先被建议切换到子码流。 */
  priority?: number;
  preferredVariant?: StreamVariant;
}

export interface ResourceAdmissionDecision {
  /** 是否获准创建播放器。 */
  allowed: boolean;
  recommendedVariant: StreamVariant | null;
  /** 成功准入时用于 commit() 的短期令牌；失败/取消时应调用 release()。 */
  token?: string;
  expiresAt?: number;
  reason?: string;
}

export interface ResourceGovernorOptions {
  /** 浏览器与播放器资源状态的采样间隔，单位为毫秒。 */
  sampleIntervalMs?: number;
  /** 两次单路降级建议之间的最短等待时间，单位为毫秒。 */
  downgradeCooldownMs?: number;
  /** 提升掉帧资源等级所需连续超标的完整采样窗口数。 */
  droppedSustainedSamples?: number;
  /** 准入令牌的有效期；获取流地址或初始化播放器超时后应 release()。 */
  reservationTtlMs?: number;
  /** JS Heap 使用比例的三个资源等级阈值，范围为 0 到 1。 */
  warningHeapRatio?: number;
  constrainedHeapRatio?: number;
  criticalHeapRatio?: number;
  /** 单次长任务或事件循环延迟的三个等级阈值，单位为毫秒。 */
  warningLongTaskMs?: number;
  constrainedLongTaskMs?: number;
  criticalLongTaskMs?: number;
  /** 每个掉帧窗口的三个等级阈值，范围为 0 到 1。 */
  warningDroppedRatio?: number;
  constrainedDroppedRatio?: number;
  criticalDroppedRatio?: number;
  /** 同一时刻被判定卡顿的通道数量达到此值时进入 critical。 */
  criticalStallCount?: number;
}

export interface ResourceGovernorEvents {
  /** 仅当全局资源等级发生变化时触发。 */
  stateChanged: ResourceStateSnapshot;
  /** 每次资源采样都会触发，可用于刷新面板中的完整指标。 */
  snapshot: ResourceStateSnapshot;
  /** 资源持续紧张时的单路降级建议；业务负责获取子码流地址并执行切换。 */
  qualityRecommended: {
    playerId: string;
    from: 'main';
    to: 'sub';
    reason: string;
  };
  /** 新增播放被拒绝时触发。 */
  admissionDenied: {
    request: ResourceAdmissionRequest;
    reason: string;
  };
  /** 所有可降级通道已是子码流但仍严重紧张时，给出暂停候选，不自动暂停。 */
  emergencyPauseRecommended: {
    playerId: string;
    reason: string;
  };
}

export interface ResourcePlayerRegistration {
  player: Player;
  variant?: StreamVariant;
  priority?: number;
  visible?: boolean;
  cameraId?: string;
}
