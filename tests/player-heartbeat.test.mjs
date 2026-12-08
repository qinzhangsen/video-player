import assert from 'node:assert/strict';
import test from 'node:test';
import { suspendHeartbeatTimer } from '../src/core/heartbeat-state.ts';

// 浏览器里心跳用 window.setInterval；Node 测试用全局定时器替代。
globalThis.window = globalThis;

test('暂停心跳会清除定时器并复位超时标记', () => {
  let ticks = 0;
  const heartbeat = {
    timer: setInterval(() => { ticks += 1; }, 10),
    inTimeout: true,
  };

  suspendHeartbeatTimer(heartbeat);
  assert.equal(heartbeat.timer, null);
  assert.equal(heartbeat.inTimeout, false);
  assert.equal(ticks, 0);
});

test('没有活动定时器时暂停心跳是幂等的', () => {
  const heartbeat = { timer: null, inTimeout: true };
  suspendHeartbeatTimer(heartbeat);
  suspendHeartbeatTimer(heartbeat);
  assert.equal(heartbeat.timer, null);
  assert.equal(heartbeat.inTimeout, false);
});
