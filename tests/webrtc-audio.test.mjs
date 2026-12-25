import assert from 'node:assert/strict';
import test from 'node:test';
import { inboundAudioStats, negotiatedAudioCodecs, preferAudioCodec } from '../src/renderer/WebRtcAudio.ts';
import { snapshotPlayerStats } from '../src/shared/stats.ts';

const formats = [
  { mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 111 },
  { mimeType: 'audio/PCMA', clockRate: 8000, channels: 1, payloadType: 8 },
  { mimeType: 'audio/PCMU', clockRate: 8000, channels: 1, payloadType: 0 },
];

test('WebRTC 调整接收偏好并保留其他编码和原始参数', t => {
  const previous = globalThis.RTCRtpReceiver;
  t.after(() => {
    if (previous) globalThis.RTCRtpReceiver = previous;
    else delete globalThis.RTCRtpReceiver;
  });
  globalThis.RTCRtpReceiver = { getCapabilities: () => ({ codecs: formats }) };
  for (const format of formats) {
    let order;
    const transceiver = { setCodecPreferences(codecs) { order = codecs; } };
    preferAudioCodec(transceiver, format.mimeType.slice(6).toLowerCase());
    assert.deepEqual(order, [format, ...formats.filter(c => c !== format)]);
  }
  let calls = 0;
  const rejected = { setCodecPreferences() { calls++; throw new Error('Unsupported'); } };
  preferAudioCodec(rejected);
  preferAudioCodec({}, 'pcmu');
  assert.equal(calls, 0);
  preferAudioCodec(rejected, 'pcma');
  assert.equal(calls, 1);
  globalThis.RTCRtpReceiver = { getCapabilities: () => ({ codecs: [formats[0]] }) };
  preferAudioCodec(rejected, 'pcmu');
  assert.equal(calls, 1);
});

test('协商列表只包含接收方向的音频编码，排除辅助格式和重复项', () => {
  const track = (kind, currentDirection, codecs) => ({
    mid: '1',
    currentDirection,
    receiver: { track: { kind }, getParameters: () => ({ codecs }) },
  });
  const pc = { currentRemoteDescription: { sdp: [
    'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 0 111 13 126', 'a=mid:1',
    'm=audio 9 UDP/TLS/RTP/SAVPF 8', 'a=mid:2',
  ].join('\r\n') }, getTransceivers: () => [
    track('video', 'recvonly', [{ mimeType: 'video/VP8' }]),
    track('audio', 'inactive', [{ mimeType: 'audio/G722' }]),
    track('audio', 'recvonly', [...formats, { mimeType: 'audio/CN', payloadType: 13 }, { mimeType: 'audio/telephone-event', payloadType: 126 }]),
  ] };
  const codecs = negotiatedAudioCodecs(pc);
  assert.deepEqual(codecs, ['pcmu', 'opus']);
  assert.ok(Object.isFrozen(codecs));
  pc.currentRemoteDescription.sdp = 'm=audio 0 UDP/TLS/RTP/SAVPF 8\r\na=mid:1';
  assert.deepEqual(negotiatedAudioCodecs(pc), []);
});

test('WebRTC 使用收到的 RTP 编码而非 SDP 顺序，保留 PCMU 的 PT 0', () => {
  const reports = new Map(formats.map(c => [c.mimeType, { type: 'codec', ...c }]));
  const audio = { type: 'inbound-rtp', kind: 'audio', packetsReceived: 1 };
  reports.set('video', { ...audio, kind: 'video', codecId: 'audio/opus' });
  reports.set('missing', { ...audio, codecId: 'unknown' });
  reports.set('silent', { ...audio, packetsReceived: 0, codecId: 'audio/PCMA' });
  assert.equal(inboundAudioStats(reports), undefined);
  for (const [index, format] of formats.entries()) {
    reports.set(index, { ...audio, codecId: format.mimeType, lastPacketReceivedTimestamp: index });
    const { mimeType, ...detail } = format;
    assert.deepEqual(inboundAudioStats(reports), { codec: mimeType.slice(6).toLowerCase(), ...detail });
  }
  const stats = { webRtcAudio: inboundAudioStats(reports), media: { width: 320, audioCodec: 'pcmu' } };
  const snapshot = snapshotPlayerStats(stats);
  snapshot.webRtcAudio.codec = 'other';
  snapshot.media.width = 640;
  assert.equal(stats.media.width, 320);
  assert.equal(stats.webRtcAudio.codec, 'pcmu');
});
