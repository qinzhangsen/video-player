import assert from 'node:assert/strict';
import test from 'node:test';
import { PlayerRecorder } from '../src/ui/PlayerRecorder.ts';
import { BrowserResourceMonitor } from '../src/resource/BrowserResourceMonitor.ts';

test('短录像等待最后一批数据后才完成停止', async () => {
  const recorder = new EventTarget();
  recorder.state = 'recording';
  recorder.stop = () => { recorder.state = 'inactive'; };
  const state = { recorder };
  const order = [];
  recorder.addEventListener('dataavailable', () => order.push('data'));
  const done = PlayerRecorder.stop(state).then(() => order.push('done'));
  await Promise.resolve();
  assert.deepEqual(order, []);
  assert.equal(state.recorder, null);
  recorder.dispatchEvent(new Event('dataavailable'));
  recorder.dispatchEvent(new Event('stop'));
  await done;
  assert.deepEqual(order, ['data', 'done']);
});

test('监控墙只采样本次监控开始后的长任务', t => {
  const previous = globalThis.PerformanceObserver;
  t.after(() => {
    if (previous) globalThis.PerformanceObserver = previous;
    else delete globalThis.PerformanceObserver;
  });
  let notify;
  globalThis.PerformanceObserver = class {
    constructor(callback) { notify = () => callback({ getEntries: () => [{ duration: 550 }] }); }
    observe(options) { if (options.buffered) notify(); }
    disconnect() {}
  };
  const monitor = new BrowserResourceMonitor();
  t.after(() => monitor.stop());
  monitor.start();
  assert.equal(monitor.sample().eventLoop.longTaskCount, 0);
  notify();
  assert.equal(monitor.sample().eventLoop.worstLongTaskMs, 550);
  notify();
  monitor.stop();
  monitor.start();
  assert.equal(monitor.sample().eventLoop.longTaskCount, 0);
});
