/**
 * 心跳定时器的纯状态操作。
 *
 * 单独拆出是为了让“暂停媒体时停止心跳”这一浏览器无关逻辑
 * 可以在 Node 测试中直接验证，不依赖 PlayerInternals 的 ErrorCode 运行时导入。
 */
export interface HeartbeatTimerState {
  timer: number | null;
  inTimeout: boolean;
}

/** 清除心跳定时器并复位超时标记；重复调用安全。 */
export function suspendHeartbeatTimer(heartbeat: HeartbeatTimerState): void {
  if (heartbeat.timer !== null) {
    window.clearInterval(heartbeat.timer);
    heartbeat.timer = null;
  }
  heartbeat.inTimeout = false;
}
