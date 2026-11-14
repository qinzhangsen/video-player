import type { Player } from '../core/Player';

export type ResourceLevel = 'normal' | 'warning' | 'constrained' | 'critical';
export type StreamVariant = 'main' | 'sub';

export interface BrowserResourceSnapshot {
  sampledAt: number;
  jsHeap?: {
    usedBytes: number;
    totalBytes: number;
    limitBytes: number;
    usedRatio: number;
  };
  userAgentMemoryBytes?: number;
  eventLoop: {
    lagMs: number;
    longTaskCount: number;
    worstLongTaskMs: number;
  };
}

export interface PlayerResourceSnapshot {
  playerId: string;
  priority: number;
  variant: StreamVariant;
  visible: boolean;
  sampledAt: number;
  backend?: string;
  bufferedAheadSeconds: number;
  readyState: number;
  paused: boolean;
  totalFrames?: number;
  droppedFrames?: number;
  /** Drop-rate tier sustained for the configured number of consecutive samples. */
  sustainedDropLevel: ResourceLevel;
  droppedRatio: number;
  fps: number;
  lastFrameAgeMs: number;
  playbackStalled: boolean;
}

export interface ResourceStateSnapshot {
  level: ResourceLevel;
  canStart: boolean;
  recommendedVariant: StreamVariant | null;
  sampledAt: number;
  browser: BrowserResourceSnapshot;
  players: PlayerResourceSnapshot[];
  activePlayers: number;
  mainPlayers: number;
  subPlayers: number;
  reason?: string;
}

export interface ResourceAdmissionRequest {
  cameraId?: string;
  priority?: number;
  preferredVariant?: StreamVariant;
}

export interface ResourceAdmissionDecision {
  allowed: boolean;
  recommendedVariant: StreamVariant | null;
  token?: string;
  expiresAt?: number;
  reason?: string;
}

export interface ResourceGovernorOptions {
  sampleIntervalMs?: number;
  downgradeCooldownMs?: number;
  droppedSustainedSamples?: number;
  reservationTtlMs?: number;
  warningHeapRatio?: number;
  constrainedHeapRatio?: number;
  criticalHeapRatio?: number;
  warningLongTaskMs?: number;
  constrainedLongTaskMs?: number;
  criticalLongTaskMs?: number;
  warningDroppedRatio?: number;
  constrainedDroppedRatio?: number;
  criticalDroppedRatio?: number;
  criticalStallCount?: number;
}

export interface ResourceGovernorEvents {
  stateChanged: ResourceStateSnapshot;
  snapshot: ResourceStateSnapshot;
  qualityRecommended: {
    playerId: string;
    from: 'main';
    to: 'sub';
    reason: string;
  };
  admissionDenied: {
    request: ResourceAdmissionRequest;
    reason: string;
  };
  emergencyPauseRecommended: {
    playerId: string;
    reason: string;
  };
}

export interface ResourcePlayerRegistration {
  player: Player;
  variant?: StreamVariant;
  priority?: number;
  visible?: boolean;
  cameraId?: string;
}
