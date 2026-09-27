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
import PlayerEngineWorker from './player-engine-worker-entry.js?worker&inline';
import type PlayerEngine from './player-engine';
import Log from '../utils/logger';
import LoggingControl from '../utils/logging-control.js';
import { createDefaultConfig } from '../config';
import type MediaInfo from '../core/media-info';
import MSEEvents from '../core/mse-events';
import PlayerEvents from './player-events';
import TransmuxingEvents from '../core/transmuxing-events';
import MediaElementRuntime from './media-element-runtime';
import type {
    LoggingConfig,
    MediaDataSource,
    PlayerConfig,
    PlayerEventListener,
    StatisticsInfo,
} from '../types';
import type {
    WorkerCommandPacket,
    WorkerCommandPacketInit,
    WorkerCommandPacketLoggingConfig,
    WorkerCommandPacketTimeUpdate,
    WorkerCommandPacketReadyStateChange,
    WorkerCommandPacketUnbufferedSeek
} from './player-engine-worker-cmd-def.js';
import type {
    WorkerMessagePacket,
    WorkerMessagePacketBufferedPositionChanged,
    WorkerMessagePacketLogcatCallback,
    WorkerMessagePacketMSEEvent,
    WorkerMessagePacketMSEInit,
    WorkerMessagePacketPlayerEvent,
    WorkerMessagePacketPlayerEventError,
    WorkerMessagePacketPlayerEventExtraData,
    WorkerMessagePacketTransmuxingEvent,
    WorkerMessagePacketTransmuxingEventInfo,
    WorkerMessagePacketTransmuxingEventRecommendSeekpoint,
} from './player-engine-worker-msg-def.js';

type DedicatedThreadEventHandlers = {
    onLoggingConfigChanged: (config: LoggingConfig) => void;
    onMediaTimeUpdate: (event: Event) => void;
    onMediaReadyStateChanged: (event: Event) => void;
};

interface ManagedMediaSourceConstructor {
    new(): MediaSource;
    canConstructInDedicatedWorker?: boolean;
}

type GlobalWithManagedMediaSource = typeof self & {
    ManagedMediaSource?: ManagedMediaSourceConstructor;
};

class PlayerEngineDedicatedThread implements PlayerEngine {

    private readonly TAG: string = 'PlayerEngineDedicatedThread';

    private _emitter: EventEmitter = new EventEmitter();
    private _media_data_source: MediaDataSource;
    private _config: PlayerConfig;

    private _worker: Worker;
    private _worker_destroying: boolean = false;
    private _media_runtime: MediaElementRuntime;

    private _media_info?: MediaInfo = null;
    private _statistics_info?: StatisticsInfo = null;

    private e?: DedicatedThreadEventHandlers = null;

    public static isSupported(): boolean {
        if (!self.Worker) {
            return false;
        }
        if (self.MediaSource &&
            ('canConstructInDedicatedWorker' in self.MediaSource) &&
            (self.MediaSource['canConstructInDedicatedWorker'] === true)) {
            return true;
        }
        const runtimeGlobal = self as GlobalWithManagedMediaSource;
        if (runtimeGlobal.ManagedMediaSource?.canConstructInDedicatedWorker === true) {
            return true;
        }
        return false;
    }

    public constructor(mediaDataSource: MediaDataSource, config?: PlayerConfig) {
        this._media_data_source = mediaDataSource;
        this._config = createDefaultConfig();

        if (typeof config === 'object') {
            Object.assign(this._config, config);
        }

        if (mediaDataSource.isLive === true) {
            this._config.isLive = true;
        }

        this.e = {
            onLoggingConfigChanged: this._onLoggingConfigChanged.bind(this),
            onMediaTimeUpdate: this._onMediaTimeUpdate.bind(this),
            onMediaReadyStateChanged: this._onMediaReadyStateChange.bind(this),
        };

        this._media_runtime = new MediaElementRuntime(this._config, {
            seekUnbuffered: (milliseconds) => {
                this._worker.postMessage({
                    cmd: 'unbuffered_seek',
                    milliseconds,
                } as WorkerCommandPacketUnbufferedSeek);
            },
            pauseTransmuxer: () => {
                this._worker.postMessage({ cmd: 'pause_transmuxer' } as WorkerCommandPacket);
            },
            resumeTransmuxer: () => {
                this._worker.postMessage({ cmd: 'resume_transmuxer' } as WorkerCommandPacket);
            },
        });

        LoggingControl.registerListener(this.e.onLoggingConfigChanged);

        this._worker = new PlayerEngineWorker();
        this._worker.addEventListener('message', this._onWorkerMessage.bind(this));

        this._worker.postMessage({
            cmd: 'init',
            media_data_source: this._media_data_source,
            config: this._config
        } as WorkerCommandPacketInit);

        this._worker.postMessage({
            cmd: 'logging_config',
            logging_config: LoggingControl.getConfig()
        } as WorkerCommandPacketLoggingConfig);
    }

    public destroy(): void {
        this._emitter.emit(PlayerEvents.DESTROYING);
        this.unload();
        this.detachMediaElement();

        this._worker_destroying = true;
        this._worker.postMessage({
            cmd: 'destroy'
        } as WorkerCommandPacket);

        LoggingControl.removeListener(this.e.onLoggingConfigChanged);
        this.e = null;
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
        this._media_runtime.attach(mediaElement, {
            timeupdate: this.e.onMediaTimeUpdate,
            readystatechange: this.e.onMediaReadyStateChanged,
        });

        this._worker.postMessage({
            cmd: 'initialize_mse',
        })

        // Then wait for 'mse_init' message from worker to receive MediaSource handle
    }

    public detachMediaElement(): void {
        this._worker.postMessage({
            cmd: 'shutdown_mse',
        });

        this._media_runtime.detach();
    }

    public load(): void {
        this._worker.postMessage({
            cmd: 'load',
        });

        this._media_runtime.startControllers();
    }

    public unload(): void {
        this._worker.postMessage({
            cmd: 'unload',
        } as WorkerCommandPacket);
        this._media_runtime.stopControllers();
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

    public _onLoggingConfigChanged(config: LoggingConfig): void {
        this._worker?.postMessage({
            cmd: 'logging_config',
            logging_config: config,
        } as WorkerCommandPacketLoggingConfig);
    }

    private _onMSEUpdateEnd(): void {
        this._media_runtime.notifyMSEUpdateEnd();
    }

    private _onMSEBufferFull(): void {
        Log.v(this.TAG, 'MSE SourceBuffer is full, suspend transmuxing task');
        this._media_runtime.suspendTransmuxer();
    }

    private _onMediaTimeUpdate(event: Event): void {
        const mediaElement = event.currentTarget as HTMLMediaElement | null;
        this._worker.postMessage({
            cmd: 'timeupdate',
            current_time: mediaElement?.currentTime ?? this._media_runtime.mediaElement.currentTime,
        } as WorkerCommandPacketTimeUpdate);
    }

    private _onMediaReadyStateChange(event: Event): void {
        const mediaElement = event.currentTarget as HTMLMediaElement | null;
        this._worker.postMessage({
            cmd: 'readystatechange',
            ready_state: mediaElement?.readyState ?? this._media_runtime.mediaElement.readyState,
        } as WorkerCommandPacketReadyStateChange);
    }

    private _onWorkerMessage(e: MessageEvent): void {
        const message_packet = e.data as WorkerMessagePacket;
        const msg = message_packet.msg;

        if (msg == 'destroyed' || this._worker_destroying) {
            this._worker_destroying = false;
            this._worker?.terminate();
            this._worker = null;
            return;
        }

        switch (msg) {
            case 'mse_init': {
                const packet = message_packet as WorkerMessagePacketMSEInit;
                // Use ManagedMediaSource only if w3c MediaSource is not available (e.g. iOS Safari)
                const runtimeGlobal = self as GlobalWithManagedMediaSource;
                const use_managed_media_source = typeof runtimeGlobal.ManagedMediaSource === 'function'
                    && typeof self.MediaSource !== 'function';
                if (use_managed_media_source) {
                    // When using ManagedMediaSource, MediaSource will not open unless disableRemotePlayback is set to true
                    this._media_runtime.mediaElement['disableRemotePlayback'] = true;
                }
                // Attach to HTMLMediaElement by using MediaSource Handle
                this._media_runtime.mediaElement.srcObject = packet.handle;
                break;
            }
            case 'mse_event': {
                const packet = message_packet as WorkerMessagePacketMSEEvent;
                if (packet.event == MSEEvents.UPDATE_END) {
                    this._onMSEUpdateEnd();
                } else if (packet.event == MSEEvents.BUFFER_FULL) {
                    this._onMSEBufferFull();
                }
                break;
            }
            case 'transmuxing_event': {
                const packet = message_packet as WorkerMessagePacketTransmuxingEvent;
                if (packet.event == TransmuxingEvents.MEDIA_INFO) {
                    const infoPacket = message_packet as WorkerMessagePacketTransmuxingEventInfo;
                    if (infoPacket.event !== TransmuxingEvents.MEDIA_INFO) {
                        break;
                    }
                    this._media_info = infoPacket.info;
                    this._emitter.emit(PlayerEvents.MEDIA_INFO, Object.assign({}, infoPacket.info));
                } else if (packet.event == TransmuxingEvents.STATISTICS_INFO) {
                    const infoPacket = message_packet as WorkerMessagePacketTransmuxingEventInfo;
                    if (infoPacket.event !== TransmuxingEvents.STATISTICS_INFO) {
                        break;
                    }
                    this._statistics_info = this._media_runtime.fillStatisticsInfo(infoPacket.info);
                    this._emitter.emit(PlayerEvents.STATISTICS_INFO, Object.assign({}, infoPacket.info));
                } else if (packet.event == TransmuxingEvents.RECOMMEND_SEEKPOINT) {
                    const packet = message_packet as WorkerMessagePacketTransmuxingEventRecommendSeekpoint;
                    if (this._media_runtime.attached && !this._config.accurateSeek) {
                        this._media_runtime.directSeek(packet.milliseconds / 1000);
                    }
                }
                break;
            }
            case 'player_event': {
                const packet = message_packet as WorkerMessagePacketPlayerEvent;
                if (packet.event == PlayerEvents.ERROR) {
                    const packet = message_packet as WorkerMessagePacketPlayerEventError;
                    this._emitter.emit(PlayerEvents.ERROR, packet.error_type, packet.error_detail, packet.info);
                } else if (packet.event == PlayerEvents.LOADING_COMPLETE
                    || packet.event == PlayerEvents.RECOVERED_EARLY_EOF) {
                    // 无 extraData 的生命周期事件也必须从 Dedicated Worker 转发到播放器。
                    this._emitter.emit(packet.event);
                } else if ('extraData' in packet) {
                    const packet = message_packet as WorkerMessagePacketPlayerEventExtraData;
                    if (packet.event == PlayerEvents.EXTERNAL_AUDIO_CONFIG) {
                        // Keep external G.711 FIFO playback continuous; direct MSE seeks
                        // would otherwise force the Web Audio path to discard PCM.
                        this._media_runtime.disableLatencyChasing();
                    }
                    this._emitter.emit(packet.event, packet.extraData);
                }
                break;
            }
            case 'logcat_callback': {
                const packet = message_packet as WorkerMessagePacketLogcatCallback;
                Log.emitter.emit('log', packet.type, packet.logcat);
                break;
            }
            case 'buffered_position_changed': {
                const packet = message_packet as WorkerMessagePacketBufferedPositionChanged;
                this._media_runtime.notifyBufferedPositionChanged(packet.buffered_position_milliseconds / 1000);
                break;
            }
        }
    }

}

export default PlayerEngineDedicatedThread;
