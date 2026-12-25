import type { WebRtcAudioCodec } from '../shared/protocol';
import type { WebRtcAudioStats } from '../shared/stats';

/** Keep browser-provided codec parameters and fallback formats intact. */
export function preferAudioCodec(transceiver: RTCRtpTransceiver, preferred?: WebRtcAudioCodec): void {
  if (!preferred || !transceiver.setCodecPreferences || typeof RTCRtpReceiver === 'undefined') return;
  try {
    const codecs = RTCRtpReceiver.getCapabilities?.('audio')?.codecs ?? [];
    const matches = (codec: RTCRtpCodec) => codec.mimeType.toLowerCase() === 'audio/' + preferred;
    const first = codecs.filter(matches);
    if (first.length) transceiver.setCodecPreferences([...first, ...codecs.filter(codec => !matches(codec))]);
  } catch {
    // A browser may expose capabilities but reject reordering. Keep native negotiation.
  }
}

/** Read the negotiated receiver, excluding comfort noise and auxiliary RTP formats. */
export function negotiatedAudioCodecs(pc: RTCPeerConnection): readonly string[] {
  const result = new Set<string>();
  // Chromium can retain the entire local offer in receiver.getParameters().
  // Only report payload types accepted in the matching remote audio section.
  const sections = pc.currentRemoteDescription?.sdp.split(/^m=/m)
    .filter(section => section.startsWith('audio ')) ?? [];
  for (const transceiver of pc.getTransceivers()) {
    if (transceiver.receiver.track.kind !== 'audio'
        || !['recvonly', 'sendrecv'].includes(transceiver.currentDirection ?? '')) continue;
    const section = sections.find(value => {
      const mid = /^a=mid:([^\s]+)/m.exec(value)?.[1];
      return mid === undefined ? sections.length === 1 : mid === transceiver.mid;
    });
    if (!section) continue;
    const [, port, , ...payloads] = section.split(/\r?\n/, 1)[0]!.trim().split(/\s+/);
    if (!port || port === '0') continue;
    const codecs = transceiver.receiver.getParameters().codecs ?? [];
    for (const payload of payloads) {
      const mimeType = codecs.find(codec => codec.payloadType === Number(payload))?.mimeType;
      if (!mimeType) continue;
      const name = mimeType.toLowerCase().split('/')[1];
      if (name && !['cn', 'telephone-event', 'red'].includes(name)) result.add(name);
    }
  }
  return Object.freeze([...result]);
}

/** SDP lists possible formats. Only an inbound RTP report identifies the active payload. */
export function inboundAudioStats(reports: RTCStatsReport): WebRtcAudioStats | undefined {
  let result: WebRtcAudioStats | undefined;
  let latest = -1;
  reports.forEach(report => {
    if (report.type !== 'inbound-rtp' || (report.kind ?? report.mediaType) !== 'audio'
        || !report.codecId || !(report.packetsReceived > 0)) return;
    const codec = reports.get(report.codecId);
    if (codec?.type !== 'codec' || !/^audio\//i.test(codec.mimeType)) return;
    if (/^audio\/(cn|telephone-event|red)$/i.test(codec.mimeType)) return;
    const timestamp = report.lastPacketReceivedTimestamp ?? report.timestamp ?? 0;
    if (timestamp < latest) return;
    latest = timestamp;
    result = {
      codec: codec.mimeType.slice(6).toLowerCase(),
      clockRate: codec.clockRate,
      channels: codec.channels,
      payloadType: codec.payloadType,
    };
  });
  return result;
}
