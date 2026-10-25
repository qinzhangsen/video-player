/**
 * mse-player 内部跨模块共享类型。
 *
 * 这些类型优先约束公开 API、Worker 消息和可序列化数据边界；旧版解复用、
 * 重封装算法内部仍按渐进迁移策略补齐，避免仅为类型检查改变运行逻辑。
 */

export interface MediaSegmentSource {
    duration: number;
    filesize?: number;
    url: string;
    timestampBase?: number;
    cors?: boolean;
    withCredentials?: boolean;
    referrerPolicy?: ReferrerPolicy;
    redirectedURL?: string;
}

export interface MediaDataSource {
    type: string;
    isLive?: boolean;
    cors?: boolean;
    withCredentials?: boolean;
    hasAudio?: boolean;
    hasVideo?: boolean;
    duration?: number;
    filesize?: number;
    url?: string;
    segments?: MediaSegmentSource[];
}

export interface PlayerConfig {
    enableWorker?: boolean;
    enableWorkerForMSE?: boolean;
    enableStashBuffer?: boolean;
    stashInitialSize?: number;
    isLive?: boolean;
    liveBufferLatencyChasing?: boolean;
    liveBufferLatencyChasingOnPaused?: boolean;
    liveBufferLatencyMaxLatency?: number;
    liveBufferLatencyMinRemain?: number;
    liveSync?: boolean;
    liveSyncMaxLatency?: number;
    liveSyncTargetLatency?: number;
    liveSyncPlaybackRate?: number;
    lazyLoad?: boolean;
    lazyLoadMaxDuration?: number;
    lazyLoadRecoverDuration?: number;
    deferLoadAfterSourceOpen?: boolean;
    autoCleanupSourceBuffer?: boolean;
    autoCleanupMaxBackwardDuration?: number;
    autoCleanupMinBackwardDuration?: number;
    statisticsInfoReportInterval?: number;
    fixAudioTimestampGap?: boolean;
    remuxerImplementation?: 'legacy' | 'native';
    enableExternalAudio?: boolean;
    externalAudioSampleRate?: number;
    accurateSeek?: boolean;
    seekType?: 'range' | 'param' | 'custom';
    seekParamStart?: string;
    seekParamEnd?: string;
    rangeLoadZeroStart?: boolean;
    customSeekHandler?: new () => {
        getConfig(url: string, range: {from: number; to: number}): {url: string; headers: Record<string, string>};
        removeURLParameters(url: string): string;
    };
    reuseRedirectedURL?: boolean;
    referrerPolicy?: ReferrerPolicy;
    headers?: Record<string, string>;
    customLoader?: new (seekHandler: {
        getConfig(url: string, range: {from: number; to: number}): {url: string; headers: Record<string, string>};
        removeURLParameters(url: string): string;
    }, config: PlayerConfig) => {
        destroy(): void;
        isWorking(): boolean;
        readonly type: string;
        readonly needStashBuffer: boolean;
        onContentLengthKnown: ((contentLength: number) => void) | null;
        onURLRedirect: ((url: string) => void) | null;
        onDataArrival: ((chunk: ArrayBuffer, byteStart: number, receivedLength?: number) => void) | null;
        onError: ((errorType: string, errorInfo: {code: number; msg: string}) => void) | null;
        onComplete: ((rangeFrom: number, rangeTo: number) => void) | null;
        open(dataSource: MediaSegmentSource, range: {from: number; to: number}): void;
        abort(): void;
    };
}

export interface StatisticsInfo {
    playerType?: string;
    url?: string;
    currentSegmentIndex?: number;
    totalSegmentCount?: number;
    speed?: number;
    loaderType?: string;
    currentBytes?: number;
    totalBytes?: number;
    decodedFrames?: number;
    droppedFrames?: number;
    [key: string]: unknown;
}

export interface LoggingConfig {
    globalTag: string;
    forceGlobalTag: boolean;
    enableVerbose: boolean;
    enableDebug: boolean;
    enableInfo: boolean;
    enableWarn: boolean;
    enableError: boolean;
    enableCallback: boolean;
}

export interface ExternalAudioConfig {
    codec: 'pcma' | 'pcmu';
    sampleRate: number;
    channelCount: number;
}

export interface ExternalAudioPacket extends ExternalAudioConfig {
    pts: number;
    dts: number;
    duration: number;
    data: ArrayBuffer;
}

export type PlayerEventListener = (...args: unknown[]) => void;

