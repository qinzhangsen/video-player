import MediaInfo from './media-info.js';
import { PESPrivateData, PESPrivateDataDescriptor } from './pes-private-data.js';
import { SMPTE2038Data } from './smpte2038.js';
import { SCTE35Data } from './scte35.js';
import { KLVData } from './klv.js';
import { PGSData } from './pgs-data.js';
import { SEIData } from './sei.js';
import type {
    DemuxAudioTrack,
    DemuxVideoTrack,
    TrackMetadata,
    TrackType,
} from '../../core/types.js';

type OnErrorCallback = (type: string, info: string) => void;
type OnMediaInfoCallback = (mediaInfo: MediaInfo) => void;
type OnMetaDataArrivedCallback = (metadata: Record<string, unknown>) => void;
type OnTrackMetadataCallback = (type: TrackType, metadata: TrackMetadata) => void;
type OnDataAvailableCallback = (
    audioTrack: DemuxAudioTrack | null,
    videoTrack: DemuxVideoTrack | null,
) => void;
type OnTimedID3MetadataCallback = (timed_id3_data: PESPrivateData) => void;
type onPGSSubitleDataCallback = (pgs_data: PGSData) => void;
type OnSynchronousKLVMetadataCallback = (synchronous_klv_data: KLVData) => void;
type OnAsynchronousKLVMetadataCallback = (asynchronous_klv_data: PESPrivateData) => void;
type OnSMPTE2038MetadataCallback = (smpte2038_data: SMPTE2038Data) => void;
type OnSEICallback = (sei_data: SEIData) => void;
type OnSCTE35MetadataCallback = (scte35_data: SCTE35Data) => void;
type OnPESPrivateDataCallback = (private_data: PESPrivateData) => void;
type OnPESPrivateDataDescriptorCallback = (private_data_descriptor: PESPrivateDataDescriptor) => void;

export default abstract class BaseDemuxer {

    public onError: OnErrorCallback | null = null;
    public onMediaInfo: OnMediaInfoCallback | null = null;
    public onMetaDataArrived: OnMetaDataArrivedCallback | null = null;
    public onTrackMetadata: OnTrackMetadataCallback | null = null;
    public onDataAvailable: OnDataAvailableCallback | null = null;
    public onTimedID3Metadata: OnTimedID3MetadataCallback | null = null;
    public onPGSSubtitleData: onPGSSubitleDataCallback | null = null;
    public onSynchronousKLVMetadata: OnSynchronousKLVMetadataCallback | null = null;
    public onAsynchronousKLVMetadata: OnAsynchronousKLVMetadataCallback | null = null;
    public onSMPTE2038Metadata: OnSMPTE2038MetadataCallback | null = null;
    public onSEI: OnSEICallback | null = null;
    public onSCTE35Metadata: OnSCTE35MetadataCallback | null = null;
    public onPESPrivateData: OnPESPrivateDataCallback | null = null;
    public onPESPrivateDataDescriptor: OnPESPrivateDataDescriptorCallback | null = null;

    public constructor() {}

    public destroy(): void {
        this.onError = null;
        this.onMediaInfo = null;
        this.onMetaDataArrived = null;
        this.onTrackMetadata = null;
        this.onDataAvailable = null;
        this.onTimedID3Metadata = null;
        this.onPGSSubtitleData = null;
        this.onSynchronousKLVMetadata = null;
        this.onAsynchronousKLVMetadata = null;
        this.onSMPTE2038Metadata = null;
        this.onSEI = null;
        this.onSCTE35Metadata = null;
        this.onPESPrivateData = null;
        this.onPESPrivateDataDescriptor = null;
    }

    abstract parseChunks(chunk: ArrayBuffer, byteStart: number): number;

}
