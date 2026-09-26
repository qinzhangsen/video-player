declare const __VERSION__: string;

interface Window {
    ManagedMediaSource?: typeof MediaSource;
}

interface HTMLVideoElement {
    webkitDecodedFrameCount?: number;
    webkitDroppedFrameCount?: number;
}
