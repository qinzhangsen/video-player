import { BrowserResourceMonitor } from './BrowserResourceMonitor';
import type {
  ResourceAdmissionDecision,
  ResourceAdmissionRequest,
  ResourceGovernorEvents,
  ResourceGovernorOptions,
  ResourceLevel,
  ResourcePlayerRegistration,
  ResourceStateSnapshot,
  StreamVariant,
  PlayerResourceSnapshot,
} from './resource-types';

interface Registration extends ResourcePlayerRegistration {
  playerId: string;
  lastTotalFrames?: number;
  lastDroppedFrames?: number;
  lastQualitySampleAt?: number;
  lastDropRatio: number;
  sustainedDropLevel: ResourceLevel;
  downgradeNotified: boolean;
  warningDropStreak: number;
  constrainedDropStreak: number;
  criticalDropStreak: number;
}

interface Reservation {
  request: ResourceAdmissionRequest;
  variant: StreamVariant;
  expiresAt: number;
}

type Listener<E extends keyof ResourceGovernorEvents> = (event: ResourceGovernorEvents[E]) => void;

const DEFAULT_OPTIONS: Required<ResourceGovernorOptions> = {
  // 浏览器监控按秒采样；掉帧持续等级另外要求连续三个完整窗口。
  sampleIntervalMs: 1_000,
  // 每次只建议切换一路，留出换流和观察效果的时间。
  downgradeCooldownMs: 3_000,
  droppedSustainedSamples: 3,
  // 防止业务拿到准入结果后长时间未创建播放器，导致容量统计遗漏。
  reservationTtlMs: 15_000,
  // JS Heap 使用量占浏览器报告上限的比例，不等同于整机内存或 GPU 显存比例。
  warningHeapRatio: 0.75,
  constrainedHeapRatio: 0.85,
  criticalHeapRatio: 0.9,
  // Long Task 与事件循环延迟分别描述单次主线程阻塞和定时回调的额外延迟。
  warningLongTaskMs: 100,
  constrainedLongTaskMs: 150,
  criticalLongTaskMs: 200,
  // 每个完整掉帧窗口独立比较这些阈值，再由 droppedSustainedSamples 确认是否持续。
  warningDroppedRatio: 0.05,
  constrainedDroppedRatio: 0.1,
  criticalDroppedRatio: 0.2,
  // 同时处于 frozen/no-signal/无新帧的通道数达到此值时进入 critical。
  criticalStallCount: 3,
};

/** 汇总浏览器整体压力和各播放器状态，用于生成准入与降级建议。 */
export class ResourceGovernor {
  private readonly monitor: BrowserResourceMonitor;
  private readonly options: Required<ResourceGovernorOptions>;
  private readonly registrations = new Map<string, Registration>();
  private readonly reservations = new Map<string, Reservation>();
  private readonly listeners = new Map<keyof ResourceGovernorEvents, Set<Listener<never>>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private latest: ResourceStateSnapshot | null = null;
  private nextDowngradeAt = 0;

  constructor(options: ResourceGovernorOptions = {}, monitor = new BrowserResourceMonitor()) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.monitor = monitor;
  }

  start(): void {
    if (this.timer !== null) return;
    this.monitor.start();
    this.sampleNow();
    this.timer = setInterval(() => this.sampleNow(), this.options.sampleIntervalMs);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.monitor.stop();
  }

  on<E extends keyof ResourceGovernorEvents>(event: E, listener: Listener<E>): () => void {
    let listeners = this.listeners.get(event);
    if (!listeners) {
      listeners = new Set<Listener<never>>();
      this.listeners.set(event, listeners);
    }
    listeners.add(listener as Listener<never>);
    return () => listeners?.delete(listener as Listener<never>);
  }

  getState(): ResourceStateSnapshot | null {
    return this.latest ? cloneState(this.latest) : null;
  }

  reserve(request: ResourceAdmissionRequest = {}): ResourceAdmissionDecision {
    // 同步刷新状态，避免调用方依据过期的准入结果启动码流。
    this.sampleNow();
    const state = this.latest;
    const level = state?.level ?? 'normal';
    if (state && !state.canStart) {
      const reason = this.latest?.reason ?? 'browser resources are constrained';
      this.emit('admissionDenied', { request, reason });
      return { allowed: false, recommendedVariant: null, reason };
    }

    // 资源等级未到 normal 时优先建议子码流；preferredVariant=sub 可由业务主动指定。
    const variant: StreamVariant = request.preferredVariant === 'sub' || level !== 'normal'
      ? 'sub'
      : 'main';
    const token = `resource-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const expiresAt = Date.now() + this.options.reservationTtlMs;
    this.reservations.set(token, { request, variant, expiresAt });
    return { allowed: true, recommendedVariant: variant, token, expiresAt };
  }

  commit(token: string, registration: ResourcePlayerRegistration): void {
    const reservation = this.reservations.get(token);
    this.reservations.delete(token);
    if (!reservation || reservation.expiresAt < Date.now()) {
      throw new Error('ResourceGovernor: admission token is missing or expired');
    }
    // registration.variant 表示业务实际使用的档位；未提供时沿用 reserve() 的建议。
    this.register({
      ...registration,
      variant: registration.variant ?? reservation.variant,
    });
  }

  release(token: string): void {
    // 地址请求失败或业务取消播放时应释放预留，避免后续误用该令牌提交播放器。
    this.reservations.delete(token);
  }

  register(registration: ResourcePlayerRegistration): void {
    const playerId = registration.player.playerId;
    this.registrations.set(playerId, {
      ...registration,
      playerId,
      variant: registration.variant ?? 'main',
      priority: registration.priority ?? 50,
      visible: registration.visible ?? true,
      downgradeNotified: registration.variant === 'sub',
      lastDropRatio: 0,
      sustainedDropLevel: 'normal',
      warningDropStreak: 0,
      constrainedDropStreak: 0,
      criticalDropStreak: 0,
    });
    // 即使播放器由调度器之外的代码销毁，也要及时更新通道统计。
    registration.player.on('destroy', () => this.unregister(playerId));
    this.start();
  }

  unregister(playerId: string): void {
    this.registrations.delete(playerId);
    if (this.registrations.size === 0) this.stop();
  }

  updateVariant(playerId: string, variant: StreamVariant): void {
    const registration = this.registrations.get(playerId);
    if (!registration) return;
    registration.variant = variant;
    // 切换成功后更新实际档位；再次降级前仍由全局冷却时间控制节奏。
    registration.downgradeNotified = variant === 'sub';
    this.sampleNow();
  }

  private sampleNow(): void {
    this.expireReservations();
    const browser = this.monitor.sample();
    const players = [...this.registrations.values()].map((registration) => this.samplePlayer(registration));
    // 此状态快照同时供 UI 订阅和 reserve() 准入判断使用，播放器档位按已登记的实际值统计。
    const next: ResourceStateSnapshot = {
      level: this.classify(browser, players),
      canStart: this.canStartLevel(this.classify(browser, players), players),
      recommendedVariant: this.recommendedVariant(this.classify(browser, players), players),
      sampledAt: browser.sampledAt,
      browser,
      players,
      activePlayers: players.length,
      mainPlayers: players.filter((player) => player.variant === 'main').length,
      subPlayers: players.filter((player) => player.variant === 'sub').length,
      reason: this.getReason(browser, players),
    };
    const previousLevel = this.latest?.level;
    this.latest = next;
    this.emit('snapshot', cloneState(next));
    if (previousLevel !== next.level) this.emit('stateChanged', cloneState(next));
    this.emitDowngradeRecommendations(next);
    if (next.level === 'critical') this.emitEmergencyRecommendation(next);
  }

  private samplePlayer(registration: Registration): PlayerResourceSnapshot {
    const stats = registration.player.getStats();
    const video = registration.player.container.getVideoElement();
    const quality = video?.getVideoPlaybackQuality?.();
    const bufferedAheadSeconds = video && video.buffered.length > 0
      ? Math.max(0, video.buffered.end(video.buffered.length - 1) - video.currentTime)
      : 0;
    const totalFrames = quality?.totalVideoFrames;
    const droppedFrames = quality?.droppedVideoFrames;
    const now = Date.now();
    if (registration.lastQualitySampleAt === undefined) {
      // 首次只建立基线；累计计数无法直接反映最近一个窗口的掉帧率。
      registration.lastQualitySampleAt = now;
      registration.lastTotalFrames = totalFrames;
      registration.lastDroppedFrames = droppedFrames;
    } else if (now - registration.lastQualitySampleAt >= this.options.sampleIntervalMs) {
      const deltaPresented = totalFrames !== undefined && registration.lastTotalFrames !== undefined
        ? Math.max(0, totalFrames - registration.lastTotalFrames)
        : 0;
      const deltaDropped = droppedFrames !== undefined && registration.lastDroppedFrames !== undefined
        ? Math.max(0, droppedFrames - registration.lastDroppedFrames)
        : 0;
      const measuredDropRatio = deltaPresented + deltaDropped > 0
        ? deltaDropped / (deltaPresented + deltaDropped)
        : 0;
      // 比例以本窗口呈现帧与丢弃帧总数为分母；没有新帧时按 0 处理，不用旧值抬高等级。
      // 分批启动期间 reserve() 可能被频繁调用；只有间隔达到配置值才计算新窗口，
      // 避免这些即时采样被误认为持续掉帧。
      registration.lastQualitySampleAt = now;
      registration.lastTotalFrames = totalFrames;
      registration.lastDroppedFrames = droppedFrames;
      registration.lastDropRatio = measuredDropRatio;
      registration.warningDropStreak = measuredDropRatio >= this.options.warningDroppedRatio
        ? registration.warningDropStreak + 1 : 0;
      registration.constrainedDropStreak = measuredDropRatio >= this.options.constrainedDroppedRatio
        ? registration.constrainedDropStreak + 1 : 0;
      registration.criticalDropStreak = measuredDropRatio >= this.options.criticalDroppedRatio
        ? registration.criticalDropStreak + 1 : 0;
      // 各等级分别累计；短暂的严重掉帧不能沿用较低等级的连续计数。
      registration.sustainedDropLevel = registration.criticalDropStreak >= this.options.droppedSustainedSamples
        ? 'critical'
        : registration.constrainedDropStreak >= this.options.droppedSustainedSamples
          ? 'constrained'
          : registration.warningDropStreak >= this.options.droppedSustainedSamples
            ? 'warning'
            : 'normal';
    }
    return {
      playerId: registration.playerId,
      priority: registration.priority ?? 50,
      variant: registration.variant ?? 'main',
      visible: registration.visible ?? true,
      sampledAt: Date.now(),
      backend: stats.decoder?.backend,
      bufferedAheadSeconds,
      readyState: video?.readyState ?? 0,
      paused: video?.paused ?? stats.status === 'paused',
      totalFrames,
      droppedFrames,
      droppedRatio: registration.lastDropRatio,
      sustainedDropLevel: registration.sustainedDropLevel,
      fps: stats.decoder?.fps ?? 0,
      lastFrameAgeMs: stats.lastFrameAt > 0 ? Math.max(0, performance.now() - stats.lastFrameAt) : Infinity,
      playbackStalled: stats.status === 'frozen' || stats.status === 'no-signal'
        || (stats.status === 'playing' && stats.lastFrameAt > 0 && performance.now() - stats.lastFrameAt > 3_000),
    };
  }

  private classify(browser: ResourceStateSnapshot['browser'], players: PlayerResourceSnapshot[]): ResourceLevel {
    const heapRatio = browser.jsHeap?.usedRatio ?? 0;
    // 单路持续异常即可提升整墙资源等级；瞬时掉帧只用于诊断，不参与准入或降级判断。
    const worstDrop = players.reduce<ResourceLevel>((worst, player) =>
      resourceLevelRank(player.sustainedDropLevel) > resourceLevelRank(worst) ? player.sustainedDropLevel : worst, 'normal');
    const stalled = players.filter((player) => player.playbackStalled).length;
    // 取最严重的全局信号作为当前等级；critical 优先于 constrained，再优先于 warning。
    if (heapRatio >= this.options.criticalHeapRatio
      || browser.eventLoop.worstLongTaskMs >= this.options.criticalLongTaskMs
      || browser.eventLoop.lagMs >= this.options.criticalLongTaskMs
      || worstDrop === 'critical'
      || stalled >= this.options.criticalStallCount) return 'critical';
    if (heapRatio >= this.options.constrainedHeapRatio
      || browser.eventLoop.worstLongTaskMs >= this.options.constrainedLongTaskMs
      || browser.eventLoop.lagMs >= this.options.constrainedLongTaskMs
      || worstDrop === 'constrained') return 'constrained';
    if (heapRatio >= this.options.warningHeapRatio
      || browser.eventLoop.worstLongTaskMs >= this.options.warningLongTaskMs
      || browser.eventLoop.lagMs >= this.options.warningLongTaskMs
      || worstDrop === 'warning'
      || stalled > 0) return 'warning';
    return 'normal';
  }

  private canStartLevel(level: ResourceLevel, players: PlayerResourceSnapshot[]): boolean {
    const allExistingChannelsAreSub = players.length > 0 && players.every((player) => player.variant === 'sub');
    // critical 时暂停新增；所有已播通道均为子码流且仍 constrained 时也停止扩容。
    return level !== 'critical' && !(level === 'constrained' && allExistingChannelsAreSub);
  }

  private recommendedVariant(level: ResourceLevel, players: PlayerResourceSnapshot[]): StreamVariant | null {
    if (!this.canStartLevel(level, players)) return null;
    return level === 'normal' ? 'main' : 'sub';
  }

  private getReason(browser: ResourceStateSnapshot['browser'], players: PlayerResourceSnapshot[]): string | undefined {
    // 按固定顺序选择首个命中项，便于 UI 给出简洁原因；多个信号同时触发时其余原因不展示。
    if (browser.jsHeap && browser.jsHeap.usedRatio >= this.options.criticalHeapRatio) return 'JavaScript heap is near its limit';
    if (browser.eventLoop.worstLongTaskMs >= this.options.criticalLongTaskMs) return 'main thread long tasks are blocking playback';
    if (browser.eventLoop.lagMs >= this.options.criticalLongTaskMs) return 'main thread event loop is delayed';
    if (players.some((player) => player.sustainedDropLevel === 'critical')) return 'video drop rate is persistently critical';
    if (players.some((player) => player.lastFrameAgeMs > 3_000)) return 'one or more channels are stalled';
    if (browser.jsHeap && browser.jsHeap.usedRatio >= this.options.warningHeapRatio) return 'JavaScript heap usage is elevated';
    if (browser.eventLoop.worstLongTaskMs >= this.options.warningLongTaskMs) return 'main thread long tasks are increasing';
    if (browser.eventLoop.lagMs >= this.options.warningLongTaskMs) return 'main thread event loop is delayed';
    if (players.some((player) => player.sustainedDropLevel === 'constrained')) return 'video drop rate is persistently high';
    if (players.some((player) => player.sustainedDropLevel === 'warning')) return 'video drop rate is persistently elevated';
    return undefined;
  }

  private emitDowngradeRecommendations(state: ResourceStateSnapshot): void {
    if (state.level === 'normal') {
      // 状态恢复后允许后续新一轮压力再次推荐之前尚未切换的主码流。
      for (const registration of this.registrations.values()) registration.downgradeNotified = false;
      this.nextDowngradeAt = 0;
      return;
    }
    if (Date.now() < this.nextDowngradeAt) return;
    // 每次只建议切换一路优先级较低的通道，等待换流和资源状态稳定后再评估下一路。
    const candidates = [...this.registrations.values()]
      .filter((registration) => registration.variant === 'main' && !registration.downgradeNotified)
      .sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50));
    const registration = candidates[0];
    if (!registration) return;
    registration.downgradeNotified = true;
    this.nextDowngradeAt = Date.now() + this.options.downgradeCooldownMs;
    this.emit('qualityRecommended', {
      playerId: registration.playerId,
      from: 'main',
      to: 'sub',
      reason: state.reason ?? 'browser resources are constrained',
    });
  }

  private emitEmergencyRecommendation(state: ResourceStateSnapshot): void {
    // 已无主码流可降时，向业务指出一条子码流通道作为紧急暂停候选；调度器不会擅自暂停。
    const candidate = state.players
      .filter((player) => player.variant === 'sub')
      .sort((a, b) => a.priority - b.priority)[0];
    if (candidate) this.emit('emergencyPauseRecommended', {
      playerId: candidate.playerId,
      reason: state.reason ?? 'all channels are degraded and resources remain constrained',
    });
  }

  private expireReservations(): void {
    const now = Date.now();
    for (const [token, reservation] of this.reservations) {
      if (reservation.expiresAt <= now) this.reservations.delete(token);
    }
  }

  private emit<E extends keyof ResourceGovernorEvents>(event: E, payload: ResourceGovernorEvents[E]): void {
    for (const listener of this.listeners.get(event) ?? []) (listener as (value: ResourceGovernorEvents[E]) => void)(payload);
  }
}

let defaultGovernor: ResourceGovernor | null = null;

export function getResourceGovernor(options?: ResourceGovernorOptions): ResourceGovernor {
  // 单页应用共享同一个实例，避免每个播放器都重复启动浏览器级监控。
  if (!defaultGovernor) defaultGovernor = new ResourceGovernor(options);
  return defaultGovernor;
}

function resourceLevelRank(level: ResourceLevel): number {
  switch (level) {
    case 'normal': return 0;
    case 'warning': return 1;
    case 'constrained': return 2;
    case 'critical': return 3;
  }
}

function cloneState(state: ResourceStateSnapshot): ResourceStateSnapshot {
  return {
    ...state,
    browser: {
      ...state.browser,
      jsHeap: state.browser.jsHeap ? { ...state.browser.jsHeap } : undefined,
      eventLoop: { ...state.browser.eventLoop },
    },
    players: state.players.map((player) => ({ ...player })),
  };
}
