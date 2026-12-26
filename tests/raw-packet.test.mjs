import assert from 'node:assert/strict';
import test from 'node:test';
import { RawPacketDemuxer } from '../src/demuxer/RawPacketDemuxer.ts';

function message(type, pts, payload, { le = true, id = 42, ext = [], after = false, inclusive = false } = {}) {
  const bytes = new Uint8Array(28 + ext.length + payload.length);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x3456, le);
  view.setUint32(4, payload.length + (inclusive ? ext.length : 0), le);
  view.setUint8(8, type);
  view.setUint8(10, id);
  view.setUint32(16, pts, le);
  view.setUint8(20, 1);
  view.setUint16(22, 8000, le);
  view.setUint16(24, ext.length, le);
  bytes.set(ext, after ? 28 + payload.length : 28);
  bytes.set(payload, after ? 28 : 28 + ext.length);
  return bytes;
}

function setup(parser = { type: 'media-frame', audioCodec: { 42: 'pcma', 43: 'pcmu' } }, audio = true, protocol) {
  const videos = [], configs = [], packets = [], errors = [];
  const demux = new RawPacketDemuxer(parser, audio, {
    onRawVideoData: data => videos.push([...data]),
    onAudioConfig: config => configs.push(config),
    onAudioPacket: packet => packets.push(packet),
  }, error => errors.push(error), protocol);
  return { videos, configs, packets, errors, demux };
}

test('同一连接区分直播、回放、图片、备份和 G.711，编码变更时重新配置', () => {
  const { demux, videos, packets, configs, errors } = setup();
  demux.feed(message(1, 1000, [0, 0, 1, 0x65], { ext: [9, 9] }));
  for (const type of [3, 5, 6, 99]) demux.feed(message(type, 1000, [9]));
  demux.feed(message(2, 1040, [0, 0, 1, 0x26]));
  demux.feed(message(4, 1040, new Uint8Array(160).fill(7), { ext: [9] }));
  demux.feed(message(4, 1060, [8]));
  demux.feed(message(4, 1080, [9], { id: 43 }));
  assert.deepEqual(errors, []);
  assert.deepEqual(videos, [[0, 0, 1, 0x65], [0, 0, 1, 0x26]]);
  assert.deepEqual(configs.map(c => c.codec), ['pcma', 'pcmu']);
  assert.deepEqual(packets.map(p => p.pts), [40, 60, 80]);
  assert.equal(packets[0].duration, 20);
  assert.deepEqual(new Uint8Array(packets[0].data), new Uint8Array(160).fill(7));
});

test('自动识别设备 198 字节大端包，音频和视频沿用同一时钟，重连后重新识别', () => {
  const { demux, videos, packets, configs, errors } = setup({ type: 'media-frame' }, true, 'ws-h264');
  for (const le of [false, true]) {
    demux.reset();
    const video = message(1, 123456, new Uint8Array(170), { le, id: 1 });
    assert.equal(video.length, 198);
    demux.feed(video);
    demux.feed(message(4, 123476, new Uint8Array(160), { le, id: 203, ext: [9, 8] }));
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(videos.map(v => v.length), [170, 170]);
  assert.deepEqual(configs.map(c => c.sampleRate), [8000, 8000]);
  assert.deepEqual(packets.map(p => [p.pts, p.data.byteLength]), [[20, 160], [20, 160]]);
});

test('强制字节序时拒绝反序包，错误包含消息长度及两种读法', () => {
  const { demux, videos, errors } = setup({ type: 'media-frame', littleEndian: true });
  demux.feed(message(1, 0, new Uint8Array(170), { le: false }));
  assert.deepEqual(videos, []);
  assert.match(errors[0], /bytes=198, dwDataLen LE\/BE=2852126720\/170/);
});

test('按帧头区分没有音频、音频未开启、音频解析失败，并在重连后清零', () => {
  for (const enabled of [true, false]) {
    const { demux, errors } = setup({ type: 'media-frame' }, enabled, 'ws-h264');
    demux.feed(message(1, 0, [1], { id: 1, le: false }));
    demux.feed(message(5, 0, [2]));
    assert.equal(demux.getHeaderStats().rawAudioPackets, 0);
    demux.feed(message(4, 20, [3], { id: 201, le: false }));
    assert.deepEqual(demux.getHeaderStats(), { rawVideoPackets: 1, rawAudioPackets: 1, rawAudioEncodeType: 201 });
    assert.equal(errors.length, enabled ? 1 : 0);
    demux.reset();
    assert.deepEqual(demux.getHeaderStats(), { rawVideoPackets: 0, rawAudioPackets: 0, rawAudioEncodeType: undefined });
  }
});

test('大端、后置扩展区、包含扩展的长度、非零偏移及时间回绕', () => {
  const { demux, videos, packets, errors } = setup({
    type: 'media-frame', littleEndian: false, extensionPosition: 'after',
    lengthIncludesExtension: true, magic: 0x3456, audioCodec: 'pcmu',
  });
  const options = { le: false, ext: [1, 2], after: true, inclusive: true };
  demux.feed(Uint8Array.of(0, ...message(1, 0xfffffff0, [5], options)).subarray(1));
  demux.feed(message(4, 4, [6], options));
  assert.deepEqual(errors, []);
  assert.deepEqual(videos, [[5]]);
  assert.equal(packets[0].pts, 20);
  assert.deepEqual([...new Uint8Array(packets[0].data)], [6]);
});

test('关闭音频时不解析音频配置，也不会把音频混入视频', () => {
  const { demux, videos, configs, errors } = setup({ type: 'media-frame' }, false);
  demux.feed(message(1, 0, [3]));
  demux.feed(message(4, 100, [4]));
  assert.deepEqual([videos, configs, errors], [[[3]], [], []]);
});

test('损坏、魔数不符或编码未知时报告错误并继续播放视频', () => {
  const { demux, videos, errors, packets } = setup({ type: 'media-frame', magic: 0x3456 });
  demux.feed(new Uint8Array(3));
  demux.feed(message(1, 0, [1]).fill(0, 0, 2));
  demux.feed(message(1, 0, [1, 2]).subarray(0, 29));
  demux.feed(message(4, 1, [1]));
  demux.feed(message(4, 2, [2]));
  demux.feed(message(1, 3, [4]));
  assert.equal(errors.length, 4);
  assert.match(errors[3], /byEncodeType=42/);
  assert.deepEqual(videos, [[4]]);
  assert.deepEqual(packets, []);
});

test('AAC ADTS 转为 ASC 和纯载荷，重连后重新建立时钟和裸 AAC 配置', () => {
  const { demux, configs, packets, errors } = setup({ type: 'media-frame', audioCodec: 'aac' });
  demux.feed(message(1, 50, [1]));
  demux.feed(message(4, 60, [0xff, 0xf1, 0x50, 0x80, 1, 0x3f, 0xfc, 8, 9]));
  assert.equal(configs[0].sampleRate, 44100);
  assert.equal(configs[0].numberOfChannels, 2);
  assert.deepEqual([...new Uint8Array(configs[0].description)], [0x12, 0x10]);
  assert.deepEqual([...new Uint8Array(packets[0].data)], [8, 9]);
  demux.reset();
  demux.feed(message(4, 100, [9]));
  demux.feed(message(1, 120, [1]));
  demux.feed(message(4, 150, [2]));
  assert.deepEqual(errors, []);
  assert.deepEqual(packets.map(p => p.pts), [10, 30]);
  assert.deepEqual([...new Uint8Array(configs[1].description)], [0x15, 0x88]);
});

test('设备默认枚举分别匹配 H264、H265 和三种音频编码，过滤不兼容的帧', () => {
  for (const [protocol, id] of [['ws-h264', 1], ['ws-h265', 2]]) {
    const { demux, videos, configs, packets, errors } = setup({ type: 'media-frame' }, true, protocol);
    demux.feed(message(1, 0, [1], { id: 3 - id }));
    demux.feed(message(1, 10, [2], { id }));
    for (const code of [201, 203, 207, 208]) demux.feed(message(4, 20, [1, 2], { id: code }));
    assert.deepEqual(videos, [[2]]);
    assert.deepEqual(configs.map(c => c.codec), ['pcma', 'pcmu', 'aac']);
    assert.equal(packets.length, 3);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /incompatible/);
    assert.match(errors[1], /byEncodeType=201/);
  }
});

test('自定义头回调可以过滤消息，解析异常不影响下一帧', () => {
  const { demux, videos, packets, errors } = setup(bytes => {
    if (bytes[0] === 9) throw new Error('bad frame');
    if (!bytes[0]) return null;
    const data = bytes.subarray(2);
    const pts = bytes[1];
    return bytes[0] === 1 ? { type: 'video', data, pts }
      : { type: 'audio', data, pts, codec: 'pcma', sampleRate: 8000, numberOfChannels: 1 };
  });
  for (const values of [[9], [0], [1, 2, 3], [2, 4, 5]]) demux.feed(Uint8Array.from(values));
  assert.deepEqual(errors, ['bad frame']);
  assert.deepEqual(videos, [[3]]);
  assert.equal(packets[0].pts, 2);
  assert.deepEqual([...new Uint8Array(packets[0].data)], [5]);
});
