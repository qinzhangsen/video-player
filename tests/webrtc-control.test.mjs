import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  WebRtcControlChannel,
  resolveWebRtcControlLabel,
  resolveWebRtcControlProtocol,
} from '../src/renderer/WebRtcControlChannel.ts';

/** 只模拟控制通道边界，不替代设备的媒体切源能力。 */
class MockDataChannel {
  label = 'hq-video-control';
  protocol = 'hq-video-control.v1';
  readyState = 'open';
  bufferedAmount = 0;
  sent = [];
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;

  send(payload) { this.sent.push(payload); }
  close() { this.readyState = 'closed'; this.onclose?.(); }
  open() { this.readyState = 'open'; this.onopen?.(); }
  message(value) { this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) }); }
  response(index, code = 0, data = { streamType: 1 }) {
    const request = JSON.parse(this.sent[index]);
    this.message({ type: 'response', requestId: request.requestId, command: request.command, code, msg: 'device-result', data });
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('控制层不发送初始化消息；响应含非零业务码时仍原样返回', async (t) => {
  const channel = new MockDataChannel();
  const control = new WebRtcControlChannel(channel);
  t.after(() => control.dispose());
  assert.equal(channel.sent.length, 0);
  const result = control.request({ command: 'customCommand', params: { value: '中文' } });
  await flush();
  const request = JSON.parse(channel.sent[0]);
  assert.deepEqual(Object.keys(request).sort(), ['command', 'params', 'requestId', 'type']);
  assert.equal(request.type, 'request');
  assert.equal(request.command, 'customCommand');
  channel.response(0, 87001, null);
  assert.deepEqual(await result, { type: 'response', requestId: request.requestId, command: 'customCommand', code: 87001, msg: 'device-result', data: null });
});

test('等待打开期间关闭或销毁能立即结束请求，不遗留轮询定时器', async () => {
  const channel = new MockDataChannel();
  channel.readyState = 'connecting';
  const control = new WebRtcControlChannel(channel);
  const result = control.request({ command: 'switchStream' });
  const rejected = assert.rejects(result, /closed before opening/);
  await flush();
  control.dispose();
  await rejected;
  assert.equal(control.state.status, 'closed');
  assert.equal(channel.sent.length, 0);
});

test('连接打开后再发送；队列保持顺序并冻结调用时的参数', async (t) => {
  const channel = new MockDataChannel();
  channel.readyState = 'connecting';
  const control = new WebRtcControlChannel(channel);
  t.after(() => control.dispose());
  const first = control.request({ command: 'switchStream', params: { streamType: 1 } });
  const params = { streamType: 0 };
  const second = control.request({ command: 'switchStream', params });
  params.streamType = 1;
  await flush();
  assert.equal(channel.sent.length, 0);
  channel.open();
  await flush();
  assert.equal(channel.sent.length, 1);
  channel.response(0);
  assert.equal((await first).code, 0);
  await flush();
  assert.equal(channel.sent.length, 2);
  assert.deepEqual(JSON.parse(channel.sent[1]).params, { streamType: 0 });
  channel.response(1, 0, { streamType: 0 });
  await second;
});

test('超时以相同字符串重发，第二次响应可以正常完成请求', async (t) => {
  const channel = new MockDataChannel();
  const control = new WebRtcControlChannel(channel, { requestTimeoutMs: 20 });
  t.after(() => control.dispose());
  // 模拟设备丢失第一次应答，在相同 requestId 重发后返回结果。
  channel.send = function (payload) {
    this.sent.push(payload);
    if (this.sent.length === 2) queueMicrotask(() => this.response(1));
  };
  const response = await control.request({ command: 'switchStream', params: { streamType: 1 } });
  assert.equal(response.code, 0);
  assert.equal(channel.sent.length, 2);
  assert.equal(channel.sent[0], channel.sent[1]);
});

test('最终超时锁住后续变更，迟到响应可通知平台并解除锁定', async (t) => {
  const channel = new MockDataChannel();
  const control = new WebRtcControlChannel(channel, { requestTimeoutMs: 10, maxRetryCount: 0 });
  t.after(() => control.dispose());
  const results = [];
  control.onResponse((result) => results.push(result));
  const first = control.request({ command: 'switchStream', params: { streamType: 1 } });
  const rejectedFirst = assert.rejects(first, (error) => error.outcomeUnknown === true);
  const second = control.request({ command: 'switchStream', params: { streamType: 0 } });
  const rejectedSecond = assert.rejects(second, /result is unconfirmed/);
  await rejectedFirst;
  await rejectedSecond;
  assert.equal(control.state.outcomeUnknown, true);
  assert.equal(channel.sent.length, 1);
  channel.response(0);
  assert.equal(control.state.outcomeUnknown, undefined);
  assert.equal(results.length, 1);
  assert.equal(results[0].late, true);
  const third = control.request({ command: 'switchStream', params: { streamType: 0 } });
  await flush();
  channel.response(1, 0, { streamType: 0 });
  assert.equal((await third).data.streamType, 0);
});

test('忽略不匹配或非法响应，并透传设备事件', async (t) => {
  const channel = new MockDataChannel();
  const control = new WebRtcControlChannel(channel);
  t.after(() => control.dispose());
  const events = [];
  control.onEvent((event) => events.push(event));
  const result = control.request({ command: 'switchStream' });
  await flush();
  const { requestId } = JSON.parse(channel.sent[0]);
  channel.message('invalid-json');
  channel.message({ type: 'response', requestId, command: 'other', code: 0, data: {} });
  channel.message({ type: 'response', requestId, command: 'switchStream', code: '0', data: {} });
  channel.message({ type: 'response', requestId, command: 'switchStream', code: 0 });
  channel.message({ type: 'event', event: 'state.changed', data: { streamType: 1 } });
  assert.equal(control.state.pendingRequestId, requestId);
  assert.deepEqual(events, [{ type: 'event', event: 'state.changed', data: { streamType: 1 } }]);
  channel.response(0);
  await result;
});

test('销毁使旧句柄失效，旧响应不会完成其他连接的请求', async (t) => {
  const oldChannel = new MockDataChannel();
  const oldControl = new WebRtcControlChannel(oldChannel);
  const currentChannel = new MockDataChannel();
  const currentControl = new WebRtcControlChannel(currentChannel);
  t.after(() => currentControl.dispose());
  const first = oldControl.request({ command: 'switchStream' });
  const rejected = assert.rejects(first, /disposed/);
  const current = currentControl.request({ command: 'switchStream' });
  await flush();
  const oldHandler = oldChannel.onmessage;
  const oldRequest = JSON.parse(oldChannel.sent[0]);
  oldControl.dispose();
  await rejected;
  oldHandler({ data: JSON.stringify({ ...oldRequest, type: 'response', code: 0, data: {} }) });
  assert.notEqual(currentControl.state.pendingRequestId, undefined);
  await assert.rejects(oldControl.request({ command: 'switchStream' }), /disposed/);
  currentChannel.response(0);
  await current;
});

test('发送前校验 UTF-8 字节长度和背压，不把失败请求发给设备', async (t) => {
  const channel = new MockDataChannel();
  const control = new WebRtcControlChannel(channel);
  t.after(() => control.dispose());
  await assert.rejects(control.request({ command: 'custom', params: { value: '中'.repeat(6000) } }), /16 KiB/);
  channel.bufferedAmount = 64 * 1024;
  await assert.rejects(control.request({ command: 'custom' }), /buffer is full/);
  assert.equal(channel.sent.length, 0);
});

test('重发失败仍视为结果未知，不放行新的请求', async (t) => {
  const channel = new MockDataChannel();
  const control = new WebRtcControlChannel(channel, { requestTimeoutMs: 10 });
  t.after(() => control.dispose());
  channel.send = function (payload) {
    if (this.sent.length > 0) throw new Error('send failed');
    this.sent.push(payload);
  };
  await assert.rejects(control.request({ command: 'switchStream' }), (error) => error.outcomeUnknown === true);
  await assert.rejects(control.request({ command: 'switchStream' }), /result is unconfirmed/);
  assert.equal(channel.sent.length, 1);
});

test('通道错误及时拒绝等待中的请求，不等待响应超时', async (t) => {
  const channel = new MockDataChannel();
  const control = new WebRtcControlChannel(channel);
  t.after(() => control.dispose());
  const result = control.request({ command: 'switchStream' });
  const rejected = assert.rejects(result, /DataChannel error/);
  await flush();
  channel.onerror();
  await rejected;
  assert.equal(control.state.status, 'error');
  await assert.rejects(control.request({ command: 'switchStream' }), /not available/);
});

test('关闭和超时期间没有自动业务心跳或停止命令', async () => {
  const channel = new MockDataChannel();
  const control = new WebRtcControlChannel(channel);
  await delay(5);
  control.dispose();
  assert.equal(channel.sent.length, 0);
});

test('控制通道 label/protocol 可按设备固件覆盖并校验非法值', () => {
  assert.equal(resolveWebRtcControlLabel(), 'hq-video-control');
  assert.equal(resolveWebRtcControlProtocol(), 'hq-video-control.v1');
  assert.equal(resolveWebRtcControlLabel('camera-control'), 'camera-control');
  assert.equal(resolveWebRtcControlProtocol('camera-control.v2'), 'camera-control.v2');
  assert.throws(() => resolveWebRtcControlLabel(''), /Invalid WebRTC control channel label/);
  assert.throws(() => resolveWebRtcControlProtocol(''), /Invalid WebRTC control channel protocol/);
  assert.throws(() => resolveWebRtcControlLabel('x'.repeat(65_536)), /exceeds 65535 bytes/);
  assert.throws(() => resolveWebRtcControlProtocol('x'.repeat(65_536)), /exceeds 65535 bytes/);
});

test('控制对象暴露实际 DataChannel 的 label/protocol', () => {
  const channel = new MockDataChannel();
  channel.label = 'camera-control';
  channel.protocol = 'camera-control.v2';
  const control = new WebRtcControlChannel(channel);
  assert.equal(control.label, 'camera-control');
  assert.equal(control.protocol, 'camera-control.v2');
  control.dispose();
});
