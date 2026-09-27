import type { SampleInfo } from '../core/media-segment-info';
import type { PlayerConfig, StatisticsInfo } from '../types';
import { IllegalStateException } from '../utils/exception';
import LiveLatencyChaser from './live-latency-chaser';
import LiveLatencySynchronizer from './live-latency-synchronizer';
import LoadingController from './loading-controller';
import SeekingHandler from './seeking-handler';
import StartupStallJumper from './startup-stall-jumper';

export interface PlaybackCommandPort {
    seekUnbuffered(milliseconds: number): void;
    pauseTransmuxer(): void;
    resumeTransmuxer(): void;
}

type MediaElementListeners = Record<string, EventListener>;

type VideoElementWithWebkitFrames = HTMLVideoElement & {
    webkitDecodedFrameCount?: number;
    webkitDroppedFrameCount?: number;
};

/**
 * 主线程和 Dedicated Worker 播放引擎共享的媒体元素运行时。
 *
 * 该类只管理 DOM 媒体元素、seek/loading/直播延迟控制器及播放质量统计；
 * 实际 transmux/MSE 命令通过 PlaybackCommandPort 交给各引擎实现。
 */
export default class MediaElementRuntime {
    private _media_element: HTMLMediaElement | null = null;
    private _pending_seek_time: number | null = null;
    private _seeking_handler: SeekingHandler | null = null;
    private _loading_controller: LoadingController | null = null;
    private _startup_stall_jumper: StartupStallJumper | null = null;
    private _live_latency_chaser: LiveLatencyChaser | null = null;
    private _live_latency_synchronizer: LiveLatencySynchronizer | null = null;
    private _loaded_metadata_received = false;
    private _listeners: Array<{ type: string; listener: EventListener }> = [];

    private readonly _on_loaded_metadata = (): void => {
        this._loaded_metadata_received = true;
        if (this._pending_seek_time != null && this._seeking_handler) {
            this._seeking_handler.seek(this._pending_seek_time);
            this._pending_seek_time = null;
        }
    };

    public constructor(
        private readonly _config: PlayerConfig,
        private readonly _commands: PlaybackCommandPort,
    ) {}

    public get attached(): boolean {
        return this._media_element !== null;
    }

    public get mediaElement(): HTMLMediaElement {
        if (!this._media_element) {
            throw new IllegalStateException('HTMLMediaElement must be attached first!');
        }
        return this._media_element;
    }

    public get loadedMetadataReceived(): boolean {
        return this._loaded_metadata_received;
    }

    public attach(mediaElement: HTMLMediaElement, listeners: MediaElementListeners = {}): void {
        this._media_element = mediaElement;
        this._loaded_metadata_received = false;
        this.resetMediaElement(mediaElement);
        this.addListener('loadedmetadata', this._on_loaded_metadata);
        for (const [type, listener] of Object.entries(listeners)) {
            this.addListener(type, listener);
        }
    }

    public detach(): void {
        const mediaElement = this._media_element;
        if (!mediaElement) return;
        for (const { type, listener } of this._listeners) {
            mediaElement.removeEventListener(type, listener);
        }
        this._listeners = [];
        this.resetMediaElement(mediaElement);
        this._media_element = null;
        this._loaded_metadata_received = false;
    }

    public startControllers(): void {
        const mediaElement = this.mediaElement;
        this._seeking_handler = new SeekingHandler(
            this._config,
            mediaElement,
            (milliseconds) => this._commands.seekUnbuffered(milliseconds),
        );
        this._loading_controller = new LoadingController(
            this._config,
            mediaElement,
            () => this._commands.pauseTransmuxer(),
            () => this._commands.resumeTransmuxer(),
        );
        this._startup_stall_jumper = new StartupStallJumper(
            mediaElement,
            (target) => this.directSeek(target),
        );
        if (this._config.isLive && this._config.liveBufferLatencyChasing) {
            this._live_latency_chaser = new LiveLatencyChaser(
                this._config,
                mediaElement,
                (target) => this.directSeek(target),
            );
        }
        if (this._config.isLive && this._config.liveSync) {
            this._live_latency_synchronizer = new LiveLatencySynchronizer(this._config, mediaElement);
        }
        if (mediaElement.readyState > 0) {
            this._seeking_handler.directSeek(0);
        }
    }

    public stopControllers(): void {
        this._media_element?.pause();
        this._live_latency_synchronizer?.destroy();
        this._live_latency_synchronizer = null;
        this._live_latency_chaser?.destroy();
        this._live_latency_chaser = null;
        this._startup_stall_jumper?.destroy();
        this._startup_stall_jumper = null;
        this._loading_controller?.destroy();
        this._loading_controller = null;
        this._seeking_handler?.destroy();
        this._seeking_handler = null;
    }

    public play(): Promise<void> {
        return this.mediaElement.play();
    }

    public pause(): void {
        this.mediaElement.pause();
    }

    public seek(seconds: number): void {
        if (this._media_element && this._seeking_handler) {
            this._seeking_handler.seek(seconds);
        } else {
            this._pending_seek_time = seconds;
        }
    }

    public directSeek(seconds: number): void {
        this._seeking_handler?.directSeek(seconds);
    }

    public appendSyncPoints(syncPoints: SampleInfo[]): void {
        this._seeking_handler?.appendSyncPoints(syncPoints);
    }

    public notifyBufferedPositionChanged(position?: number): void {
        this._loading_controller?.notifyBufferedPositionChanged(position);
    }

    public notifyMSEUpdateEnd(): void {
        if (this._config.isLive && this._config.liveBufferLatencyChasing) {
            this._live_latency_chaser?.notifyBufferedRangeUpdate();
        }
        this._loading_controller?.notifyBufferedPositionChanged();
    }

    public suspendTransmuxer(): void {
        this._loading_controller?.suspendTransmuxer();
    }

    public resumeTransmuxer(): void {
        this._loading_controller?.resumeTransmuxer();
    }

    public disableLatencyChasing(): void {
        this._config.liveBufferLatencyChasing = false;
        this._live_latency_chaser?.destroy();
        this._live_latency_chaser = null;
    }

    public fillStatisticsInfo(statInfo: StatisticsInfo): StatisticsInfo {
        statInfo.playerType = 'MSEPlayer';
        if (!(this._media_element instanceof HTMLVideoElement)) return statInfo;

        let decoded = 0;
        let dropped = 0;
        if (this._media_element.getVideoPlaybackQuality) {
            const quality = this._media_element.getVideoPlaybackQuality();
            decoded = quality.totalVideoFrames;
            dropped = quality.droppedVideoFrames;
        } else {
            const webkitVideo = this._media_element as VideoElementWithWebkitFrames;
            if (webkitVideo.webkitDecodedFrameCount == undefined) return statInfo;
            decoded = webkitVideo.webkitDecodedFrameCount;
            dropped = webkitVideo.webkitDroppedFrameCount ?? 0;
        }
        statInfo.decodedFrames = decoded;
        statInfo.droppedFrames = dropped;
        return statInfo;
    }

    private addListener(type: string, listener: EventListener): void {
        this.mediaElement.addEventListener(type, listener);
        this._listeners.push({ type, listener });
    }

    private resetMediaElement(mediaElement: HTMLMediaElement): void {
        mediaElement.src = '';
        mediaElement.removeAttribute('src');
        mediaElement.srcObject = null;
        mediaElement.load();
    }
}
