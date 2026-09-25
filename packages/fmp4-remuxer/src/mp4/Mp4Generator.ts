/*
 * Derived from mpegts.js 1.8.2 mp4-generator.js (Apache-2.0).
 * This implementation intentionally emits only AVC, HEVC and AAC tracks.
 */
import type { Mp4Sample, TrackMetadata } from '../core/types.js';
import { box, concat, fourCC, fullBox, i32, u8, u16, u32 } from './BoxWriter.js';

const FTYP = concat(fourCC('isom'), u32(1), fourCC('isom'), fourCC('avc1'));
const UNITY_MATRIX = concat(
  u32(0x00010000), u32(0), u32(0),
  u32(0), u32(0x00010000), u32(0),
  u32(0), u32(0), u32(0x40000000),
);
const VIDEO_HANDLER = concat(
  u32(0), fourCC('vide'), u32(0), u32(0), u32(0),
  new TextEncoder().encode('VideoHandler\0'),
);
const AUDIO_HANDLER = concat(
  u32(0), fourCC('soun'), u32(0), u32(0), u32(0),
  new TextEncoder().encode('SoundHandler\0'),
);

function movieHeader(metadata: TrackMetadata): Uint8Array {
  return fullBox(
    'mvhd', 0, 0,
    u32(0), u32(0), u32(metadata.timescale), u32(metadata.duration),
    u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0),
    UNITY_MATRIX,
    u32(0), u32(0), u32(0), u32(0), u32(0), u32(0),
    u32(0xffffffff),
  );
}

function trackHeader(metadata: TrackMetadata): Uint8Array {
  const width = metadata.type === 'video' ? metadata.presentWidth : 0;
  const height = metadata.type === 'video' ? metadata.presentHeight : 0;
  return fullBox(
    'tkhd', 0, 7,
    u32(0), u32(0), u32(metadata.id), u32(0), u32(metadata.duration),
    u32(0), u32(0), u16(0), u16(0), u16(0), u16(0),
    UNITY_MATRIX,
    u32(width * 65536), u32(height * 65536),
  );
}

function mediaHeader(metadata: TrackMetadata): Uint8Array {
  return fullBox(
    'mdhd', 0, 0,
    u32(0), u32(0), u32(metadata.timescale), u32(metadata.duration),
    u16(0x55c4), u16(0),
  );
}

function dataInformation(): Uint8Array {
  return box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
}

function visualSampleEntry(metadata: TrackMetadata): Uint8Array {
  if (metadata.type !== 'video') {
    throw new TypeError('A visual sample entry requires video metadata');
  }
  const isHevc = metadata.codec.startsWith('hvc1');
  const config = isHevc ? metadata.hvcc : metadata.avcc;
  if (!config) {
    throw new TypeError(`${isHevc ? 'hvcC' : 'avcC'} decoder configuration is missing`);
  }
  const compressorName = new Uint8Array(32);
  const name = new TextEncoder().encode('hq/fmp4');
  compressorName[0] = name.byteLength;
  compressorName.set(name, 1);
  const fields = concat(
    new Uint8Array(6), u16(1), u16(0), u16(0), u32(0), u32(0), u32(0),
    u16(metadata.codecWidth), u16(metadata.codecHeight),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1), compressorName,
    u16(0x0018), u16(0xffff),
  );
  return box(isHevc ? 'hvc1' : 'avc1', fields, box(isHevc ? 'hvcC' : 'avcC', config));
}

function elementaryStreamDescriptor(config: Uint8Array): Uint8Array {
  if (config.byteLength > 104) {
    throw new RangeError('AAC AudioSpecificConfig is too large for the compact ESDS descriptor');
  }
  const descriptor = concat(
    u8(0x03), u8(0x17 + config.byteLength), u16(1), u8(0),
    u8(0x04), u8(0x0f + config.byteLength), u8(0x40), u8(0x15),
    new Uint8Array(3), u32(0), u32(0),
    u8(0x05), u8(config.byteLength), config,
    new Uint8Array([0x06, 0x01, 0x02]),
  );
  return fullBox('esds', 0, 0, descriptor);
}

function audioSampleEntry(metadata: TrackMetadata): Uint8Array {
  if (metadata.type !== 'audio') {
    throw new TypeError('An audio sample entry requires audio metadata');
  }
  if (!metadata.codec.startsWith('mp4a')) {
    throw new TypeError(`Unsupported native audio codec: ${metadata.codec}`);
  }
  const config = metadata.config instanceof Uint8Array
    ? metadata.config
    : new Uint8Array(metadata.config);
  const fields = concat(
    new Uint8Array(6), u16(1), u32(0), u32(0),
    u16(metadata.channelCount), u16(16), u16(0), u16(0),
    u16(metadata.audioSampleRate), u16(0),
  );
  return box('mp4a', fields, elementaryStreamDescriptor(config));
}

function sampleTable(metadata: TrackMetadata): Uint8Array {
  const entry = metadata.type === 'video'
    ? visualSampleEntry(metadata)
    : audioSampleEntry(metadata);
  return box(
    'stbl',
    fullBox('stsd', 0, 0, u32(1), entry),
    fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, u32(0), u32(0)),
    fullBox('stco', 0, 0, u32(0)),
  );
}

function mediaInformation(metadata: TrackMetadata): Uint8Array {
  const header = metadata.type === 'video'
    ? fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0))
    : fullBox('smhd', 0, 0, u16(0), u16(0));
  return box('minf', header, dataInformation(), sampleTable(metadata));
}

function media(metadata: TrackMetadata): Uint8Array {
  return box(
    'mdia',
    mediaHeader(metadata),
    box('hdlr', fullBoxPayload(metadata.type === 'video' ? VIDEO_HANDLER : AUDIO_HANDLER)),
    mediaInformation(metadata),
  );
}

function fullBoxPayload(payload: Uint8Array): Uint8Array {
  return concat(u8(0), new Uint8Array(3), payload);
}

function track(metadata: TrackMetadata): Uint8Array {
  return box('trak', trackHeader(metadata), media(metadata));
}

function movieExtends(metadata: TrackMetadata): Uint8Array {
  return box(
    'mvex',
    fullBox(
      'trex', 0, 0,
      u32(metadata.id), u32(1), u32(0), u32(0), u32(0x00010001),
    ),
  );
}

function sampleFlags(sample: Mp4Sample): number {
  const flags = sample.flags;
  return ((flags.isLeading & 0x03) << 26)
    | ((flags.dependsOn & 0x03) << 24)
    | ((flags.isDependedOn & 0x03) << 22)
    | ((flags.hasRedundancy & 0x03) << 20)
    | ((flags.isNonSync ?? 0) << 16);
}

function trackRun(samples: ReadonlyArray<Mp4Sample>, dataOffset: number): Uint8Array {
  const signedCts = samples.some((sample) => sample.cts < 0);
  const entries: Uint8Array[] = [];
  for (const sample of samples) {
    entries.push(
      u32(sample.duration),
      u32(sample.size),
      u32(sampleFlags(sample)),
      signedCts ? i32(sample.cts) : u32(sample.cts),
    );
  }
  return fullBox(
    'trun', signedCts ? 1 : 0, 0x000f01,
    u32(samples.length), i32(dataOffset), ...entries,
  );
}

function sampleDependencyTable(samples: ReadonlyArray<Mp4Sample>): Uint8Array {
  const dependencies = new Uint8Array(samples.length);
  samples.forEach((sample, index) => {
    dependencies[index] = ((sample.flags.isLeading & 0x03) << 6)
      | ((sample.flags.dependsOn & 0x03) << 4)
      | ((sample.flags.isDependedOn & 0x03) << 2)
      | (sample.flags.hasRedundancy & 0x03);
  });
  return fullBox('sdtp', 0, 0, dependencies);
}

function trackFragment(
  trackId: number,
  baseMediaDecodeTime: number,
  samples: ReadonlyArray<Mp4Sample>,
  dataOffset: number,
): Uint8Array {
  return box(
    'traf',
    fullBox('tfhd', 0, 0, u32(trackId)),
    fullBox('tfdt', 0, 0, u32(baseMediaDecodeTime)),
    trackRun(samples, dataOffset),
    sampleDependencyTable(samples),
  );
}

function movieFragment(
  trackId: number,
  sequenceNumber: number,
  baseMediaDecodeTime: number,
  samples: ReadonlyArray<Mp4Sample>,
  dataOffset: number,
): Uint8Array {
  return box(
    'moof',
    fullBox('mfhd', 0, 0, u32(sequenceNumber)),
    trackFragment(trackId, baseMediaDecodeTime, samples, dataOffset),
  );
}

export class Mp4Generator {
  static initSegment(metadata: TrackMetadata): Uint8Array {
    const moov = box(
      'moov',
      movieHeader(metadata),
      track(metadata),
      movieExtends(metadata),
    );
    return concat(box('ftyp', FTYP), moov);
  }

  static moof(
    trackId: number,
    sequenceNumber: number,
    baseMediaDecodeTime: number,
    samples: ReadonlyArray<Mp4Sample>,
  ): Uint8Array {
    const provisional = movieFragment(trackId, sequenceNumber, baseMediaDecodeTime, samples, 0);
    return movieFragment(
      trackId,
      sequenceNumber,
      baseMediaDecodeTime,
      samples,
      provisional.byteLength + 8,
    );
  }

  static mdat(payload: Uint8Array): Uint8Array {
    return box('mdat', payload);
  }
}
