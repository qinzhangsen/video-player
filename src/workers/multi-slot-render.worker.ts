/// <reference lib="webworker" />

import { MultiSlotRenderer } from '../renderer/MultiSlotRenderer';
import type { MultiSlotRenderWorkerInbound, MultiSlotRenderWorkerOutbound } from '../renderer/MultiSlotRenderProtocol';

declare const self: DedicatedWorkerGlobalScope;

let renderer: MultiSlotRenderer | null = null;

function post(message: MultiSlotRenderWorkerOutbound): void {
  self.postMessage(message);
}

function reportError(error: unknown): void {
  post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
}

self.onmessage = (event: MessageEvent<MultiSlotRenderWorkerInbound>): void => {
  const message = event.data;
  try {
    switch (message.type) {
      case 'init':
        renderer?.dispose();
        renderer = new MultiSlotRenderer(message.canvas, message.fitMode);
        break;
      case 'resize':
        renderer?.resize({ width: message.width, height: message.height }, message.pixelRatio);
        break;
      case 'setLayout':
        renderer?.setLayout(new Map(message.layout));
        break;
      case 'setBorderRadius':
        renderer?.setBorderRadius(message.radius);
        break;
      case 'setFitMode':
        renderer?.setFitMode(message.mode);
        break;
      case 'setFocusedSlot':
        renderer?.setFocusedSlot(message.slotId);
        break;
      case 'setSlotRenderPolicy':
        renderer?.setSlotRenderPolicy(message.slotId, { profile: message.profile, priority: message.priority });
        break;
      case 'setVideoConfig':
        renderer?.setVideoConfig(message.slotId, message.config);
        break;
      case 'submitFrame':
        if (renderer) renderer.submitFrame(message.slotId, message.frame);
        else message.frame.close();
        post({ type: 'frameConsumed', slotId: message.slotId });
        break;
      case 'removeSlot':
        renderer?.removeSlot(message.slotId);
        break;
      case 'debugLoseContext':
        if (!renderer?.loseContextForTesting()) post({ type: 'error', message: 'WEBGL_lose_context is unavailable' });
        break;
      case 'dispose':
        renderer?.dispose();
        renderer = null;
        post({ type: 'disposed' });
        self.close();
        break;
    }
  } catch (error) {
    if (message.type === 'submitFrame') {
      message.frame.close();
      post({ type: 'frameConsumed', slotId: message.slotId });
    }
    reportError(error);
  }
};
