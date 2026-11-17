import assert from 'node:assert/strict';
import test from 'node:test';
import { negotiateWebRtc } from '../src/renderer/WebRtcSignalingAdapter.ts';

test('取消后迟到的设备应答会释放已创建的会话', async () => {
  const controller = new AbortController();
  let resolveNegotiation;
  const released = [];
  const adapter = {
    negotiate: () => new Promise((resolve) => { resolveNegotiation = resolve; }),
    release: (sessionId, reason) => released.push([sessionId, reason]),
  };

  const result = negotiateWebRtc(adapter, 'offer-sdp', controller.signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(result, /cancelled or timed out/);
  resolveNegotiation({ answerSdp: 'answer-sdp', sessionId: 'device-session' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(released, [['device-session', 'cancelled']]);
});

test('空设备应答会被拒绝并释放对应会话', async () => {
  const released = [];
  const adapter = {
    negotiate: async () => ({ answerSdp: '  ', sessionId: 'device-session' }),
    release: (sessionId, reason) => released.push([sessionId, reason]),
  };

  await assert.rejects(negotiateWebRtc(adapter, 'offer-sdp', new AbortController().signal), /answer SDP is empty/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(released, [['device-session', 'failed']]);
});
