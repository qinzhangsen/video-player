/*
 * Copyright (C) 2016 Bilibili. All Rights Reserved.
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

import {NotImplementedException} from '../utils/exception.js';
import type {MediaSegmentSource, PlayerConfig} from '../types';

export interface LoaderRange {
    from: number;
    to: number;
}

export interface LoaderSeekConfig {
    url: string;
    headers: Record<string, string>;
}

export interface LoaderSeekHandler {
    getConfig(url: string, range: LoaderRange): LoaderSeekConfig;
    removeURLParameters(url: string): string;
}

export type LoaderSeekHandlerConstructor = new () => LoaderSeekHandler;
export type BaseLoaderConstructor = new (seekHandler: LoaderSeekHandler, config: PlayerConfig) => BaseLoader;

export interface LoaderSeekHandlerConfig extends LoaderSeekHandlerConstructor {
    prototype: LoaderSeekHandler;
}

export interface LoaderErrorInfo {
    code: number;
    msg: string;
}

export type LoaderErrorType = typeof LoaderErrors[keyof typeof LoaderErrors];
export type LoaderContentLengthCallback = (contentLength: number) => void;
export type LoaderRedirectCallback = (url: string) => void;
export type LoaderDataCallback = (chunk: ArrayBuffer, byteStart: number, receivedLength?: number) => void;
export type LoaderErrorCallback = (errorType: LoaderErrorType, errorInfo: LoaderErrorInfo) => void;
export type LoaderCompleteCallback = (rangeFrom: number, rangeTo: number) => void;

export const LoaderStatus = {
    kIdle: 0,
    kConnecting: 1,
    kBuffering: 2,
    kError: 3,
    kComplete: 4
} as const;

export type LoaderStatusValue = typeof LoaderStatus[keyof typeof LoaderStatus];

export const LoaderErrors = {
    OK: 'OK',
    EXCEPTION: 'Exception',
    HTTP_STATUS_CODE_INVALID: 'HttpStatusCodeInvalid',
    CONNECTING_TIMEOUT: 'ConnectingTimeout',
    EARLY_EOF: 'EarlyEof',
    UNRECOVERABLE_EARLY_EOF: 'UnrecoverableEarlyEof'
} as const;

/* Loader has callbacks which have following prototypes:
 *     function onContentLengthKnown(contentLength: number): void
 *     function onURLRedirect(url: string): void
 *     function onDataArrival(chunk: ArrayBuffer, byteStart: number, receivedLength: number): void
 *     function onError(errorType: number, errorInfo: {code: number, msg: string}): void
 *     function onComplete(rangeFrom: number, rangeTo: number): void
 */
export class BaseLoader {
    constructor(typeName: string) {
        this._type = typeName || 'undefined';
        this._status = LoaderStatus.kIdle;
        this._needStash = false;
        // callbacks
        this._onContentLengthKnown = null;
        this._onURLRedirect = null;
        this._onDataArrival = null;
        this._onError = null;
        this._onComplete = null;
    }

    _type: string;
    _status: LoaderStatusValue;
    _needStash: boolean;
    _onContentLengthKnown: LoaderContentLengthCallback | null;
    _onURLRedirect: LoaderRedirectCallback | null;
    _onDataArrival: LoaderDataCallback | null;
    _onError: LoaderErrorCallback | null;
    _onComplete: LoaderCompleteCallback | null;
    get currentSpeed(): number | undefined {
        return undefined;
    }

    destroy() {
        this._status = LoaderStatus.kIdle;
        this._onContentLengthKnown = null;
        this._onURLRedirect = null;
        this._onDataArrival = null;
        this._onError = null;
        this._onComplete = null;
    }

    isWorking() {
        return this._status === LoaderStatus.kConnecting || this._status === LoaderStatus.kBuffering;
    }

    get type() {
        return this._type;
    }

    get status() {
        return this._status;
    }

    get needStashBuffer() {
        return this._needStash;
    }

    get onContentLengthKnown() {
        return this._onContentLengthKnown;
    }

    set onContentLengthKnown(callback) {
        this._onContentLengthKnown = callback;
    }

    get onURLRedirect() {
        return this._onURLRedirect;
    }

    set onURLRedirect(callback) {
        this._onURLRedirect = callback;
    }

    get onDataArrival() {
        return this._onDataArrival;
    }

    set onDataArrival(callback) {
        this._onDataArrival = callback;
    }

    get onError() {
        return this._onError;
    }

    set onError(callback) {
        this._onError = callback;
    }

    get onComplete() {
        return this._onComplete;
    }

    set onComplete(callback) {
        this._onComplete = callback;
    }

    // pure virtual
    open(_dataSource: MediaSegmentSource, _range: LoaderRange): void {
        throw new NotImplementedException('Unimplemented abstract function!');
    }

    abort(): void {
        throw new NotImplementedException('Unimplemented abstract function!');
    }


}
