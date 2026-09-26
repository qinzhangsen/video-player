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

class MediaInfo {

    mimeType: string | null = null;
    duration: number | null = null;
    hasAudio: boolean | null = null;
    hasVideo: boolean | null = null;
    audioCodec: string | null = null;
    videoCodec: string | null = null;
    audioDataRate: number | null = null;
    videoDataRate: number | null = null;
    audioSampleRate: number | null = null;
    audioChannelCount: number | null = null;
    width: number | null = null;
    height: number | null = null;
    fps: number | null = null;
    profile: string | null = null;
    level: string | null = null;
    refFrames: number | null = null;
    chromaFormat: string | null = null;
    sarNum: number | null = null;
    sarDen: number | null = null;
    metadata: Record<string, unknown> | null = null;
    segments: MediaInfo[] | null = null;
    segmentCount: number | null = null;
    hasKeyframesIndex: boolean | null = null;
    keyframesIndex: { times: number[]; filepositions: number[] } | null = null;

    constructor() {
        this.mimeType = null;
        this.duration = null;

        this.hasAudio = null;
        this.hasVideo = null;
        this.audioCodec = null;
        this.videoCodec = null;
        this.audioDataRate = null;
        this.videoDataRate = null;

        this.audioSampleRate = null;
        this.audioChannelCount = null;

        this.width = null;
        this.height = null;
        this.fps = null;
        this.profile = null;
        this.level = null;
        this.refFrames = null;
        this.chromaFormat = null;
        this.sarNum = null;
        this.sarDen = null;

        this.metadata = null;
        this.segments = null;  // MediaInfo[]
        this.segmentCount = null;
        this.hasKeyframesIndex = null;
        this.keyframesIndex = null;
    }

    isComplete(): boolean {
        const audioInfoComplete = (this.hasAudio === false) ||
                                (this.hasAudio === true &&
                                 this.audioCodec != null &&
                                 this.audioSampleRate != null &&
                                 this.audioChannelCount != null);

        const videoInfoComplete = (this.hasVideo === false) ||
                                (this.hasVideo === true &&
                                 this.videoCodec != null &&
                                 this.width != null &&
                                 this.height != null &&
                                 this.fps != null &&
                                 this.profile != null &&
                                 this.level != null &&
                                 this.refFrames != null &&
                                 this.chromaFormat != null &&
                                 this.sarNum != null &&
                                 this.sarDen != null);

        // keyframesIndex may not be present
        return this.mimeType != null &&
               audioInfoComplete &&
               videoInfoComplete;
    }

    isSeekable(): boolean {
        return this.hasKeyframesIndex === true;
    }

    getNearestKeyframe(milliseconds: number): {
        index: number;
        milliseconds: number;
        fileposition: number;
    } | null {
        if (this.keyframesIndex == null) {
            return null;
        }

        const table = this.keyframesIndex;
        const keyframeIdx = this._search(table.times, milliseconds);

        return {
            index: keyframeIdx,
            milliseconds: table.times[keyframeIdx],
            fileposition: table.filepositions[keyframeIdx]
        };
    }

    private _search(list: number[], value: number): number {
        let idx = 0;

        const last = list.length - 1;
        let mid: number;
        let lbound = 0;
        let ubound = last;

        if (value < list[0]) {
            idx = 0;
            lbound = ubound + 1;  // skip search
        }

        while (lbound <= ubound) {
            mid = lbound + Math.floor((ubound - lbound) / 2);
            if (mid === last || (value >= list[mid] && value < list[mid + 1])) {
                idx = mid;
                break;
            } else if (list[mid] < value) {
                lbound = mid + 1;
            } else {
                ubound = mid - 1;
            }
        }

        return idx;
    }

}

export default MediaInfo;
