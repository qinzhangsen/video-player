import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendTracker } from '../src/core/BackendTracker.ts';

test('后端变化只在真正切换时产生一次事件', () => {
  const tracker = new BackendTracker();
  assert.equal(tracker.backend, null);

  assert.deepEqual(tracker.select('mse', 'initial'), {
    backend: 'mse',
    previous: undefined,
    reason: 'initial',
  });
  assert.equal(tracker.backend, 'mse');

  // 同协议换源重复上报同一个后端时不应重复通知。
  assert.equal(tracker.select('mse', 'source-switch'), null);

  assert.deepEqual(tracker.select('webrtc', 'candidate-commit'), {
    backend: 'webrtc',
    previous: 'mse',
    reason: 'candidate-commit',
  });
  assert.deepEqual(tracker.select('mse', 'candidate-cancel'), {
    backend: 'mse',
    previous: 'webrtc',
    reason: 'candidate-cancel',
  });

  tracker.reset();
  assert.equal(tracker.backend, null);
});
