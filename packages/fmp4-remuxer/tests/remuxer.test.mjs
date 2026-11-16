import assert from 'node:assert/strict';
import test from 'node:test';
import { TextDecoder } from 'node:util';
import { Fmp4Remuxer, Mp4Generator } from '../dist/index.js';

function typeAt(bytes, offset) {
  return String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
}

function boxes(bytes, start = 0, end = bytes.byteLength) {
  const result = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
    assert.ok(size >= 8, `invalid box size ${size} at ${offset}`);
    assert.ok(offset + size <= end, `box at ${offset} exceeds its parent`);
    result.push({ type: typeAt(bytes, offset), offset, size });
    offset += size;
  }
  assert.equal(offset, end, `box list leaves ${end - offset} bytes unparsed`);
  return result;
}

function findBox(bytes, path) {
  let start = 0;
  let end = bytes.byteLength;
  let found;
  for (const type of path) {
    found = boxes(bytes, start, end).find((candidate) => candidate.type === type);
    assert.ok(found, `missing box ${path.join('/')}`);
    start = found.offset + 8;
    end = found.offset + found.size;
  }
  return found;
}

function videoMetadata(codec = 'avc1.64001f') {
  return {
    type: 'video', id: 1, timescale: 1000, duration: 60_000,
    codec, originalCodec: codec, refSampleDuration: 40,
    codecWidth: 640, codecHeight: 360, presentWidth: 640, presentHeight: 360,
    ...(codec.startsWith('hvc1')
      ? { hvcc: new Uint8Array([1, 1, 0, 0]) }
      : { avcc: new Uint8Array([1, 0x64, 0, 0x1f]) }),
  };
}

function audioMetadata() {
  return {
    type: 'audio', id: 2, timescale: 1000, duration: 60_000,
    codec: 'mp4a.40.2', originalCodec: 'mp4a.40.2', refSampleDuration: 1024 / 48,
    channelCount: 2, audioSampleRate: 48_000, config: [0x11, 0x90],
  };
}

function videoSample(dts, cts, isKeyframe, byte) {
  const data = new Uint8Array([0, 0, 0, 1, byte]);
  return {
    dts, pts: dts + cts, cts, isKeyframe, length: data.byteLength,
    units: [{ type: isKeyframe ? 5 : 1, data }],
    ...(isKeyframe ? { fileposition: 1234 } : {}),
  };
}

test('emits AVC, HEVC and AAC initialization segment structures', () => {
  const avc = Mp4Generator.initSegment(videoMetadata());
  assert.deepEqual(boxes(avc).map((item) => item.type), ['ftyp', 'moov']);
  findBox(avc, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']);
  assert.ok(new TextDecoder().decode(avc).includes('avcC'));

  const hevc = Mp4Generator.initSegment(videoMetadata('hvc1.1.6.L93.B0'));
  assert.ok(new TextDecoder().decode(hevc).includes('hvcC'));

  const aac = Mp4Generator.initSegment(audioMetadata());
  assert.ok(new TextDecoder().decode(aac).includes('mp4a'));
  assert.ok(new TextDecoder().decode(aac).includes('esds'));
});

test('normalizes DTS, stashes the final video sample and emits compatible info', () => {
  const remuxer = new Fmp4Remuxer({ isLive: false });
  const initSegments = [];
  const mediaSegments = [];
  remuxer.onInitSegment = (_type, segment) => initSegments.push(segment);
  remuxer.onMediaSegment = (_type, segment) => mediaSegments.push(segment);
  remuxer.setMetadata('video', videoMetadata());

  const track = {
    type: 'video', id: 1, sequenceNumber: 0, length: 15,
    samples: [
      videoSample(1000, 0, true, 0x65),
      videoSample(1040, -10, false, 0x41),
      videoSample(1080, 0, false, 0x41),
    ],
  };
  remuxer.remux(undefined, track);

  assert.equal(initSegments.length, 1);
  assert.equal(mediaSegments.length, 1);
  assert.equal(remuxer.getTimestampBase(), 1000);
  assert.equal(mediaSegments[0].sampleCount, 2);
  assert.equal(mediaSegments[0].info.beginDts, 0);
  assert.equal(mediaSegments[0].info.endDts, 80);
  assert.equal(mediaSegments[0].info.syncPoints.length, 1);
  assert.equal(mediaSegments[0].info.syncPoints[0].originalDts, 1000);
  assert.equal(mediaSegments[0].info.syncPoints[0].fileposition, 1234);

  const bytes = new Uint8Array(mediaSegments[0].data);
  assert.deepEqual(boxes(bytes).map((item) => item.type), ['moof', 'mdat']);
  const trun = findBox(bytes, ['moof', 'traf', 'trun']);
  assert.equal(bytes[trun.offset + 8], 1, 'negative CTS requires trun version 1');

  remuxer.flushStashedSamples();
  assert.equal(mediaSegments.length, 2);
  assert.equal(mediaSegments[1].sampleCount, 1);
});

test('live remux waits for an IDR before emitting video media', () => {
  const remuxer = new Fmp4Remuxer({ isLive: true });
  const mediaSegments = [];
  remuxer.onInitSegment = () => {};
  remuxer.onMediaSegment = (_type, segment) => mediaSegments.push(segment);
  remuxer.setMetadata('video', videoMetadata());

  const beforeIdr = {
    type: 'video', id: 1, sequenceNumber: 0, length: 10,
    samples: [
      videoSample(1000, 0, false, 0x41),
      videoSample(1040, 0, false, 0x41),
    ],
  };
  remuxer.remux(undefined, beforeIdr);
  assert.equal(mediaSegments.length, 0);

  const afterIdr = {
    type: 'video', id: 1, sequenceNumber: 0, length: 5,
    samples: [
      videoSample(1080, 0, true, 0x65),
    ],
  };
  remuxer.remux(undefined, afterIdr);
  assert.equal(mediaSegments.length, 0);

  const afterIdrInter = {
    type: 'video', id: 1, sequenceNumber: 0, length: 10,
    samples: [
      videoSample(1120, 0, false, 0x41),
      videoSample(1160, 0, false, 0x41),
    ],
  };
  remuxer.remux(undefined, afterIdrInter);
  assert.equal(mediaSegments.length, 1);
  assert.equal(mediaSegments[0].info.firstSample.isSyncPoint, true);
  assert.equal(mediaSegments[0].info.syncPoints.length, 1);
  assert.equal(mediaSegments[0].info.syncPoints[0].originalDts, 1080);
});

test('fills a large AAC timestamp gap and retains a shared timestamp base', () => {
  const remuxer = new Fmp4Remuxer({ fixAudioTimestampGap: true });
  const mediaSegments = [];
  remuxer.onInitSegment = () => {};
  remuxer.onMediaSegment = (_type, segment) => mediaSegments.push(segment);
  remuxer.setMetadata('audio', audioMetadata());

  const unit = new Uint8Array([0x21, 0x00, 0x49, 0x90]);
  remuxer.remux({
    type: 'audio', id: 2, sequenceNumber: 0, length: unit.byteLength * 3,
    samples: [
      { dts: 500, pts: 500, length: unit.byteLength, unit },
      { dts: 700, pts: 700, length: unit.byteLength, unit },
      { dts: 721, pts: 721, length: unit.byteLength, unit },
    ],
  });

  assert.equal(remuxer.getTimestampBase(), 500);
  assert.equal(mediaSegments.length, 1);
  assert.ok(mediaSegments[0].sampleCount > 2, 'silent AAC frames should fill the gap');
  assert.deepEqual(
    boxes(new Uint8Array(mediaSegments[0].data)).map((item) => item.type),
    ['moof', 'mdat'],
  );
});
