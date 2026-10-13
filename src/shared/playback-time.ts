import type { PlayerStatus } from './stats';

export type PlaybackTimeInput = number | string;

export interface PlaybackTimeSnapshot {
  /** Latest rendered video PTS in milliseconds. */
  pts: number | null;
  /** Latest FLV video packet PTS received from the stream, in milliseconds; may lead the displayed frame. */
  rawFlvPtsMs: number | null;
  /** Media timeline time of the currently displayed frame, in milliseconds. */
  displayTimeMs: number | null;
  /** Position relative to the first rendered video frame, in seconds. */
  currentTime: number | null;
  /** Position relative to the first rendered video frame, in milliseconds. */
  currentTimeMs: number | null;
  /** Absolute recording time in Unix milliseconds when a playback anchor exists. */
  recordingTimeMs: number | null;
  /** Absolute recording time as an ISO string when a playback anchor exists. */
  recordingTime: string | null;
  /** Expected playback duration in seconds, when both range endpoints are known. */
  duration: number | null;
  /** Expected playback duration in milliseconds, when both range endpoints are known. */
  durationMs: number | null;
  state: PlayerStatus;
}

export interface PlaybackClockOptions {
  /** Unix milliseconds, or an ISO date string, for the recording range start. */
  startTime?: PlaybackTimeInput;
  /** Unix milliseconds, or an ISO date string, for the recording range end. */
  endTime?: PlaybackTimeInput;
}

/**
 * Converts a playback range value to Unix milliseconds.
 * Numeric values below 1e11 are treated as Unix seconds for convenience.
 */
export function normalizePlaybackTime(value: PlaybackTimeInput | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.abs(value) < 1e11 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Converts rendered video PTS values into a stable player timeline.
 * The first rendered PTS is the zero point, so arbitrary FLV/RTP timestamp
 * origins do not leak into the public currentTime value.
 */
export class PlaybackClock {
  private firstPtsMs: number | null = null;
  private lastPtsMs: number | null = null;
  private readonly startTimeMs: number | null;
  private readonly endTimeMs: number | null;

  constructor(options: PlaybackClockOptions = {}) {
    this.startTimeMs = normalizePlaybackTime(options.startTime);
    this.endTimeMs = normalizePlaybackTime(options.endTime);
  }

  reset(): void {
    this.firstPtsMs = null;
    this.lastPtsMs = null;
  }

  update(ptsMs: number): void {
    if (!Number.isFinite(ptsMs)) return;
    // A timestamp reset normally means a new stream segment or reconnect.
    // Re-anchor the relative clock instead of exposing a negative position.
    if (this.lastPtsMs !== null && ptsMs + 1000 < this.lastPtsMs) {
      this.firstPtsMs = ptsMs;
    } else if (this.firstPtsMs === null) {
      this.firstPtsMs = ptsMs;
    }
    this.lastPtsMs = ptsMs;
  }

  snapshot(state: PlayerStatus, rawFlvPtsMs: number | null = null): PlaybackTimeSnapshot {
    const currentTimeMs = this.firstPtsMs === null || this.lastPtsMs === null
      ? null
      : Math.max(0, this.lastPtsMs - this.firstPtsMs);
    const recordingTimeMs = currentTimeMs === null || this.startTimeMs === null
      ? null
      : this.startTimeMs + currentTimeMs;
    const durationMs = this.startTimeMs !== null && this.endTimeMs !== null
      ? Math.max(0, this.endTimeMs - this.startTimeMs)
      : null;
    return {
      pts: this.lastPtsMs,
      rawFlvPtsMs,
      displayTimeMs: this.lastPtsMs,
      currentTime: currentTimeMs === null ? null : currentTimeMs / 1000,
      currentTimeMs,
      recordingTimeMs,
      recordingTime: recordingTimeMs === null ? null : new Date(recordingTimeMs).toISOString(),
      duration: durationMs === null ? null : durationMs / 1000,
      durationMs,
      state,
    };
  }
}
