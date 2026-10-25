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

import type { LoggingConfig, MediaDataSource, PlayerConfig } from '../types';

export type WorkerCommandOp =
    | 'logging_config'
    | 'init'
    | 'destroy'
    | 'initialize_mse'
    | 'shutdown_mse'
    | 'load'
    | 'unload'
    | 'unbuffered_seek'
    | 'timeupdate'
    | 'readystatechange'
    | 'pause_transmuxer'
    | 'resume_transmuxer';

type WorkerCommandPacketBase<TCommand extends WorkerCommandOp> = {
    cmd: TCommand,
};

export type WorkerCommandPacketInit = WorkerCommandPacketBase<'init'> & {
    media_data_source: MediaDataSource,
    config: PlayerConfig,
};

export type WorkerCommandPacketLoggingConfig = WorkerCommandPacketBase<'logging_config'> & {
    logging_config: LoggingConfig,
};

export type WorkerCommandPacketUnbufferedSeek = WorkerCommandPacketBase<'unbuffered_seek'> & {
    milliseconds: number,
};

export type WorkerCommandPacketTimeUpdate = WorkerCommandPacketBase<'timeupdate'> & {
    current_time: number,
};

export type WorkerCommandPacketReadyStateChange = WorkerCommandPacketBase<'readystatechange'> & {
    ready_state: number,
};

export type WorkerCommandPacket =
    | WorkerCommandPacketInit
    | WorkerCommandPacketLoggingConfig
    | WorkerCommandPacketUnbufferedSeek
    | WorkerCommandPacketTimeUpdate
    | WorkerCommandPacketReadyStateChange
    | WorkerCommandPacketBase<'destroy' | 'initialize_mse' | 'shutdown_mse' | 'load' | 'unload'
        | 'pause_transmuxer' | 'resume_transmuxer'>;
