import assert from 'node:assert/strict';
import test from 'node:test';
import { MpegtsTsDemuxerAdapter, TsDemuxer } from '../dist/index.js';

function createProbeBuffer(packetSize, syncOffset = 0) {
  const data = new Uint8Array(packetSize * 4);
  data.fill(0xff);
  for (let packet = 0; packet < 4; packet += 1) {
    data[syncOffset + packet * packetSize] = 0x47;
  }
  return data.buffer;
}

function concat(...parts) {
  const length = parts.reduce((total, part) => total + part.byteLength, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function tsPacket(pid, payloadUnitStart, payload, continuityCounter = 0, randomAccess = false) {
  assert.ok(payload.byteLength <= 184);
  const packet = new Uint8Array(188);
  packet.fill(0xff);
  packet[0] = 0x47;
  packet[1] = (payloadUnitStart ? 0x40 : 0) | ((pid >>> 8) & 0x1f);
  packet[2] = pid & 0xff;

  if (payload.byteLength === 184) {
    packet[3] = 0x10 | (continuityCounter & 0x0f);
    packet.set(payload, 4);
    return packet;
  }

  const adaptationLength = 183 - payload.byteLength;
  packet[3] = 0x30 | (continuityCounter & 0x0f);
  packet[4] = adaptationLength;
  if (adaptationLength > 0) packet[5] = randomAccess ? 0x40 : 0;
  packet.set(payload, 5 + adaptationLength);
  return packet;
}

function createAvcTransportStream() {
  const pat = Uint8Array.of(
    0, // pointer_field
    0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00,
    0x00, 0x00, 0x00, 0x00,
  );
  const pmt = Uint8Array.of(
    0, // pointer_field
    0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x01, 0xf0, 0x00,
    0x1b, 0xe1, 0x01, 0xf0, 0x00,
    0x00, 0x00, 0x00, 0x00,
  );
  const annexB = Uint8Array.of(
    0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xda, 0x02, 0x80, 0xb7, 0xfe, 0x05, 0x05, 0x05, 0x02,
    0, 0, 0, 1, 0x68, 0xce, 0x06, 0xe2,
    0, 0, 0, 1, 0x65, 0x88, 0x84,
  );
  const pesLength = 3 + 5 + annexB.byteLength;
  const pes = concat(
    Uint8Array.of(
      0x00, 0x00, 0x01, 0xe0,
      (pesLength >>> 8) & 0xff, pesLength & 0xff,
      0x80, 0x80, 0x05,
      0x21, 0x00, 0x01, 0x00, 0x01,
    ),
    annexB,
  );
  const nullPacket = tsPacket(0x1fff, false, new Uint8Array(184));
  return concat(
    tsPacket(0x0000, true, pat),
    tsPacket(0x0100, true, pmt),
    tsPacket(0x0101, true, pes, 0, true),
    nullPacket,
  );
}

test('TsDemuxer probes 188-byte transport stream packets', () => {
  assert.deepEqual(TsDemuxer.probe(createProbeBuffer(188)), {
    match: true,
    consumed: 0,
    ts_packet_size: 188,
    sync_offset: 0,
  });
});

test('TsDemuxer probes 192-byte M2TS packets and keeps the packet prefix', () => {
  assert.deepEqual(TsDemuxer.probe(createProbeBuffer(192, 4)), {
    match: true,
    consumed: 0,
    ts_packet_size: 192,
    sync_offset: 0,
  });
});

test('TsDemuxer probes 204-byte Reed-Solomon transport stream packets', () => {
  assert.deepEqual(TsDemuxer.probe(createProbeBuffer(204)), {
    match: true,
    consumed: 0,
    ts_packet_size: 204,
    sync_offset: 0,
  });
});

test('MpegtsTsDemuxerAdapter preserves the legacy TS demuxer contract', () => {
  const probe = MpegtsTsDemuxerAdapter.probe(createProbeBuffer(188));
  const demuxer = new MpegtsTsDemuxerAdapter(probe, {});
  assert.ok(demuxer instanceof TsDemuxer);
  assert.equal(typeof demuxer.parseChunks, 'function');
  assert.equal(typeof demuxer.bindDataSource, 'function');
  assert.equal(typeof demuxer.resetMediaInfo, 'function');
  demuxer.destroy();
});

test('MpegtsTsDemuxerAdapter parses PAT, PMT, PES and H.264 metadata', () => {
  const stream = createAvcTransportStream();
  const demuxer = new MpegtsTsDemuxerAdapter(MpegtsTsDemuxerAdapter.probe(stream.buffer), {});
  const metadata = [];
  const tracks = [];
  const errors = [];
  demuxer.onError = (type, message) => errors.push({ type, message });
  demuxer.onMediaInfo = () => {};
  demuxer.onTrackMetadata = (type, value) => metadata.push({ type, value });
  demuxer.onDataAvailable = (audio, video) => tracks.push({ audio, video });

  assert.equal(demuxer.parseChunks(stream.buffer, 0), stream.byteLength);
  assert.deepEqual(errors, []);
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].type, 'video');
  assert.match(metadata[0].value.codec, /^avc1\./);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].audio.samples.length, 0);
  assert.equal(tracks[0].video.samples.length, 1);
  assert.equal(tracks[0].video.samples[0].isKeyframe, true);
  demuxer.destroy();
});

test('TsDemuxer requests more bytes before probing a short input', () => {
  assert.deepEqual(TsDemuxer.probe(new ArrayBuffer(188 * 3)), { needMoreData: true });
});
