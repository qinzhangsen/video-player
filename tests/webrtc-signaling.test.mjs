import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isWebRtcSignalingAdapter,
  negotiateWebRtc,
  resolveWebRtcSignalingAdapter,
} from '../src/renderer/WebRtcSignalingAdapter.ts';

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

test('signaling 配置区分内置端点与注入适配器', () => {
  const adapter = { negotiate: async () => ({ answerSdp: 'answer-sdp' }) };

  assert.equal(isWebRtcSignalingAdapter(adapter), true);
  assert.equal(isWebRtcSignalingAdapter({ negotiate: () => undefined }), true);
  assert.equal(isWebRtcSignalingAdapter('whep'), false);
  assert.equal(isWebRtcSignalingAdapter('zlm-sdk'), false);
  assert.equal(isWebRtcSignalingAdapter({}), false);
  assert.equal(isWebRtcSignalingAdapter(null), false);
  assert.equal(isWebRtcSignalingAdapter(undefined), false);
});

test('SourceOptions.signaling 的适配器优先于候选预置适配器', () => {
  const sourceAdapter = { negotiate: async () => ({ answerSdp: 'source' }) };
  const presetAdapter = { negotiate: async () => ({ answerSdp: 'preset' }) };

  assert.equal(resolveWebRtcSignalingAdapter(sourceAdapter, presetAdapter), sourceAdapter);
  // 候选路不设置 source.signaling，回落到 setSignalingAdapter() 注入的适配器。
  assert.equal(resolveWebRtcSignalingAdapter(undefined, presetAdapter), presetAdapter);
  // 显式内置端点不使用适配器，未指定时也没有预置值时返回 null。
  assert.equal(resolveWebRtcSignalingAdapter('whep', presetAdapter), null);
  assert.equal(resolveWebRtcSignalingAdapter('zlm-sdk'), null);
});
