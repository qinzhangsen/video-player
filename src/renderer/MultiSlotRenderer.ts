import {
  MULTI_SLOT_FRAGMENT_SHADER,
  MULTI_SLOT_VERTEX_SHADER,
  SINGLE_TEXTURE_FRAGMENT_SHADER,
} from './MultiSlotShader';
import type { RenderProfile, SlotId, SlotRect, VideoFitMode } from '../core/wall-types';
import type { VideoConfig } from '../shared/media';

type ResolvedProfile = 'high' | 'wall';
type RenderBackend = 'array' | 'texture2d-direct' | 'texture2d-canvas';
type DirectUploadSupport = 'unknown' | 'supported' | 'unsupported';

interface Size { width: number; height: number; }
interface RenderSlot {
  requestedProfile: RenderProfile;
  priority: number;
  order: number;
  pool: TextureArrayPool | null;
  layer: number | null;
  backend: RenderBackend | null;
  texture: WebGLTexture | null;
  videoSize: Size | null;
  textureSize: Size | null;
  allocatedTextureSize: Size | null;
  pendingFrame: VideoFrame | null;
  lastFrame: VideoFrame | null;
  hasTextureData: boolean;
}
interface Uniforms {
  canvasSize: WebGLUniformLocation;
  textureSize: WebGLUniformLocation;
  sampler: WebGLUniformLocation;
  radius: WebGLUniformLocation;
}
interface DrawItem { slot: RenderSlot; rect: SlotRect; }
interface RenderCanvas {
  width: number;
  height: number;
  getContext(contextId: 'webgl2', options?: WebGLContextAttributes): WebGL2RenderingContext | null;
}

const INSTANCE_STRIDE = 7;
const HIGH_POOL_CAPACITY = 5;
const WALL_POOL_CAPACITY = 27;
const HIGH_POOL_SIZE: Size = { width: 2560, height: 1440 };
const WALL_POOL_SIZE: Size = { width: 1280, height: 720 };

/** Fixed-size array pool. Adding a frame never reallocates or invalidates layers. */
class TextureArrayPool {
  texture: WebGLTexture | null = null;
  private readonly freeLayers: number[] = [];

  constructor(
    readonly profile: ResolvedProfile,
    readonly size: Size,
    readonly capacity: number,
  ) {
    for (let layer = capacity - 1; layer >= 0; layer -= 1) this.freeLayers.push(layer);
  }
  allocate(): number | null { return this.freeLayers.pop() ?? null; }
  release(layer: number): void {
    if (layer < 0 || layer >= this.capacity || this.freeLayers.includes(layer)) return;
    this.freeLayers.push(layer);
  }
  reset(): void {
    this.freeLayers.length = 0;
    for (let layer = this.capacity - 1; layer >= 0; layer -= 1) this.freeLayers.push(layer);
  }
  create(gl: WebGL2RenderingContext): void {
    if (this.capacity < 1) return;
    while (gl.getError() !== gl.NO_ERROR) {
      // Drain errors left by a previous upload before allocating this pool.
    }
    const texture = gl.createTexture();
    if (!texture) throw new Error('Failed to allocate ' + this.profile + ' video texture array');
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA, this.size.width, this.size.height, this.capacity, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    if (gl.getError() !== gl.NO_ERROR) {
      gl.deleteTexture(texture);
      return;
    }
    this.texture = texture;
  }
  destroy(gl: WebGL2RenderingContext): void {
    if (this.texture) gl.deleteTexture(this.texture);
    this.texture = null;
  }
}

/** One WebGL2 context for all slots, with high/wall pools and 2D fallbacks. */
export class MultiSlotRenderer {
  readonly backend = 'main-thread' as const;
  private readonly gl: WebGL2RenderingContext;
  private readonly maxTextureSize: number;
  private readonly maxTextureLayers: number;
  private readonly highPool: TextureArrayPool;
  private readonly wallPool: TextureArrayPool;
  private arrayProgram!: WebGLProgram;
  private texture2dProgram!: WebGLProgram;
  private arrayUniforms!: Uniforms;
  private texture2dUniforms!: Uniforms;
  private vao!: WebGLVertexArrayObject;
  private positionBuffer!: WebGLBuffer;
  private uvBuffer!: WebGLBuffer;
  private instanceBuffer!: WebGLBuffer;
  private readonly slots = new Map<SlotId, RenderSlot>();
  private layout = new Map<SlotId, SlotRect>();
  private cssWidth = 0;
  private cssHeight = 0;
  private renderPending = false;
  private borderRadius = 0;
  private fitMode: VideoFitMode;
  private disposed = false;
  private contextLost = false;
  private slotSequence = 0;
  private focusedSlotId: SlotId | undefined;
  private instanceData = new Float32Array(0);
  private arrayDirectSupport: DirectUploadSupport = 'unknown';
  private texture2dDirectSupport: DirectUploadSupport = 'unknown';
  private stagingCanvas: OffscreenCanvas | null = null;
  private stagingContext: OffscreenCanvasRenderingContext2D | null = null;

  constructor(private readonly canvas: RenderCanvas, fitMode: VideoFitMode = 'contain') {
    this.fitMode = fitMode;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 not supported in this browser');
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.maxTextureLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number;
    this.highPool = new TextureArrayPool('high', clampPoolSize(HIGH_POOL_SIZE, this.maxTextureSize), Math.min(HIGH_POOL_CAPACITY, this.maxTextureLayers));
    this.wallPool = new TextureArrayPool('wall', clampPoolSize(WALL_POOL_SIZE, this.maxTextureSize), Math.min(WALL_POOL_CAPACITY, this.maxTextureLayers));
    this.initializeResources();
    this.addContextListeners();
  }

  resize(size: { width: number; height: number }, pixelRatio = getDevicePixelRatio()): void {
    if (this.disposed) return;
    this.cssWidth = Math.max(0, size.width);
    this.cssHeight = Math.max(0, size.height);
    const dpr = Math.min(Math.max(pixelRatio, 1), 2);
    const width = Math.max(1, Math.floor(this.cssWidth * dpr));
    const height = Math.max(1, Math.floor(this.cssHeight * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.requestRender();
  }
  setLayout(layout: Map<SlotId, SlotRect>): void { this.layout = new Map(layout); this.requestRender(); }
  setBorderRadius(radius: number): void { this.borderRadius = Math.max(0, radius); this.requestRender(); }
  setFitMode(mode: VideoFitMode): void { this.fitMode = mode; this.requestRender(); }
  setFocusedSlot(slotId?: SlotId): void {
    if (this.focusedSlotId === slotId) return;
    this.focusedSlotId = slotId;
    this.rebalancePools();
    this.requestRender();
  }
  setSlotRenderPolicy(slotId: SlotId, policy: { profile?: RenderProfile; priority?: number }): void {
    const slot = this.ensureSlot(slotId);
    slot.requestedProfile = policy.profile ?? 'auto';
    slot.priority = Number.isFinite(policy.priority) ? policy.priority as number : 0;
    this.rebalancePools();
    this.requestRender();
  }
  setVideoConfig(slotId: SlotId, config: VideoConfig): void {
    const slot = this.ensureSlot(slotId);
    const size = { width: Math.max(1, config.codedWidth), height: Math.max(1, config.codedHeight) };
    if (!sameSize(slot.videoSize, size)) { slot.videoSize = size; this.rebalancePools(); }
    this.requestRender();
  }
  submitFrame(slotId: SlotId, frame: VideoFrame): void {
    if (this.disposed) { frame.close(); return; }
    let slot: RenderSlot;
    try {
      slot = this.ensureSlot(slotId);
      const size = getFrameDisplaySize(frame);
      if (!sameSize(slot.videoSize, size)) { slot.videoSize = size; this.rebalancePools(); }
    } catch (error) { frame.close(); throw error; }
    slot.pendingFrame?.close();
    slot.pendingFrame = frame;
    this.requestRender();
  }
  removeSlot(slotId: SlotId): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    this.releasePoolLayer(slot);
    this.destroySlotTexture(slot);
    slot.pendingFrame?.close();
    slot.lastFrame?.close();
    this.slots.delete(slotId);
    this.layout.delete(slotId);
    if (this.focusedSlotId === slotId) this.focusedSlotId = undefined;
    this.rebalancePools();
    this.requestRender();
  }
  loseContextForTesting(): boolean {
    if (this.disposed || this.contextLost) return false;
    const extension = this.gl.getExtension('WEBGL_lose_context') as { loseContext(): void; restoreContext(): void } | null;
    if (!extension) return false;
    extension.loseContext();
    globalThis.setTimeout(() => extension.restoreContext(), 1500);
    return true;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.removeContextListeners();
    for (const slot of this.slots.values()) {
      slot.pendingFrame?.close();
      slot.lastFrame?.close();
      this.destroySlotTexture(slot);
    }
    this.slots.clear();
    if (!this.contextLost) this.deleteResources();
  }

  private requestRender(): void {
    if (this.disposed || this.contextLost || this.renderPending) return;
    this.renderPending = true;
    scheduleFrame(() => { this.renderPending = false; this.render(); });
  }
  private render(): void {
    if (this.disposed || this.contextLost) return;
    const gl = this.gl;
    const canvasWidth = this.canvas.width;
    const canvasHeight = this.canvas.height;
    gl.viewport(0, 0, canvasWidth, canvasHeight);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (this.cssWidth <= 0 || this.cssHeight <= 0) return;
    const visibleSlots: DrawItem[] = [];
    for (const [slotId, rect] of this.layout) {
      if (!rect.visible) continue;
      const slot = this.slots.get(slotId);
      if (!slot?.videoSize) continue;
      visibleSlots.push({ slot, rect });
      if (slot.pendingFrame) this.uploadPendingFrame(slot);
      else if (!slot.hasTextureData && slot.lastFrame) this.uploadRetainedFrame(slot);
      if (this.contextLost) return;
    }
    const high: DrawItem[] = [];
    const wall: DrawItem[] = [];
    const fallback: DrawItem[] = [];
    for (const item of visibleSlots) {
      if (!item.slot.hasTextureData) continue;
      if (item.slot.backend === 'array' && item.slot.pool === this.highPool) high.push(item);
      else if (item.slot.backend === 'array' && item.slot.pool === this.wallPool) wall.push(item);
      else fallback.push(item);
    }
    this.drawArrayPool(this.highPool, high, canvasWidth, canvasHeight);
    this.drawArrayPool(this.wallPool, wall, canvasWidth, canvasHeight);
    for (const item of fallback) this.drawTexture2D(item, canvasWidth, canvasHeight);
  }
  private drawArrayPool(pool: TextureArrayPool, items: DrawItem[], canvasWidth: number, canvasHeight: number): void {
    if (items.length === 0 || !pool.texture) return;
    const gl = this.gl;
    const requiredFloats = items.length * INSTANCE_STRIDE;
    this.ensureInstanceData(items.length);
    for (let index = 0; index < items.length; index += 1) this.writeInstance(items[index]!, index * INSTANCE_STRIDE, canvasWidth, canvasHeight);
    gl.useProgram(this.arrayProgram);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.subarray(0, requiredFloats), gl.DYNAMIC_DRAW);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, pool.texture);
    this.applyUniforms(this.arrayUniforms, canvasWidth, canvasHeight, pool.size);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, items.length);
  }
  private drawTexture2D(item: DrawItem, canvasWidth: number, canvasHeight: number): void {
    const texture = item.slot.texture;
    if (!texture || !item.slot.textureSize) return;
    const gl = this.gl;
    this.ensureInstanceData(1);
    this.writeInstance(item, 0, canvasWidth, canvasHeight);
    this.instanceData[6] = 0;
    gl.useProgram(this.texture2dProgram);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.subarray(0, INSTANCE_STRIDE), gl.DYNAMIC_DRAW);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    this.applyUniforms(this.texture2dUniforms, canvasWidth, canvasHeight, item.slot.textureSize);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  private writeInstance(item: DrawItem, offset: number, canvasWidth: number, canvasHeight: number): void {
    const target = fitRect(item.rect, item.slot.videoSize!, canvasWidth / this.cssWidth, this.fitMode);
    const sampledSize = item.slot.textureSize!;
    this.instanceData[offset] = target.x;
    this.instanceData[offset + 1] = canvasHeight - target.y - target.height;
    this.instanceData[offset + 2] = target.width;
    this.instanceData[offset + 3] = target.height;
    this.instanceData[offset + 4] = sampledSize.width;
    this.instanceData[offset + 5] = sampledSize.height;
    this.instanceData[offset + 6] = item.slot.layer ?? 0;
  }
  private ensureInstanceData(instances: number): void {
    const required = instances * INSTANCE_STRIDE;
    if (this.instanceData.length < required) this.instanceData = new Float32Array(required);
  }
  private applyUniforms(uniforms: Uniforms, canvasWidth: number, canvasHeight: number, textureSize: Size): void {
    const gl = this.gl;
    gl.uniform2f(uniforms.canvasSize, canvasWidth, canvasHeight);
    gl.uniform2f(uniforms.textureSize, textureSize.width, textureSize.height);
    gl.uniform1f(uniforms.radius, Math.min(this.borderRadius * (canvasWidth / this.cssWidth), Math.min(canvasWidth, canvasHeight) / 2));
  }

  private ensureSlot(slotId: SlotId): RenderSlot {
    const existing = this.slots.get(slotId);
    if (existing) return existing;
    const slot: RenderSlot = {
      requestedProfile: 'auto', priority: 0, order: this.slotSequence++, pool: null, layer: null,
      backend: null, texture: null, videoSize: null, textureSize: null, allocatedTextureSize: null,
      pendingFrame: null, lastFrame: null, hasTextureData: false,
    };
    this.slots.set(slotId, slot);
    this.rebalancePools();
    return slot;
  }
  private rebalancePools(): void {
    if (this.disposed || this.arrayDirectSupport === 'unsupported') return;
    const highCandidates = [...this.slots.entries()]
      .filter(([slotId, slot]) => this.shouldUseHighPool(slotId, slot) && this.slotFitsPool(slot, this.highPool))
      .sort(([leftId, left], [rightId, right]) => {
        const leftFocused = leftId === this.focusedSlotId ? 1 : 0;
        const rightFocused = rightId === this.focusedSlotId ? 1 : 0;
        if (leftFocused !== rightFocused) return rightFocused - leftFocused;
        const leftExplicit = left.requestedProfile === 'high' ? 1 : 0;
        const rightExplicit = right.requestedProfile === 'high' ? 1 : 0;
        if (leftExplicit !== rightExplicit) return rightExplicit - leftExplicit;
        if (left.priority !== right.priority) return right.priority - left.priority;
        return left.order - right.order;
      })
      .slice(0, this.highPool.capacity)
      .map(([slotId]) => slotId);
    const highIds = new Set(highCandidates);
    for (const [slotId, slot] of this.slots) {
      const preferred = highIds.has(slotId) ? this.highPool : this.wallPool;
      const pool = this.slotFitsPool(slot, preferred) ? preferred : null;
      if (slot.pool === pool && (pool ? slot.layer !== null : slot.layer === null)) continue;
      this.releasePoolLayer(slot);
      if (pool) {
        const layer = pool.allocate();
        if (layer !== null) { slot.pool = pool; slot.layer = layer; }
      }
      // A pool migration invalidates the old physical location, including a
      // 2D fallback that can now be promoted back into an array layer.
      slot.backend = null;
      slot.textureSize = null;
      slot.hasTextureData = false;
    }
  }
  private shouldUseHighPool(slotId: SlotId, slot: RenderSlot): boolean {
    if (slot.requestedProfile === 'wall') return false;
    if (slot.requestedProfile === 'high' || slotId === this.focusedSlotId) return true;
    if (slot.priority > 0) return true;
    // Auto promotes sources that exceed the wall-pool resolution. Ordinary
    // low-resolution streams stay in the larger wall pool.
    return Boolean(slot.videoSize && !this.slotFitsPool(slot, this.wallPool));
  }
  private slotFitsPool(slot: RenderSlot, pool: TextureArrayPool): boolean {
    return pool.capacity > 0 && Boolean(pool.texture) && Boolean(slot.videoSize)
      && slot.videoSize!.width <= pool.size.width && slot.videoSize!.height <= pool.size.height;
  }
  private releasePoolLayer(slot: RenderSlot): void {
    if (slot.pool && slot.layer !== null) slot.pool.release(slot.layer);
    slot.pool = null; slot.layer = null;
  }
  private uploadPendingFrame(slot: RenderSlot): void {
    const frame = slot.pendingFrame;
    if (!frame) return;
    slot.pendingFrame = null;
    this.uploadFrame(slot, frame, true);
  }
  private uploadRetainedFrame(slot: RenderSlot): void { if (slot.lastFrame) this.uploadFrame(slot, slot.lastFrame, false); }
  private uploadFrame(slot: RenderSlot, frame: VideoFrame, replaceLastFrame: boolean): void {
    let keepPendingFrame = false;
    try {
      const sourceSize = getFrameDisplaySize(frame);
      const uploadSize = getUploadSize(slot, sourceSize, this.maxTextureSize);
      if (this.contextLost) {
        if (replaceLastFrame) { slot.pendingFrame = frame; keepPendingFrame = true; }
        return;
      }
      const uploaded = this.tryUploadToArray(slot, frame, sourceSize, uploadSize)
        || this.tryUploadToTexture2D(slot, frame, sourceSize, uploadSize);
      if (!uploaded) throw new Error('Unable to upload ' + sourceSize.width + 'x' + sourceSize.height + ' video frame');
      if (replaceLastFrame) { slot.lastFrame?.close(); slot.lastFrame = frame; }
    } catch (error) {
      if (this.contextLost && replaceLastFrame) { slot.pendingFrame = frame; keepPendingFrame = true; }
      else if (!this.contextLost) console.error('[wall] failed to upload video frame', error);
    } finally {
      if (replaceLastFrame && !keepPendingFrame && slot.lastFrame !== frame) frame.close();
    }
  }
  private tryUploadToArray(slot: RenderSlot, frame: VideoFrame, sourceSize: Size, uploadSize: Size): boolean {
    const pool = slot.pool;
    if (!pool?.texture || slot.layer === null || this.arrayDirectSupport === 'unsupported') return false;
    if (!sameSize(sourceSize, uploadSize)) return false;
    if (uploadSize.width > pool.size.width || uploadSize.height > pool.size.height) return false;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, pool.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.clearGlErrors();
    let failed = false;
    try {
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, slot.layer, uploadSize.width, uploadSize.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    } catch {
      failed = true;
    }
    if (failed || gl.getError() !== gl.NO_ERROR) {
      this.arrayDirectSupport = 'unsupported';
      this.releaseAllArraySlots();
      return false;
    }
    this.arrayDirectSupport = 'supported';
    this.destroySlotTexture(slot);
    slot.backend = 'array'; slot.textureSize = uploadSize; slot.hasTextureData = true;
    return true;
  }
  private tryUploadToTexture2D(slot: RenderSlot, frame: VideoFrame, sourceSize: Size, uploadSize: Size): boolean {
    const texture = this.ensureSlotTexture(slot);
    if (!texture) return false;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    if (sameSize(sourceSize, uploadSize) && this.texture2dDirectSupport !== 'unsupported') {
      this.clearGlErrors();
      let failed = false;
      try {
        if (sameSize(slot.allocatedTextureSize, uploadSize)) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        }
      } catch {
        failed = true;
      }
      if (!failed && gl.getError() === gl.NO_ERROR) {
        this.texture2dDirectSupport = 'supported';
        slot.backend = 'texture2d-direct'; slot.textureSize = uploadSize;
        slot.allocatedTextureSize = uploadSize; slot.hasTextureData = true;
        return true;
      }
      this.clearGlErrors();
      failed = false;
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      } catch {
        failed = true;
      }
      if (!failed && gl.getError() === gl.NO_ERROR) {
        this.texture2dDirectSupport = 'supported';
        slot.backend = 'texture2d-direct'; slot.textureSize = uploadSize;
        slot.allocatedTextureSize = uploadSize; slot.hasTextureData = true;
        return true;
      }
      this.texture2dDirectSupport = 'unsupported';
    }
    const context = this.getStagingContext(uploadSize);
    if (!context || !this.stagingCanvas) return false;
    context.clearRect(0, 0, uploadSize.width, uploadSize.height);
    context.drawImage(frame, 0, 0, uploadSize.width, uploadSize.height);
    this.clearGlErrors();
    try {
      if (sameSize(slot.allocatedTextureSize, uploadSize)) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.stagingCanvas);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.stagingCanvas);
      }
    } catch {
      return false;
    }
    if (gl.getError() !== gl.NO_ERROR) return false;
    slot.backend = 'texture2d-canvas'; slot.textureSize = uploadSize;
    slot.allocatedTextureSize = uploadSize; slot.hasTextureData = true;
    return true;
  }
  private releaseAllArraySlots(): void {
    for (const slot of this.slots.values()) {
      if (slot.backend === 'array') { slot.backend = null; slot.textureSize = null; slot.hasTextureData = false; }
      this.releasePoolLayer(slot);
    }
  }
  private ensureSlotTexture(slot: RenderSlot): WebGLTexture | null {
    if (slot.texture) return slot.texture;
    const texture = this.gl.createTexture();
    if (!texture) return null;
    this.gl.bindTexture(this.gl.TEXTURE_2D, texture);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.LINEAR);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.LINEAR);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
    slot.texture = texture;
    return texture;
  }
  private destroySlotTexture(slot: RenderSlot): void {
    if (slot.texture && !this.contextLost) this.gl.deleteTexture(slot.texture);
    slot.texture = null;
    slot.allocatedTextureSize = null;
  }
  private getStagingContext(size: Size): OffscreenCanvasRenderingContext2D | null {
    if (typeof OffscreenCanvas === 'undefined') return null;
    if (!this.stagingCanvas) {
      this.stagingCanvas = new OffscreenCanvas(size.width, size.height);
      this.stagingContext = this.stagingCanvas.getContext('2d', { alpha: false });
    } else if (this.stagingCanvas.width !== size.width || this.stagingCanvas.height !== size.height) {
      this.stagingCanvas.width = size.width;
      this.stagingCanvas.height = size.height;
      this.stagingContext = this.stagingCanvas.getContext('2d', { alpha: false });
    }
    return this.stagingContext;
  }
  private clearGlErrors(): void { while (this.gl.getError() !== this.gl.NO_ERROR) { /* drain */ } }
  private initializeResources(): void {
    this.arrayProgram = this.buildProgram(MULTI_SLOT_FRAGMENT_SHADER);
    this.texture2dProgram = this.buildProgram(SINGLE_TEXTURE_FRAGMENT_SHADER);
    this.arrayUniforms = this.collectUniforms(this.arrayProgram);
    this.texture2dUniforms = this.collectUniforms(this.texture2dProgram);
    this.vao = this.buildQuad();
    this.highPool.create(this.gl);
    this.wallPool.create(this.gl);
    this.highPool.reset();
    this.wallPool.reset();
    const gl = this.gl;
    gl.useProgram(this.arrayProgram); gl.uniform1i(this.arrayUniforms.sampler, 0);
    gl.useProgram(this.texture2dProgram); gl.uniform1i(this.texture2dUniforms.sampler, 0);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND); gl.clearColor(0.02, 0.03, 0.05, 1);
    for (const slot of this.slots.values()) {
      slot.pool = null;
      slot.layer = null;
      slot.backend = null;
      slot.texture = null;
      slot.textureSize = null;
      slot.allocatedTextureSize = null;
      slot.hasTextureData = false;
    }
    this.rebalancePools();
  }
  private buildProgram(fragmentSource: string): WebGLProgram {
    const gl = this.gl;
    const program = gl.createProgram();
    if (!program) throw new Error('Failed to create WebGL program');
    const vertex = compileShader(gl, gl.VERTEX_SHADER, MULTI_SLOT_VERTEX_SHADER);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    gl.bindAttribLocation(program, 0, 'a_pos');
    gl.bindAttribLocation(program, 1, 'a_uv');
    gl.bindAttribLocation(program, 2, 'i_offset');
    gl.bindAttribLocation(program, 3, 'i_size');
    gl.bindAttribLocation(program, 4, 'i_videoSize');
    gl.bindAttribLocation(program, 5, 'i_layer');
    gl.attachShader(program, vertex); gl.attachShader(program, fragment); gl.linkProgram(program);
    gl.deleteShader(vertex); gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Shader program link error: ' + gl.getProgramInfoLog(program));
    return program;
  }
  private collectUniforms(program: WebGLProgram): Uniforms {
    return {
      canvasSize: requiredUniform(this.gl, program, 'u_canvasSize'),
      textureSize: requiredUniform(this.gl, program, 'u_textureSize'),
      sampler: requiredUniform(this.gl, program, 'u_sampler'),
      radius: requiredUniform(this.gl, program, 'u_radius'),
    };
  }
  private buildQuad(): WebGLVertexArrayObject {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    const positionBuffer = gl.createBuffer();
    const uvBuffer = gl.createBuffer();
    const instanceBuffer = gl.createBuffer();
    if (!vao || !positionBuffer || !uvBuffer || !instanceBuffer) throw new Error('Failed to allocate WebGL buffers');
    this.positionBuffer = positionBuffer; this.uvBuffer = uvBuffer; this.instanceBuffer = instanceBuffer;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const position = requiredAttribute(gl, this.arrayProgram, 'a_pos');
    gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 1, 1, 1, 0, 0, 1, 0]), gl.STATIC_DRAW);
    const uv = requiredAttribute(gl, this.arrayProgram, 'a_uv');
    gl.enableVertexAttribArray(uv); gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
    const stride = INSTANCE_STRIDE * Float32Array.BYTES_PER_ELEMENT;
    this.configureInstanceAttribute(requiredAttribute(gl, this.arrayProgram, 'i_offset'), 2, stride, 0);
    this.configureInstanceAttribute(requiredAttribute(gl, this.arrayProgram, 'i_size'), 2, stride, 2 * Float32Array.BYTES_PER_ELEMENT);
    this.configureInstanceAttribute(requiredAttribute(gl, this.arrayProgram, 'i_videoSize'), 2, stride, 4 * Float32Array.BYTES_PER_ELEMENT);
    this.configureInstanceAttribute(requiredAttribute(gl, this.arrayProgram, 'i_layer'), 1, stride, 6 * Float32Array.BYTES_PER_ELEMENT);
    return vao;
  }
  private configureInstanceAttribute(location: number, size: number, stride: number, offset: number): void {
    const gl = this.gl;
    gl.enableVertexAttribArray(location); gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset); gl.vertexAttribDivisor(location, 1);
  }
  private deleteResources(): void {
    this.highPool.destroy(this.gl); this.wallPool.destroy(this.gl);
    this.gl.deleteBuffer(this.positionBuffer); this.gl.deleteBuffer(this.uvBuffer); this.gl.deleteBuffer(this.instanceBuffer);
    this.gl.deleteVertexArray(this.vao); this.gl.deleteProgram(this.arrayProgram); this.gl.deleteProgram(this.texture2dProgram);
  }
  private onContextLost = (event: Event): void => { event.preventDefault(); this.contextLost = true; this.renderPending = false; };
  private onContextRestored = (): void => { if (!this.disposed) { this.contextLost = false; this.initializeResources(); this.requestRender(); } };
  private addContextListeners(): void {
    const target = this.canvas as unknown as Partial<EventTarget>;
    target.addEventListener?.('webglcontextlost', this.onContextLost, false);
    target.addEventListener?.('webglcontextrestored', this.onContextRestored, false);
  }
  private removeContextListeners(): void {
    const target = this.canvas as unknown as Partial<EventTarget>;
    target.removeEventListener?.('webglcontextlost', this.onContextLost);
    target.removeEventListener?.('webglcontextrestored', this.onContextRestored);
  }
}

function clampPoolSize(size: Size, maxTextureSize: number): Size {
  return { width: Math.max(1, Math.min(size.width, maxTextureSize)), height: Math.max(1, Math.min(size.height, maxTextureSize)) };
}
function getUploadSize(slot: RenderSlot, sourceSize: Size, maxTextureSize: number): Size {
  const fallbackSize = slot.requestedProfile === 'high' ? HIGH_POOL_SIZE : WALL_POOL_SIZE;
  const limit = slot.pool?.size ?? clampPoolSize(fallbackSize, maxTextureSize);
  const maxWidth = Math.min(limit.width, maxTextureSize);
  const maxHeight = Math.min(limit.height, maxTextureSize);
  if (sourceSize.width <= maxWidth && sourceSize.height <= maxHeight) return sourceSize;
  const scale = Math.min(maxWidth / sourceSize.width, maxHeight / sourceSize.height);
  return {
    width: Math.max(1, Math.floor(sourceSize.width * scale)),
    height: Math.max(1, Math.floor(sourceSize.height * scale)),
  };
}
function sameSize(current: Size | null, next: Size): boolean { return current?.width === next.width && current.height === next.height; }
function getDevicePixelRatio(): number {
  const global = globalThis as typeof globalThis & { devicePixelRatio?: number };
  return typeof global.devicePixelRatio === 'number' ? global.devicePixelRatio : 1;
}
function scheduleFrame(callback: FrameRequestCallback): number {
  if (typeof globalThis.requestAnimationFrame === 'function') return globalThis.requestAnimationFrame(callback);
  return globalThis.setTimeout(() => callback(performance.now()), 0) as unknown as number;
}
function getFrameDisplaySize(frame: VideoFrame): Size { return { width: Math.max(1, frame.displayWidth), height: Math.max(1, frame.displayHeight) }; }
function fitRect(rect: SlotRect, video: Size, dpr: number, mode: VideoFitMode): Omit<SlotRect, 'slotId' | 'visible'> {
  const slotWidth = rect.width * dpr;
  const slotHeight = rect.height * dpr;
  if (mode === 'stretch') return { x: rect.x * dpr, y: rect.y * dpr, width: slotWidth, height: slotHeight };
  const scale = Math.min(slotWidth / video.width, slotHeight / video.height);
  const width = video.width * scale;
  const height = video.height * scale;
  return { x: rect.x * dpr + (slotWidth - width) / 2, y: rect.y * dpr + (slotHeight - height) / 2, width, height };
}
function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to create shader');
  gl.shaderSource(shader, source); gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader); gl.deleteShader(shader); throw new Error('Shader compile error: ' + info);
  }
  return shader;
}
function requiredAttribute(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): number {
  const location = gl.getAttribLocation(program, name);
  if (location < 0) throw new Error('Attribute not found: ' + name);
  return location;
}
function requiredUniform(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation {
  const location = gl.getUniformLocation(program, name);
  if (!location) throw new Error('Uniform not found: ' + name);
  return location;
}
