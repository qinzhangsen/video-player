import assert from 'node:assert/strict';
import test from 'node:test';
import { TextEncoder } from 'node:util';
import { FlvDemuxer, MpegtsFlvDemuxerAdapter } from '../dist/index.js';

const SPS = Uint8Array.from([0x67, 0x42, 0xc0, 0x1f, 0xda, 0x02, 0x80, 0xb7, 0xfe, 0x05, 0x05, 0x05, 0x02]);
const PPS = Uint8Array.from([0x68, 0xce, 0x06, 0xe2]);

function concat(...parts) {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function u24(value) {
  return Uint8Array.from([(value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function u32(value) {
  return Uint8Array.from([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function f64(value) {
  const data = new Uint8Array(8);
  new DataView(data.buffer).setFloat64(0, value, false);
  return data;
}

function utf8(value) {
  return new TextEncoder().encode(value);
}

function amfString(value) {
  const data = utf8(value);
  return concat(Uint8Array.of(2, data.byteLength >>> 8, data.byteLength & 0xff), data);
}

function amfNumber(value) {
  return concat(Uint8Array.of(0), f64(value));
}

function amfBoolean(value) {
  return Uint8Array.of(1, value ? 1 : 0);
}

function amfStrictArray(values) {
  return concat(Uint8Array.of(10), u32(values.length), ...values);
}

function amfObject(entries) {
  const fields = [];
  for (const [name, value] of Object.entries(entries)) {
    const key = utf8(name);
    fields.push(Uint8Array.of(key.byteLength >>> 8, key.byteLength & 0xff), key, value);
  }
  return concat(Uint8Array.of(3), ...fields, Uint8Array.of(0, 0, 9));
}

function amfEcmaArray(entries) {
  const fields = [];
  for (const [name, value] of Object.entries(entries)) {
    const key = utf8(name);
    fields.push(Uint8Array.of(key.byteLength >>> 8, key.byteLength & 0xff), key, value);
  }
  return concat(Uint8Array.of(8), u32(Object.keys(entries).length), ...fields, Uint8Array.of(0, 0, 9));
}

function tag(type, timestamp, body) {
  const header = concat(
    Uint8Array.of(type),
    u24(body.byteLength),
    u24(timestamp & 0xffffff),
    Uint8Array.of((timestamp >>> 24) & 0xff),
    Uint8Array.of(0, 0, 0),
  );
  return concat(header, body, u32(11 + body.byteLength));
}

function avcc() {
  return concat(
    Uint8Array.of(1, SPS[1], SPS[2], SPS[3], 0xff, 0xe1),
    Uint8Array.of(SPS.byteLength >>> 8, SPS.byteLength & 0xff), SPS,
    Uint8Array.of(1, PPS.byteLength >>> 8, PPS.byteLength & 0xff), PPS,
  );
}

function fixture() {
  const header = Uint8Array.of(0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9);
  const videoConfig = tag(9, 0, concat(Uint8Array.of(0x17, 0, 0, 0, 0), avcc()));
  const aacConfig = tag(8, 0, Uint8Array.of(0xaf, 0, 0x11, 0x90));
  const videoSample = tag(9, 40, Uint8Array.of(0x17, 1, 0, 0, 0, 0, 0, 0, 3, 0x65, 0x88, 0x84));
  const aacSample = tag(8, 40, Uint8Array.of(0xaf, 1, 0x21, 0x10, 0x56));
  return concat(header, u32(0), videoConfig, aacConfig, videoSample, aacSample);
}

function collect(chunks) {
  const demuxer = new FlvDemuxer();
  const result = { configs: [], video: [], audio: [], errors: [] };
  demuxer.on('trackConfig', (event) => result.configs.push(event));
  demuxer.on('videoSample', (sample) => result.video.push(sample));
  demuxer.on('audioSample', (sample) => result.audio.push(sample));
  demuxer.on('error', (error) => result.errors.push(error));
  for (const chunk of chunks) demuxer.feed(chunk);
  return result;
}

test('FLV demux output is independent of network chunk boundaries', () => {
  const data = fixture();
  const whole = collect([data]);
  const bytes = collect(Array.from(data, (value) => Uint8Array.of(value)));
  const chunks = [];
  for (let offset = 0, size = 1; offset < data.byteLength; size = size % 7 + 1) {
    chunks.push(data.subarray(offset, Math.min(offset + size, data.byteLength)));
    offset += size;
  }
  const fragmented = collect(chunks);

  for (const result of [whole, bytes, fragmented]) {
    assert.equal(result.errors.length, 0);
    assert.equal(result.configs.length, 2);
    assert.equal(result.video.length, 1);
    assert.equal(result.audio.length, 1);
    assert.equal(result.video[0].codec, 'avc');
    assert.equal(result.video[0].isKeyframe, true);
    assert.equal(result.video[0].dts, 40);
    assert.equal(result.audio[0].dts, 40);
    assert.equal(result.audio[0].duration, 1024 * 1000 / 48000);
  }
  assert.equal(bytes.configs[0].config.codecString, whole.configs[0].config.codecString);
  assert.deepEqual([...fragmented.video[0].data], [...whole.video[0].data]);
});

test('FLV probe does not accept MPEG-TS input', () => {
  const packets = new Uint8Array(188 * 3);
  packets[0] = packets[188] = packets[376] = 0x47;
  assert.deepEqual(FlvDemuxer.probe(packets), { match: false });
  assert.deepEqual(MpegtsFlvDemuxerAdapter.probe(packets), { match: false });
});

test('emits G.711 as external audio instead of an MP4 audio track', () => {
  const header = Uint8Array.of(0x46, 0x4c, 0x56, 1, 4, 0, 0, 0, 9);
  const data = concat(header, u32(0), tag(8, 25, Uint8Array.of(0x70, 1, 2, 3, 4)));
  const demuxer = new FlvDemuxer();
  const configs = [];
  const samples = [];
  demuxer.on('externalAudioConfig', (config) => configs.push(config));
  demuxer.on('externalAudioSample', (sample) => samples.push(sample));
  demuxer.feed(data);

  assert.equal(configs[0].codec, 'pcma');
  assert.equal(samples[0].dts, 25);
  assert.equal(samples[0].duration, 0.5);
});

test('mpegts compatibility adapter emits metadata and sample tracks', () => {
  const data = fixture();
  const adapter = new MpegtsFlvDemuxerAdapter(MpegtsFlvDemuxerAdapter.probe(data.buffer), {});
  const metadata = [];
  const batches = [];
  adapter.onTrackMetadata = (type, value) => metadata.push([type, value]);
  adapter.onDataAvailable = (audio, video) => batches.push([audio, video]);
  adapter.onMediaInfo = () => {};
  adapter.onError = (type, message) => assert.fail(`${type}: ${message}`);
  adapter.parseChunks(data.buffer, 0);

  assert.equal(metadata.length, 2);
  assert.equal(batches.length, 1);
  assert.equal(batches[0][0].samples.length, 1);
  assert.equal(batches[0][1].samples.length, 1);
  assert.equal(batches[0][1].samples[0].units[0].type, 5);
});

test('mpegts adapter does not block video when FLV declares disabled G.711 audio', () => {
  const header = Uint8Array.of(0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9);
  const data = concat(
    header,
    u32(0),
    tag(9, 0, concat(Uint8Array.of(0x17, 0, 0, 0, 0), avcc())),
    tag(8, 0, Uint8Array.of(0x70, 1, 2)),
    tag(9, 40, Uint8Array.of(0x17, 1, 0, 0, 0, 0, 0, 0, 3, 0x65, 0x88, 0x84)),
  );
  const adapter = new MpegtsFlvDemuxerAdapter(MpegtsFlvDemuxerAdapter.probe(data.buffer), {
    enableExternalAudio: false,
  });
  const batches = [];
  adapter.onTrackMetadata = () => {};
  adapter.onDataAvailable = (audio, video) => batches.push([audio, video]);
  adapter.onMediaInfo = () => {};
  adapter.onError = (type, message) => assert.fail(`${type}: ${message}`);
  adapter.parseChunks(data.buffer, 0);

  assert.equal(batches.length, 1);
  assert.equal(batches[0][0], undefined);
  assert.equal(batches[0][1].samples.length, 1);
});

test('mpegts adapter emits transferable G.711 buffers without detaching the FLV input', () => {
  const header = Uint8Array.of(0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9);
  const data = concat(
    header,
    u32(0),
    tag(9, 0, concat(Uint8Array.of(0x17, 0, 0, 0, 0), avcc())),
    tag(8, 20, Uint8Array.of(0x70, 1, 2, 3, 4)),
    tag(9, 40, Uint8Array.of(0x17, 1, 0, 0, 0, 0, 0, 0, 3, 0x65, 0x88, 0x84)),
  );
  const adapter = new MpegtsFlvDemuxerAdapter(MpegtsFlvDemuxerAdapter.probe(data), {
    enableExternalAudio: true,
  });
  const externalAudio = [];
  const batches = [];
  adapter.onTrackMetadata = () => {};
  adapter.onDataAvailable = (audio, video) => batches.push([audio, video]);
  adapter.onMediaInfo = () => {};
  adapter.onExternalAudioData = (packet) => {
    assert.equal(packet.data instanceof ArrayBuffer, true);
    assert.deepEqual([...new Uint8Array(packet.data)], [1, 2, 3, 4]);
    externalAudio.push(globalThis.structuredClone(packet, { transfer: [packet.data] }));
  };
  adapter.onError = (type, message) => assert.fail(`${type}: ${message}`);
  adapter.parseChunks(data.buffer, 0);

  assert.equal(externalAudio.length, 1);
  assert.equal(data.byteLength > 0, true, 'the FLV input buffer must remain attached');
  assert.equal(batches.length, 1);
  assert.equal(batches[0][1].samples.length, 1);
});

test('mpegts adapter does not promote PreviousTagSize warnings to DEMUX_ERROR', () => {
  const data = fixture().slice();
  const firstPreviousTagSizeOffset = 9;
  data[firstPreviousTagSizeOffset + 3] = 1;
  const adapter = new MpegtsFlvDemuxerAdapter(MpegtsFlvDemuxerAdapter.probe(data), {});
  const errors = [];
  adapter.onTrackMetadata = () => {};
  adapter.onDataAvailable = () => {};
  adapter.onMediaInfo = () => {};
  adapter.onError = (type, message) => errors.push([type, message]);
  adapter.parseChunks(data.buffer, 0);

  assert.equal(errors.length, 0);
});

test('parses AMF metadata and publishes a mpegts-compatible keyframe index', () => {
  const metadata = amfEcmaArray({
    hasAudio: amfBoolean(false),
    hasVideo: amfBoolean(true),
    duration: amfNumber(12.345),
    framerate: amfNumber(25),
    videodatarate: amfNumber(2048),
    keyframes: amfObject({
      times: amfStrictArray([amfNumber(0), amfNumber(1.5), amfNumber(3)]),
      filepositions: amfStrictArray([amfNumber(13), amfNumber(1000), amfNumber(2000)]),
    }),
  });
  const data = concat(
    Uint8Array.of(0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9),
    u32(0),
    tag(18, 0, concat(amfString('onMetaData'), metadata)),
    tag(9, 0, concat(Uint8Array.of(0x17, 0, 0, 0, 0), avcc())),
  );
  const adapter = new MpegtsFlvDemuxerAdapter(MpegtsFlvDemuxerAdapter.probe(data), {});
  const metadataEvents = [];
  const scriptEvents = [];
  const mediaInfoEvents = [];
  adapter.onMetaDataArrived = (value) => metadataEvents.push(value);
  adapter.onScriptDataArrived = (value) => scriptEvents.push(value);
  adapter.onTrackMetadata = () => {};
  adapter.onDataAvailable = () => {};
  adapter.onMediaInfo = (value) => mediaInfoEvents.push(value);
  adapter.onError = (type, message) => assert.fail(`${type}: ${message}`);
  adapter.parseChunks(data.buffer, 0);

  assert.equal(metadataEvents.length, 1);
  assert.equal(metadataEvents[0].framerate, 25);
  assert.equal(scriptEvents.length, 1);
  assert.equal(scriptEvents[0].onMetaData.duration, 12.345);
  const mediaInfo = mediaInfoEvents.at(-1);
  assert.equal(mediaInfo.duration, 12345);
  assert.equal(mediaInfo.videoDataRate, 2048);
  assert.equal(mediaInfo.hasKeyframesIndex, true);
  assert.deepEqual(mediaInfo.keyframesIndex, {
    times: [1500, 3000],
    filepositions: [1000, 2000],
  });
  assert.equal(mediaInfo.profile, 'Baseline');
  assert.equal(mediaInfo.level, '3.1');
  assert.equal(mediaInfo.chromaFormat, '4:2:0');
  assert.equal(mediaInfo.sarNum, 1);
  assert.equal(mediaInfo.sarDen, 1);
});

test('emits every H.264 SEI payload with PTS and mpegts callback fields', () => {
  const uuid = Uint8Array.from({ length: 16 }, (_, index) => index);
  const sei = concat(
    Uint8Array.of(0x06, 5, 19), uuid, Uint8Array.of(0x61, 0x62, 0x63),
    Uint8Array.of(1, 2, 0x12, 0x34, 0x80),
  );
  const data = concat(
    Uint8Array.of(0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9),
    u32(0),
    tag(9, 0, concat(Uint8Array.of(0x17, 0, 0, 0, 0), avcc())),
    tag(9, 40, concat(Uint8Array.of(0x27, 1, 0, 0, 5), u32(sei.byteLength), sei)),
  );
  const adapter = new MpegtsFlvDemuxerAdapter(MpegtsFlvDemuxerAdapter.probe(data), {});
  const seiEvents = [];
  adapter.onTrackMetadata = () => {};
  adapter.onDataAvailable = () => {};
  adapter.onMediaInfo = () => {};
  adapter.onSeiArrived = (value) => seiEvents.push(value);
  adapter.onError = (type, message) => assert.fail(`${type}: ${message}`);
  adapter.parseChunks(data.buffer, 0);

  assert.equal(seiEvents.length, 2);
  assert.equal(seiEvents[0].type, 5);
  assert.equal(seiEvents[0].size, 19);
  assert.equal(seiEvents[0].pts, 45);
  assert.deepEqual([...seiEvents[0].uuid], [...uuid]);
  assert.deepEqual([...seiEvents[0].user_data], [0x61, 0x62, 0x63]);
  assert.equal(seiEvents[1].type, 1);
  assert.equal(seiEvents[1].size, 2);
});

test('enriches video TrackMetadata from SPS instead of placeholder values', () => {
  const data = fixture();
  const adapter = new MpegtsFlvDemuxerAdapter(MpegtsFlvDemuxerAdapter.probe(data), {});
  const metadata = [];
  adapter.onTrackMetadata = (type, value) => metadata.push([type, value]);
  adapter.onDataAvailable = () => {};
  adapter.onMediaInfo = () => {};
  adapter.onError = (type, message) => assert.fail(`${type}: ${message}`);
  adapter.parseChunks(data.buffer, 0);

  const video = metadata.find(([type]) => type === 'video')[1];
  assert.equal(video.profile, 'Baseline');
  assert.equal(video.level, '3.1');
  assert.equal(video.bitDepth, 8);
  assert.equal(video.chromaFormatString, '4:2:0');
  assert.deepEqual(video.sarRatio, { width: 1, height: 1 });
  assert.equal(video.frameRate.fps > 0, true);
  assert.equal(video.refFrames > 0, true);
});
