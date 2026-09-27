/*
 * Copyright (C) 2023 zheng qian. All Rights Reserved.
 *
 * @author zheng qian <xqq@xqq.im>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { EventEmitter } from 'events';
import type PlayerEngine from './player-engine';
import Log from '../utils/logger';
import { createDefaultConfig } from '../config';
import MSEController from '../core/mse-controller';
import PlayerEvents from './player-events';
import Transmuxer from '../core/transmuxer';
import type MediaInfo from '../core/media-info';
import type { SampleInfo } from '../core/media-segment-info';
import MSEEvents from '../core/mse-events';
import { ErrorTypes, ErrorDetails } from './player-errors';
import { IllegalStateException } from '../utils/exception';
import TransmuxingEvents from '../core/transmuxing-events';
import MediaElementRuntime from './media-element-runtime';
import type {
    ExternalAudioConfig,
    ExternalAudioPacket,
    MediaDataSource,
    PlayerConfig,
    PlayerEventListener,
    StatisticsInfo,
} from '../types';

type InitSegmentLike = {
    data?: ArrayBuffer;
    [key: string]: unknown;
};

type MediaSegmentLike = {
    data?: ArrayBuffer;
    info: {
        syncPoints: SampleInfo[];
        endDts: number;
    };
    [key: string]: unknown;
};

class PlayerEngineMainThread implements PlayerEngine {

    private readonly TAG: string = 'PlayerEngineMainThread';

    private _emitter: EventEmitter = new EventEmitter();
    private _media_data_source: MediaDataSource;
    private _config: PlayerConfig;

    private _mse_controller?: MSEController = null;
    private _transmuxer?: Transmuxer = null;
    private _media_runtime: MediaElementRuntime;

    private _mse_source_opened: boolean = false;
    private _has_pending_load: boolean = false;
    private _media_info?: MediaInfo = null;
    private _statistics_info?: StatisticsInfo = null;

    public constructor(mediaDataSource: MediaDataSource, config?: PlayerConfig) {
        this._media_data_source = mediaDataSource;
        this._config = createDefaultConfig();

        if (typeof config === 'object') {
            Object.assign(this._config, config);
        }

        if (mediaDataSource.isLive === true) {
            this._config.isLive = true;
        }

        this._media_runtime = new MediaElementRuntime(this._config, {
            seekUnbuffered: (milliseconds) => {
                this._mse_controller.flush();
                this._transmuxer.seek(milliseconds);
            },
            pauseTransmuxer: () => this._transmuxer.pause(),
            resumeTransmuxer: () => this._transmuxer.resume(),
        });
    }

    public destroy(): void {
        this._emitter.emit(PlayerEvents.DESTROYING);
        if (this._transmuxer) {
            this.unload();
        }
        if (this._media_runtime.attached) {
            this.detachMediaElement();
        }
        this._media_data_source = null;

        this._emitter.removeAllListeners();
        this._emitter = null;
    }

    public on(event: string, listener: PlayerEventListener): void {
        this._emitter.addListener(event, listener);
        // For media_info / statistics_info event, trigger it immediately
        if (event === PlayerEvents.MEDIA_INFO && this._media_info) {
            Promise.resolve().then(() => this._emitter.emit(PlayerEvents.MEDIA_INFO, this.mediaInfo));
        } else if (event == PlayerEvents.STATISTICS_INFO && this._statistics_info) {
            Promise.resolve().then(() => this._emitter.emit(PlayerEvents.STATISTICS_INFO, this.statisticsInfo));
        }
    }

    public off(event: string, listener: PlayerEventListener): void {
        this._emitter.removeListener(event, listener);
    }

    public attachMediaElement(mediaElement: HTMLMediaElement): void {
        this._media_runtime.attach(mediaElement);

        this._mse_controller = new MSEController(this._config);
        this._mse_controller.on(MSEEvents.UPDATE_END, this._onMSEUpdateEnd.bind(this));
        this._mse_controller.on(MSEEvents.BUFFER_FULL, this._onMSEBufferFull.bind(this));
        this._mse_controller.on(MSEEvents.SOURCE_OPEN, this._onMSESourceOpen.bind(this));
        this._mse_controller.on(MSEEvents.ERROR, this._onMSEError.bind(this));
        this._mse_controller.on(MSEEvents.START_STREAMING, this._onMSEStartStreaming.bind(this));
        this._mse_controller.on(MSEEvents.END_STREAMING, this._onMSEEndStreaming.bind(this));

        this._mse_controller.initialize({
            getCurrentTime: () => this._media_runtime.mediaElement.currentTime,
            getReadyState: () => this._media_runtime.mediaElement.readyState,
        });

        // Attach media source into media element
        if (this._mse_controller.isManagedMediaSource()) {
            // Apple ManagedMediaSource
            mediaElement['disableRemotePlayback'] = true;
            mediaElement.srcObject = this._mse_controller.getObject();
        } else {
            // w3c MediaSource
            mediaElement.src = this._mse_controller.getObjectURL();
        }
    }

    public detachMediaElement(): void {
        if (this._media_runtime.attached) {
            this._mse_controller.shutdown();
            this._media_runtime.detach();
            this._mse_controller.revokeObjectURL();
        }
        if (this._mse_controller) {
            this._mse_controller.destroy();
            this._mse_controller = null;
        }
    }

    public load(): void {
        if (!this._media_runtime.attached) {
            throw new IllegalStateException('HTMLMediaElement must be attached before load()!');
        }
        if (this._transmuxer) {
            throw new IllegalStateException('load() has been called, please call unload() first!');
        }
        if (this._has_pending_load) {
            // Defer load operation until MSE source open
            return;
        }

        if (this._config.deferLoadAfterSourceOpen && !this._mse_source_opened) {
            this._has_pending_load = true;
            return;
        }

        this._transmuxer = new Transmuxer(this._media_data_source, this._config);

        this._transmuxer.on(TransmuxingEvents.INIT_SEGMENT, (_type: string, segment: InitSegmentLike) => {
            this._mse_controller.appendInitSegment(segment);
        });
        this._transmuxer.on(TransmuxingEvents.MEDIA_SEGMENT, (type: string, segment: MediaSegmentLike) => {
            this._mse_controller.appendMediaSegment(segment);
            if (!this._config.isLive && type === 'video' && segment.data && segment.data.byteLength > 0) {
                this._media_runtime.appendSyncPoints(segment.info.syncPoints);
            }
            this._media_runtime.notifyBufferedPositionChanged(segment.info.endDts / 1000);
        });
        this._transmuxer.on(TransmuxingEvents.LOADING_COMPLETE, () => {
            this._mse_controller.endOfStream();
            this._emitter.emit(PlayerEvents.LOADING_COMPLETE);
        });
        this._transmuxer.on(TransmuxingEvents.RECOVERED_EARLY_EOF, () => {
            this._emitter.emit(PlayerEvents.RECOVERED_EARLY_EOF);
        });
        this._transmuxer.on(TransmuxingEvents.IO_ERROR, (detail: unknown, info: unknown) => {
            this._emitter.emit(PlayerEvents.ERROR, ErrorTypes.NETWORK_ERROR, detail, info);
        });
        this._transmuxer.on(TransmuxingEvents.DEMUX_ERROR, (detail: unknown, info: unknown) => {
            this._emitter.emit(PlayerEvents.ERROR, ErrorTypes.MEDIA_ERROR, detail, info);
        });
        this._transmuxer.on(TransmuxingEvents.MEDIA_INFO, (mediaInfo: MediaInfo) => {
            this._media_info = mediaInfo;
            this._emitter.emit(PlayerEvents.MEDIA_INFO, Object.assign({}, mediaInfo));
        });
        this._transmuxer.on(TransmuxingEvents.EXTERNAL_AUDIO_CONFIG, (config: ExternalAudioConfig) => {
            // External G.711 is rendered by Web Audio and cannot follow MSE's direct
            // currentTime jumps. Jessibuca keeps this audio FIFO continuous, so stop
            // the low-latency seek chaser as soon as an external track is detected.
            this._media_runtime.disableLatencyChasing();
            this._emitter.emit(PlayerEvents.EXTERNAL_AUDIO_CONFIG, config);
        });
        this._transmuxer.on(TransmuxingEvents.EXTERNAL_AUDIO_DATA, (packet: ExternalAudioPacket) => {
            this._emitter.emit(PlayerEvents.EXTERNAL_AUDIO_DATA, packet);
        });
        this._transmuxer.on(TransmuxingEvents.EXTERNAL_AUDIO_RESET, () => {
            this._emitter.emit(PlayerEvents.EXTERNAL_AUDIO_RESET);
        });
        this._transmuxer.on(TransmuxingEvents.RAW_FLV_VIDEO_PTS, (pts: number) => {
            this._emitter.emit(PlayerEvents.RAW_FLV_VIDEO_PTS, pts);
        });
        this._transmuxer.on(TransmuxingEvents.STATISTICS_INFO, (statInfo: StatisticsInfo) => {
            this._statistics_info = this._media_runtime.fillStatisticsInfo(statInfo);
            this._emitter.emit(PlayerEvents.STATISTICS_INFO, Object.assign({}, statInfo));
        });
        this._transmuxer.on(TransmuxingEvents.RECOMMEND_SEEKPOINT, (milliseconds: number) => {
            if (this._media_runtime.attached && !this._config.accurateSeek) {
                this._media_runtime.directSeek(milliseconds / 1000);
            }
        });
        this._transmuxer.on(TransmuxingEvents.METADATA_ARRIVED, (metadata: unknown) => {
            this._emitter.emit(PlayerEvents.METADATA_ARRIVED, metadata);
        });
        this._transmuxer.on(TransmuxingEvents.SCRIPTDATA_ARRIVED, (data: unknown) => {
            this._emitter.emit(PlayerEvents.SCRIPTDATA_ARRIVED, data);
        });
        this._transmuxer.on(TransmuxingEvents.TIMED_ID3_METADATA_ARRIVED, (timed_id3_metadata: unknown) => {
            this._emitter.emit(PlayerEvents.TIMED_ID3_METADATA_ARRIVED, timed_id3_metadata);
        });
        this._transmuxer.on(TransmuxingEvents.PGS_SUBTITLE_ARRIVED, (pgs_data: unknown) => {
            this._emitter.emit(PlayerEvents.PGS_SUBTITLE_ARRIVED, pgs_data);
        });
        this._transmuxer.on(TransmuxingEvents.SYNCHRONOUS_KLV_METADATA_ARRIVED, (synchronous_klv_metadata: unknown) => {
            this._emitter.emit(PlayerEvents.SYNCHRONOUS_KLV_METADATA_ARRIVED, synchronous_klv_metadata);
        });
        this._transmuxer.on(TransmuxingEvents.ASYNCHRONOUS_KLV_METADATA_ARRIVED, (asynchronous_klv_metadata: unknown) => {
            this._emitter.emit(PlayerEvents.ASYNCHRONOUS_KLV_METADATA_ARRIVED, asynchronous_klv_metadata);
        });
        this._transmuxer.on(TransmuxingEvents.SMPTE2038_METADATA_ARRIVED, (smpte2038_metadata: unknown) => {
            this._emitter.emit(PlayerEvents.SMPTE2038_METADATA_ARRIVED, smpte2038_metadata);
        });
        this._transmuxer.on(TransmuxingEvents.SEI_ARRIVED, (sei_data: unknown) => {
            this._emitter.emit(PlayerEvents.SEI_ARRIVED, sei_data);
        });
        this._transmuxer.on(TransmuxingEvents.SCTE35_METADATA_ARRIVED, (scte35_metadata: unknown) => {
            this._emitter.emit(PlayerEvents.SCTE35_METADATA_ARRIVED, scte35_metadata);
        });
        this._transmuxer.on(TransmuxingEvents.PES_PRIVATE_DATA_DESCRIPTOR, (descriptor: unknown) => {
            this._emitter.emit(PlayerEvents.PES_PRIVATE_DATA_DESCRIPTOR, descriptor);
        });
        this._transmuxer.on(TransmuxingEvents.PES_PRIVATE_DATA_ARRIVED, (private_data: unknown) => {
            this._emitter.emit(PlayerEvents.PES_PRIVATE_DATA_ARRIVED, private_data);
        });

        this._media_runtime.startControllers();

        this._transmuxer.open();
    }

    public unload(): void {
        this._media_runtime.stopControllers();

        this._mse_controller?.flush();

        this._transmuxer?.close();
        this._transmuxer?.destroy();
        this._transmuxer = null;
    }

    public play(): Promise<void> {
        return this._media_runtime.play();
    }

    public pause(): void {
        this._media_runtime.pause();
    }

    public seek(seconds: number): void {
        this._media_runtime.seek(seconds);
    }

    public get mediaInfo(): MediaInfo {
        return Object.assign({}, this._media_info);
    }

    public get statisticsInfo(): StatisticsInfo {
        return Object.assign({}, this._statistics_info);
    }

    private _onMSESourceOpen(): void {
        this._mse_source_opened = true;
        if (this._has_pending_load) {
            this._has_pending_load = false;
            this.load();
        }
    }

    private _onMSEUpdateEnd(): void {
        this._media_runtime.notifyMSEUpdateEnd();
    }

    private _onMSEBufferFull(): void {
        Log.v(this.TAG, 'MSE SourceBuffer is full, suspend transmuxing task');
        this._media_runtime.suspendTransmuxer();
    }

    private _onMSEError(info: unknown): void {
        this._emitter.emit(PlayerEvents.ERROR, ErrorTypes.MEDIA_ERROR, ErrorDetails.MEDIA_MSE_ERROR, info);
    }

    private _onMSEStartStreaming(): void {
        if (!this._media_runtime.loadedMetadataReceived) {
            // Ignore initial startstreaming event since we have started loading data
            return;
        }
        if (this._config.isLive) {
            // For live stream, we do not suspend / resume transmuxer
            return;
        }
        Log.v(this.TAG, 'Resume transmuxing task due to ManagedMediaSource onStartStreaming');
        this._media_runtime.resumeTransmuxer();
    }

    private _onMSEEndStreaming(): void {
        if (this._config.isLive) {
            // For live stream, we do not suspend / resume transmuxer
            return;
        }
        Log.v(this.TAG, 'Suspend transmuxing task due to ManagedMediaSource onEndStreaming');
        this._media_runtime.suspendTransmuxer();
    }

}

export default PlayerEngineMainThread;
