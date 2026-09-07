/**
 * MultiSlotRenderer.ts
 * -----------------------------------------------------------------------------
 * 主线程视频墙合成器 —— 本文件是整个渲染链路的"末端"。
 *
 * 职责链:
 *  [解码 Worker]  →  VideoFrame
 *       │ postMessage
 *       ▼
 *  [MultiSlotRendererProxy]   ← 主线程代理,负责把帧从子线程接过来
 *       │
 *       ▼
 *  [MultiSlotRenderer (本类)] ← 把 VideoFrame 上传 GPU,按 layout 合成到一个共享 canvas
 *       │
 *       ▼
 *      <canvas>                 ← 真正的画面输出
 *
 * 设计要点:
 *  - 一个 WebGL2 context 承载所有视频路(避免多 context 抢占 GPU 调度)。
 *  - 两条纹理数组池(high / wall),最多 5+27 = 32 路并行上墙。
 *  - 池满后剩余路自动降级为 per-slot 2D 纹理,保证画面始终能出来。
 *  - 单次 drawArraysInstanced 画完一个池里的所有路,GPU 调度开销最小。
 *  - 支持浏览器上下文丢失/恢复、VideoFrame 不支持等异常路径。
 */

import {
  MULTI_SLOT_FRAGMENT_SHADER,
  MULTI_SLOT_VERTEX_SHADER,
  SINGLE_TEXTURE_FRAGMENT_SHADER,
} from './MultiSlotShader';
import type { RenderProfile, SlotId, SlotRect, VideoFitMode } from '@core/wall-types';
import type { VideoConfig } from '@shared/media';

// -----------------------------------------------------------------------------
// 类型定义 —— 全部是私有 internal 类型,不出包。
// -----------------------------------------------------------------------------

/** 渲染 profile 经过解析后的两种实际取值。'auto' 已被内部决定为 high 或 wall 之一。 */
type ResolvedProfile = 'high' | 'wall';

/**
 * 上传后端。一路 slot 在任意时刻只会处于其中一种状态:
 *  - 'array'           : 帧打到了 TextureArrayPool 的某一层,主路径,最快。
 *  - 'texture2d-direct': 帧直接传到了 per-slot 的 WebGLTexture(2D)。
 *  - 'texture2d-canvas' : 先画到 OffscreenCanvas 再上传,兜底路径。
 * null 表示该 slot 还没成功上传过任何帧。
 */
type RenderBackend = 'array' | 'texture2d-direct' | 'texture2d-canvas';

/** GPU 直传 VideoFrame 的能力探测结果。'unknown' → 试一次再决定。 */
type DirectUploadSupport = 'unknown' | 'supported' | 'unsupported';

/** 二维尺寸,所有像素相关字段统一用这个结构。 */
interface Size { width: number; height: number; }

/**
 * 一路视频槽的全部运行时状态。
 *
 * 状态字段有强同步关系,任何一个被外部 setter 修改,
 * 都可能连带触发 rebalancePools() 或帧重传。
 */
interface RenderSlot {
  /** 用户期望的画质档位(可能为 'auto',由渲染器自动判断)。 */
  requestedProfile: RenderProfile;
  /** 抢占权重,数值越大越优先占用 high pool 的稀缺层。 */
  priority: number;
  /** 创建顺序,用于排序兜底。值越小越早(越老)。 */
  order: number;
  /** 当前占的池子。null 表示该 slot 还没分到任何 GPU 资源。 */
  pool: TextureArrayPool | null;
  /** 在池子中的层号。null 表示未占用任何层。 */
  layer: number | null;
  /** 当前上传走的后端,见 RenderBackend。 */
  backend: RenderBackend | null;
  /** 2D 降级时,该 slot 独占的 WebGL 纹理。 */
  texture: WebGLTexture | null;
  /** 源视频帧的实际尺寸(来自 VideoFrame.displayWidth/Height)。 */
  videoSize: Size | null;
  /** 当前上传到 GPU 的纹理尺寸(可能因缩放过而小于 videoSize)。 */
  textureSize: Size | null;
  /**
   * 真正为 2D 纹理分配的 GPU 内存尺寸。
   * 与 textureSize 的差别:
   *  - 同一路连续上传同尺寸帧时,不需要重新分配,可以直接 texSubImage2D。
   *  - 只有尺寸变化时 texImage2D 才会真正重分配。
   */
  allocatedTextureSize: Size | null;
  /** 等待上传的最新帧,upload 完就置 null。 */
  pendingFrame: VideoFrame | null;
  /** 已上传的最新帧,用于源帧缺失时兜底(画面不黑屏)。 */
  lastFrame: VideoFrame | null;
  /** 是否有可用的 GPU 纹理数据,用于决定是否需要 draw。 */
  hasTextureData: boolean;
}

/** fragment shader 中需要传给 GPU 的 uniform 句柄集合。 */
interface Uniforms {
  canvasSize: WebGLUniformLocation;
  textureSize: WebGLUniformLocation;
  sampler: WebGLUniformLocation;
  radius: WebGLUniformLocation;
}

/** 一条绘制单元 = 一个 slot + 它在当前画布上的目标矩形。 */
interface DrawItem { slot: RenderSlot; rect: SlotRect; }

/**
 * 抽象的 canvas 接口。
 * 只暴露 WebGL2 context 构造能力 + width/height 读写,
 * 这样本类既可以接受 HTMLCanvasElement 也可以是 OffscreenCanvas。
 */
interface RenderCanvas {
  width: number;
  height: number;
  getContext(contextId: 'webgl2', options?: WebGLContextAttributes): WebGL2RenderingContext | null;
}

// -----------------------------------------------------------------------------
// 关键常量 —— 调整这些数字直接影响显存占用和路数上限。
// -----------------------------------------------------------------------------

/**
 * 每条 instance 在 buffer 中占用的 float 数。
 *
 *   i_offset(2)  + i_size(2) + i_videoSize(2) + i_layer(1) = 7
 *
 * vertex shader 用 vertexAttribDivisor 把这些 attribute 标记为 "每实例推进一次"。
 */
const INSTANCE_STRIDE = 7;

/**
 * 高清路(全屏/焦点)最多并行 5 路。
 * 显存估算:5 × 2560×1440 × 4B ≈ 70MB。
 */
const HIGH_POOL_CAPACITY = 5;

/**
 * 普通墙路最多 27 路,与高清路合计 32 路(典型视频墙规模)。
 * 显存估算:27 × 1280×720 × 4B ≈ 95MB。
 */
const WALL_POOL_CAPACITY = 27;

/** 高清路单帧分辨率上限 1440p,匹配主流 4K 源经过解码后的实际像素数。 */
const HIGH_POOL_SIZE: Size = { width: 2560, height: 1440 };

/** 普通墙路单帧分辨率上限 720p,适合缩略图规模的小窗口。 */
const WALL_POOL_SIZE: Size = { width: 1280, height: 720 };

/**
 * 固定层数的纹理数组池(Fixed-size array pool)。
 *
 * 设计承诺:**一旦 `create()` 创建好纹理,后续 add/remove frame 永不重新分配显存。**
 * 这点和 Vector-style 容器不同 —— 容量永远不会增长,装满后 `allocate()` 直接返回 null。
 *
 * 实现要点:
 *  - 用 LIFO 栈管理空闲层号,释放的层下次会被最快复用(局部性)。
 *  - 纹理对象(TEXTURE_2D_ARRAY)的内存一次性分配完毕;
 *    同一 slot 从 high 池迁移到 wall 池时,旧层的像素保留在 high 池子里,
 *    新帧会覆盖新池子对应层 —— 但 GPU 端的内存地址完全不变。
 */
class TextureArrayPool {
  /** 真正的 WebGL 纹理句柄。`null` 表示 `create()` 失败(显存不足等)。 */
  texture: WebGLTexture | null = null;

  /**
   * 空闲层号栈。
   *
   * 用数组而非 Set,因为:
   *  - 容量固定(<=32),线性扫描性能可接受;
   *  - `release()` 中的 `includes` 检查可以避免重复释放同一层;
   *  - 不需要额外的哈希开销。
   */
  private readonly freeLayers: number[] = [];

  /**
   * @param profile  池子归属,'high' | 'wall',用于日志和错误信息。
   * @param size     单层分辨率(已根据 GPU 上限 clamp 过)。
   * @param capacity 层数(已根据 `MAX_ARRAY_TEXTURE_LAYERS` clamp 过)。
   */
  constructor(
    readonly profile: ResolvedProfile,
    readonly size: Size,
    readonly capacity: number,
  ) {
    // 倒序 push 让 layer=0 最后 pop,LIFO 友好。
    for (let layer = capacity - 1; layer >= 0; layer -= 1) this.freeLayers.push(layer);
  }

  /**
   * 申请一层。
   * @returns 层号;若池满则返回 null,调用方应降级到 2D 纹理。
   */
  allocate(): number | null { return this.freeLayers.pop() ?? null; }

  /**
   * 释放一层。重复释放同一层会被忽略(由 `includes` 检测)。
   * 越界层号直接拒绝。
   */
  release(layer: number): void {
    if (layer < 0 || layer >= this.capacity || this.freeLayers.includes(layer)) return;
    this.freeLayers.push(layer);
  }

  /** 清空所有占用,把层号全部归还到 freeLayers 栈。 */
  reset(): void {
    this.freeLayers.length = 0;
    for (let layer = this.capacity - 1; layer >= 0; layer -= 1) this.freeLayers.push(layer);
  }

  /**
   * 创建底层 WebGL 纹理对象。**仅做一次性显存分配,不会触碰 layer 内容。**
   *
   * 关键顺序:
   *  1. drain 上一次的 GL error,避免污染本次错误码。
   *  2. createTexture + bindTexture(TEXTURE_2D_ARRAY)。
   *  3. texImage3D 一次性分配 capacity 层(每层 RGBA8)。
   *  4. 若 getError 非 NO_ERROR,deleteTexture 并保持 texture=null —— **不抛错,
   *     这样调用方在后续 rebalance 时可以检测到 null 并自动降级**。
   */
  create(gl: WebGL2RenderingContext): void {
    if (this.capacity < 1) return;
    while (gl.getError() !== gl.NO_ERROR) {}  //在分配此池之前清除先前上传留下的错误。
    const texture = gl.createTexture(); // 创建纹理
    if (!texture) throw new Error('Failed to allocate ' + this.profile + ' video texture array');
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture); // 纹理绑定
    // 线性过滤 + 边缘裁剪,符合视频贴图常见用法。
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // 第 6/7/8 参数(width/height/depth)是 3D 纹理的尺寸,depth 即层数。
    gl.texImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        gl.RGBA,
        this.size.width,
        this.size.height,
        this.capacity, // 通道路数
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null // 只分配纹理存储空间，但是暂时不上传实际像素数据。
    );
    if (gl.getError() !== gl.NO_ERROR) {
      // 显存不足时这里会失败,删除刚创建的纹理(否则会泄漏)。
      gl.deleteTexture(texture);
      return;
    }
    this.texture = texture;
  }

  /** 销毁底层纹理对象。`null` 表示已经销毁或本来就失败。 */
  destroy(gl: WebGL2RenderingContext): void {
    if (this.texture) gl.deleteTexture(this.texture);
    this.texture = null;
  }
}

/**
 * 主线程视频墙合成器。
 *
 * 一个 WebGL2 context 承载所有视频路,用 TextureArrayPool 做高效批量上传,
 * instance 绘制保证单次 GPU call 画完所有同池的路。
 *
 * 状态机概述:
 *
 *  [初始化] ──create()──→ [ready]
 *                              │
 *        ┌──────────────────────┴──────────────────────┐
 *        │ submitFrame()  送 VideoFrame                   │
 *        ▼                                              ▼
 *  [pendingFrame] ──render()──→ [tryUploadToArray]
 *                                         │
 *                        ┌────────────────┤
 *                        │ 成功 → backend='array', 绘制
 *                        │ 失败 → tryUploadToTexture2D
 *                                           │
 *                        ┌──────────────────┤
 *                        │ 成功 → backend='texture2d-direct/canvas', 绘制
 *                        │ 失败 → console.error, 跳过该路
 *
 *  [context lost] ──webglcontextrestored──→ [initializeResources] → [ready]
 *
 * 对外 API 都是"请求式"的,所有真正的 GPU 操作都推迟到 RAF 回调中执行,
 * 避免同步调用时 GPU 抢占导致主线程卡顿。
 */
export class MultiSlotRenderer {
  // -------------------------------------------------------------------------
  // 只读属性 —— 暴露给 Proxy/RendererProxy 用
  // -------------------------------------------------------------------------

  /** 标识这个渲染器运行在后端。后端枚举见 MultiSlotRendererProxy。 */
  readonly backend = 'main-thread' as const;

  // -------------------------------------------------------------------------
  // GPU 资源(只读引用,内部可写)
  // -------------------------------------------------------------------------

  /** WebGL2 上下文,整个渲染器只持有这一个。 */
  private readonly gl: WebGL2RenderingContext;

  /** GPU 支持的最大纹理宽/高(像素)。用于 clamp upload size。 */
  private readonly maxTextureSize: number;

  /** GPU 支持的 TEXTURE_2D_ARRAY 最大层数。用于 clamp pool capacity。 */
  private readonly maxTextureLayers: number;

  /** 高清路纹理池(全屏/焦点/高priority)。 */
  private readonly highPool: TextureArrayPool;

  /** 普通墙路纹理池(小窗口/缩略图)。 */
  private readonly wallPool: TextureArrayPool;

  /** Array 路径的 WebGLProgram (使用 TEXTURE_2D_ARRAY)。 */
  private arrayProgram!: WebGLProgram;

  /** 2D Fallback 路径的 WebGLProgram (使用普通 TEXTURE_2D)。 */
  private texture2dProgram!: WebGLProgram;

  /** Array program 对应的 uniform 句柄。 */
  private arrayUniforms!: Uniforms;

  /** 2D program 对应的 uniform 句柄。 */
  private texture2dUniforms!: Uniforms;

  /** 顶点数组对象,保存了 position/uv/instance 四套 attribute 的 VAO 配置。 */
  private vao!: WebGLVertexArrayObject;

  /** quad 顶点坐标 buffer([-1,-1, 1,-1, -1,1, 1,1])。 */
  private positionBuffer!: WebGLBuffer;

  /** quad UV 坐标 buffer([0,1, 1,1, 0,0, 1,0])。 */
  private uvBuffer!: WebGLBuffer;

  /** Instanced 绘制数据 buffer。每条 instance 占 INSTANCE_STRIDE=7 个 float。 */
  private instanceBuffer!: WebGLBuffer;

  // -------------------------------------------------------------------------
  // 业务状态
  // -------------------------------------------------------------------------

  /** 全部活跃 slot 的运行时状态,key 是外部传入的 SlotId。 */
  private readonly slots = new Map<SlotId, RenderSlot>();

  /** 当前布局快照。外部每次 setLayout 时整体替换(防御式拷贝)。 */
  private layout = new Map<SlotId, SlotRect>();

  /** canvas 的 CSS 像素尺寸(逻辑分辨率,不含 DPR)。 */
  private cssWidth = 0;
  private cssHeight = 0;

  /**
   * 渲染节流标志。避免同一帧内多次触发 RAF。
   * 设计:每次 `requestRender()` 检查,只有 `renderPending === false` 时才投递 RAF。
   */
  private renderPending = false;

  /** 圆角半径(CSS 像素),在 `applyUniforms` 时按 DPR 换算。 */
  private borderRadius = 0;

  /** 视频适应模式,'contain'|'cover'|'stretch'。 */
  private fitMode: VideoFitMode;

  /** 对象已 dispose 标志。dispose 后所有方法提前返回。 */
  private disposed = false;

  /** WebGL context 已丢失标志。丢失期间不上传、不绘制。 */
  private contextLost = false;

  /** 创建顺序计数器,用于 high pool 满时的公平 eviction 兜底。 */
  private slotSequence = 0;

  /** 当前聚焦的 slot Id。聚焦路会强制进入 high pool。 */
  private focusedSlotId: SlotId | undefined;

  /**
   * Instance 数据缓冲区。只扩不缩,避免每帧重新 allocate Float32Array。
   * `instanceData.length` 可能大于实际需要的量,读取时用 `subarray` 截断。
   */
  private instanceData = new Float32Array(0);

  /**
   * VideoFrame → TEXTURE_2D_ARRAY 直传能力探测。
   *  - 'unknown':还没测过,每次 render 都试一次。
   *  - 'supported':上次成功了,继续直传。
   *  - 'unsupported':上次失败了,降级到 2D 路径。
   */
  private arrayDirectSupport: DirectUploadSupport = 'unknown';

  /**
   * VideoFrame → 普通 TEXTURE_2D 直传能力探测。同上。
   * 注意:2D 直传比 array 更容易成功(大部分浏览器都支持 texSubImage2D(VideoFrame))。
   */
  private texture2dDirectSupport: DirectUploadSupport = 'unknown';

  /**
   * OffscreenCanvas 兜底画布。当 VideoFrame 直传 GL 失败时,
   * 把帧 drawImage 到这个 canvas 再上传。
   * 大小随最后一次 uploadSize 自适应,不需要每次重建。
   */
  private stagingCanvas: OffscreenCanvas | null = null;
  private stagingContext: OffscreenCanvasRenderingContext2D | null = null;

  /**
   * 构造器。
   *
   * 初始化顺序:
   *  1. 获取 WebGL2 context(同时申请 alpha:false/premultipliedAlpha:false 省合成开销)。
   *  2. 探测 GPU 能力(maxTextureSize / maxArrayTextureLayers)并 clamp pool 参数。
   *  3. 创建两个 TextureArrayPool 实例(注意此时还不分配 GPU 显存,要到 initializeResources 才真正 allocate)。
   *  4. initializeResources — shader 编译 + VAO 绑定 + pool.create()。
   *  5. 注册 webglcontextlost/restored 事件监听。
   *
   * @param canvas   支持 HTMLCanvasElement 或未来可能的 OffscreenCanvas(实现了 RenderCanvas 接口)。
   * @param fitMode  默认视频适应模式,支持运行时切换。
   */
  constructor(private readonly canvas: RenderCanvas, fitMode: VideoFitMode = 'contain') {
    this.fitMode = fitMode;
    // alpha:false —— canvas 背景不透明,减少合成开销。
    // premultipliedAlpha:false —— 避免颜色预乘导致的伽马问题。
    // preserveDrawingBuffer:false —— 渲染完成后丢弃 framebuffer 内容,省显存;这是标准做法。
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 not supported in this browser');
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number; // 支持最大纹理尺寸
    this.maxTextureLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number; // 支持最大叠加层数
    // clampPoolSize:老旧 GPU(如部分平板)的 maxTextureSize 可能只有 4096,需要适配。
    // Math.min(capacity, maxTextureLayers):容量不超过 GPU 支持的最大层数。
    this.highPool = new TextureArrayPool('high', clampPoolSize(HIGH_POOL_SIZE, this.maxTextureSize), Math.min(HIGH_POOL_CAPACITY, this.maxTextureLayers));
    this.wallPool = new TextureArrayPool('wall', clampPoolSize(WALL_POOL_SIZE, this.maxTextureSize), Math.min(WALL_POOL_CAPACITY, this.maxTextureLayers));
    this.initializeResources();
    this.addContextListeners();
  }

  /**
   * 调整 canvas 尺寸。
   *
   * 注意:这里的 size 是 CSS 像素,内部会乘以 DPR 得到物理像素。
   * DPR 会被 clamp 到 [1, 2],避免 4K 屏上 canvas 太大导致 GPU 调度压力过大。
   *
   * canvas 尺寸变化会触发 requestRender —— 下一帧会按新尺寸重新 viewport + clear + 重新绘制。
   */
  resize(size: { width: number; height: number }, pixelRatio = getDevicePixelRatio()): void {
    if (this.disposed) return;
    this.cssWidth = Math.max(0, size.width);
    this.cssHeight = Math.max(0, size.height);
    const dpr = Math.min(Math.max(pixelRatio, 1), 2); // 限制最大 2x,防止 4K 屏上帧率崩溃。
    const width = Math.max(1, Math.floor(this.cssWidth * dpr));
    const height = Math.max(1, Math.floor(this.cssHeight * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.requestRender();
  }

  /**
   * 更新布局。layout 整体替换(防御式拷贝),这样外部可以安全地修改传入的 Map 而不影响内部。
   * 布局变化会触发 requestRender —— 下一帧按新矩形绘制。
   */
  setLayout(layout: Map<SlotId, SlotRect>): void { this.layout = new Map(layout); this.requestRender(); }

  /**
   * 设置圆角半径(CSS 像素)。
   * @param radius 被 clamp 到 >= 0,单位是 CSS 像素。
   * 内部 DPR 换算在 applyUniforms 时进行:radius * (canvasWidth / cssWidth)。
   */
  setBorderRadius(radius: number): void { this.borderRadius = Math.max(0, radius); this.requestRender(); }

  /** 设置视频适应模式:'contain'(完整显示,可能留黑边)|'cover'(填满,可能裁剪)|'stretch'(拉伸)。 */
  setFitMode(mode: VideoFitMode): void { this.fitMode = mode; this.requestRender(); }

  /**
   * 设置当前聚焦的 slot。
   *
   * 聚焦路会被强制进入 high pool,即使 pool 已满也会通过 eviction 把非聚焦路挤出去。
   * 这确保用户真正在看的那个路始终有最高画质。
   *
   * 聚焦变化时:
   *  1. 更新 focusedSlotId。
   *  2. rebalancePools —— 重新决定每个 slot 进哪个池。
   *  3. requestRender —— 立即重绘(因为 GPU 资源位置可能已变化)。
   */
  setFocusedSlot(slotId?: SlotId): void {
    if (this.focusedSlotId === slotId) return;
    this.focusedSlotId = slotId;
    this.rebalancePools();
    this.requestRender();
  }
  /**
   * 设置单路的渲染策略。
   *
   * @param slotId 目标路 Id。
   * @param policy.profile  期望的画质档位。'auto'|'high'|'wall'。
   *                       注意:'auto' 由 shouldUseHighPool 内部判断,不等于 "用 wall"。
   * @param policy.priority 抢占权重,数值越大越优先占用 high pool(当容量满时)。
   *
   * 策略变更会触发 rebalancePools —— 可能导致 GPU 层分配变化,
   * 所以内部会把 backend/textureSize/hasTextureData 全清零,
   * 下一帧会走完整的 upload 路径重建。
   */
  setSlotRenderPolicy(slotId: SlotId, policy: { profile?: RenderProfile; priority?: number }): void {
    const slot = this.ensureSlot(slotId);
    slot.requestedProfile = policy.profile ?? 'auto';
    slot.priority = Number.isFinite(policy.priority) ? policy.priority as number : 0;
    this.rebalancePools();
    this.requestRender();
  }

  /**
   * 通知视频编解码配置变化(如分辨率/码率)。
   *
   * 当分辨率从大变小时,这个 slot 可能从 high pool 迁移到 wall pool;
   * 当分辨率从小变大时,相反。
   * 所以只有尺寸真正变化时才 rebalance。
   *
   * 注意:这里只更新 videoSize,不上传帧。上传由 submitFrame 触发。
   */
  setVideoConfig(slotId: SlotId, config: VideoConfig): void {
    const slot = this.ensureSlot(slotId);
    const size = { width: Math.max(1, config.codedWidth), height: Math.max(1, config.codedHeight) };
    if (!sameSize(slot.videoSize, size)) { slot.videoSize = size; this.rebalancePools(); }
    this.requestRender();
  }

  /**
   * 提交一帧视频画面。
   *
   * 语义:这是渲染器接收帧的唯一入口。
   *
   * 行为:
   *  1. ensureSlot:如果这个 slot 还不存在,创建它的 RenderSlot 状态。
   *  2. 检测 videoSize 变化 —— 如果分辨率突变,可能触发 rebalance。
   *  3. 替换 pendingFrame(上一帧如果还没被 render 消费掉,会被 close 掉,避免泄漏)。
   *  4. 触发 requestRender —— 下一 RAF 会把 pendingFrame 上传到 GPU。
   *
   * @param frame  来自解码器的 VideoFrame。渲染完成后由 finally 块负责 close。
   *              如果渲染器已 dispose,这个方法会主动 close 并直接返回。
   */
  submitFrame(slotId: SlotId, frame: VideoFrame): void {
    if (this.disposed) { frame.close(); return; }
    let slot: RenderSlot;
    try {
      slot = this.ensureSlot(slotId);
      const size = getFrameDisplaySize(frame);
      if (!sameSize(slot.videoSize, size)) { slot.videoSize = size; this.rebalancePools(); }
    } catch (error) { frame.close(); throw error; }
    slot.pendingFrame?.close(); // 把还没渲染的旧帧关掉。
    slot.pendingFrame = frame;
    this.requestRender();
  }

  /**
   * 移除一路 slot,释放所有相关资源。
   *
   * 释放顺序:
   *  1. releasePoolLayer —— 归还层号到池子。
   *  2. destroySlotTexture —— 删除 2D fallback 纹理。
   *  3. close pendingFrame / lastFrame —— 释放 GPU 解码资源。
   *  4. 从 slots / layout Map 中删除。
   *  5. 如果是聚焦路,清除聚焦标记。
   *  6. rebalancePools —— 可能把之前没进 high pool 的路升上来。
   */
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

  /**
   * 测试用:主动触发 WebGL context 丢失。
   *
   * 手动调用 WEBGL_lose_context 扩展,1.5 秒后自动恢复。
   * 用于验证 onContextLost / onContextRestored 流程是否正确。
   *
   * @returns true 表示模拟成功;若已 dispose 或已丢失则返回 false。
   */
  loseContextForTesting(): boolean {
    if (this.disposed || this.contextLost) return false;
    const extension = this.gl.getExtension('WEBGL_lose_context') as { loseContext(): void; restoreContext(): void } | null;
    if (!extension) return false;
    extension.loseContext();
    globalThis.setTimeout(() => extension.restoreContext(), 1500);
    return true;
  }

  /**
   * 销毁渲染器,释放全部 GPU/CPU 资源。
   *
   * 幂等:多次调用安全。
   *
   * 注意:
   *  - 如果 context 已经丢失(WEBGL_lose_context),GPU 资源无法安全删除,
   *    此时跳过 deleteResources,依赖 GC 隐式清理。
   *  - 所有 VideoFrame 都会被 close,防止 GPU 解码资源泄漏。
   */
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

  // -------------------------------------------------------------------------
  // 私有:渲染主循环
  // -------------------------------------------------------------------------

  /**
   * 请求在下一帧渲染。只投递一次 RAF,防止同一帧内重复渲染。
   *
   * 节流条件(任一满足则不投递):
   *  - disposed === true
   *  - contextLost === true
   *  - renderPending === true(RAF 已投递,还在队列中)
   */
  private requestRender(): void {
    if (this.disposed || this.contextLost || this.renderPending) return;
    this.renderPending = true;
    scheduleFrame(() => { this.renderPending = false; this.render(); });
  }

  /**
   * 实际渲染回调。在 RAF 中执行。
   *
   * 完整流程分三个阶段:
   *
   *  阶段 1 - 清理画布:
   *    viewport → 全屏,gl.clear(COLOR_BUFFER_BIT) 填背景色。
   *
   *  阶段 2 - 上传 pending 帧:
   *    遍历 layout 中的每个可见 slot:
   *    ├─ 如果有 pendingFrame → uploadPendingFrame
   *    └─ 如果没有 pendingFrame 但也没纹理数据 → uploadRetainedFrame(兜底)
   *
   *  阶段 3 - 按后端分组绘制:
   *    high pool items    → drawArrayPool(high)
   *    wall pool items    → drawArrayPool(wall)
   *    fallback items     → drawTexture2D(逐路)
   */
  private render(): void {
    if (this.disposed || this.contextLost) return;
    const gl = this.gl;
    const canvasWidth = this.canvas.width;
    const canvasHeight = this.canvas.height;

    // 阶段 1:设置视口并清空画布。背景色在 initializeResources 中设为深蓝灰(0.02, 0.03, 0.05, 1)。
    gl.viewport(0, 0, canvasWidth, canvasHeight);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // 画布尺寸为 0 时跳过(页面隐藏等情况)。
    if (this.cssWidth <= 0 || this.cssHeight <= 0) return;

    // 阶段 2:遍历所有可见 slot,收集 DrawItem 并上传 pending 帧。
    const visibleSlots: DrawItem[] = [];
    for (const [slotId, rect] of this.layout) {
      if (!rect.visible) continue;
      const slot = this.slots.get(slotId);
      if (!slot?.videoSize) continue; // 没有视频尺寸的 slot 跳过(还在等待首帧等 Metadata)。
      visibleSlots.push({ slot, rect });
      // 有新帧就上传新帧;没有新帧但也没数据,就用 lastFrame 兜底(画面不黑屏)。
      if (slot.pendingFrame) this.uploadPendingFrame(slot);
      else if (!slot.hasTextureData && slot.lastFrame) this.uploadRetainedFrame(slot);
      // context lost 可能发生在 upload 过程中,此时直接放弃本帧渲染。
      if (this.contextLost) return;
    }

    // 阶段 3:按后端分组。同一后端的 slot 可以合并绘制,减少 GPU draw call。
    const high: DrawItem[] = [];
    const wall: DrawItem[] = [];
    const fallback: DrawItem[] = [];
    for (const item of visibleSlots) {
      if (!item.slot.hasTextureData) continue; // 没有成功上传纹理的 slot 不绘制。
      if (item.slot.backend === 'array' && item.slot.pool === this.highPool) high.push(item);
      else if (item.slot.backend === 'array' && item.slot.pool === this.wallPool) wall.push(item);
      else fallback.push(item); // texture2d-direct / texture2d-canvas 走单路绘制。
    }

    // 高清路用 instanced 批量绘制(一次 GPU call);墙路同样;fallback 逐路。
    this.drawArrayPool(this.highPool, high, canvasWidth, canvasHeight);
    this.drawArrayPool(this.wallPool, wall, canvasWidth, canvasHeight);
    for (const item of fallback) this.drawTexture2D(item, canvasWidth, canvasHeight);
  }

  /**
   * 用 TextureArrayPool 批量绘制一组 slot(主路径)。
   *
   * GPU 操作序列:
   *  1. 打包 instance 数据到 instanceBuffer(DYNAMIC_DRAW,每帧更新)。
   *  2. bind VAO(恢复 position/uv 属性配置)。
   *  3. bind pool.texture(TEXTURE_2D_ARRAY)。
   *  4. applyUniforms(画布尺寸/纹理尺寸/圆角半径)。
   *  5. drawArraysInstanced —— 单次 GPU call 画全部 items。
   *
   * 这是本渲染器最高效的绘制路径,通常 32 路墙只需要 3 次 draw call。
   */
  private drawArrayPool(pool: TextureArrayPool, items: DrawItem[], canvasWidth: number, canvasHeight: number): void {
    if (items.length === 0 || !pool.texture) return;
    const gl = this.gl;
    const requiredFloats = items.length * INSTANCE_STRIDE;
    this.ensureInstanceData(items.length);
    // 把每个 slot 的位置/尺寸/层号信息写入 instanceData 缓冲区。
    for (let index = 0; index < items.length; index += 1) this.writeInstance(items[index]!, index * INSTANCE_STRIDE, canvasWidth, canvasHeight);
    gl.useProgram(this.arrayProgram);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    // 只提交实际需要的数据,用 subarray 避免 copy。
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.subarray(0, requiredFloats), gl.DYNAMIC_DRAW);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, pool.texture);
    this.applyUniforms(this.arrayUniforms, canvasWidth, canvasHeight, pool.size);
    // 4 个顶点,TRIANGLE_STRIP,instanced count = items.length。
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, items.length);
  }

  /**
   * 用普通 2D 纹理绘制单路(Fallback 路径)。
   *
   * 与 drawArrayPool 的区别:
   *  - program: 切换到 texture2dProgram(SINGLE_TEXTURE_FRAGMENT_SHADER)。
   *  - texture: 绑定 slot 独占的 TEXTURE_2D(而非数组)。
   *  - layer: 强制为 0(2D shader 不采样 layer)。
   *  - draw call: drawArrays(一次只画 1 个 instance)。
   *
   * 这个路径开销更大(每路一次 draw call),但作为降级方案,只要能显示就行。
   */
  private drawTexture2D(item: DrawItem, canvasWidth: number, canvasHeight: number): void {
    const texture = item.slot.texture;
    if (!texture || !item.slot.textureSize) return;
    const gl = this.gl;
    this.ensureInstanceData(1);
    this.writeInstance(item, 0, canvasWidth, canvasHeight);
    this.instanceData[6] = 0; // layer=0,2D shader 不关心这个值。
    gl.useProgram(this.texture2dProgram);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceData.subarray(0, INSTANCE_STRIDE), gl.DYNAMIC_DRAW);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    this.applyUniforms(this.texture2dUniforms, canvasWidth, canvasHeight, item.slot.textureSize);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * 把一个 DrawItem 的绘制参数写入 instanceData 缓冲区。
   *
   * Instance 数据布局(每条 INSTANCE_STRIDE=7 个 float):
   *
   *   [offset]   [offset+1]   [offset+2]  [offset+3] [offset+4] [offset+5] [offset+6]
   *   i_offset.x  i_offset.y   i_size.w    i_size.h    i_videoSize.w i_videoSize.h i_layer
   *
   * Y 轴翻转:WebGL 屏幕坐标原点在左下,Y 向上;Canvas 坐标原点在左上,Y 向下。
   * 所以 WebGL 像素坐标的 y = canvasHeight - rectY - rectHeight。
   *
   * fitRect 会根据 fitMode 决定目标矩形是拉伸/缩放/居中。
   */
  private writeInstance(item: DrawItem, offset: number, canvasWidth: number, canvasHeight: number): void {
    const target = fitRect(item.rect, item.slot.videoSize!, canvasWidth / this.cssWidth, this.fitMode);
    const sampledSize = item.slot.textureSize!;
    this.instanceData[offset] = target.x;
    this.instanceData[offset + 1] = canvasHeight - target.y - target.height; // Y 翻转
    this.instanceData[offset + 2] = target.width;
    this.instanceData[offset + 3] = target.height;
    this.instanceData[offset + 4] = sampledSize.width;
    this.instanceData[offset + 5] = sampledSize.height;
    this.instanceData[offset + 6] = item.slot.layer ?? 0; // array 后端时是层号,2D 后端时忽略。
  }

  /**
   * 保证 instanceData 缓冲区足够大。只扩不缩,避免每帧重新 allocate。
   * @param instances 需要支持的 instance 数量。
   */
  private ensureInstanceData(instances: number): void {
    const required = instances * INSTANCE_STRIDE;
    if (this.instanceData.length < required) this.instanceData = new Float32Array(required);
  }

  /**
   * 向 GPU 上传 uniform 值。
   *
   * @param uniforms    要设置的 uniform 集合。
   * @param canvasSize  canvas 物理像素尺寸(用于 vertex shader 的视口映射)。
   * @param textureSize 单帧纹理分辨率(用于 vertex shader 的 UV 范围换算)。
   *
   * 圆角半径做了两层换算:
   *  1. DPR 换算:borderRadius * (canvasWidth / cssWidth) 把 CSS 像素转为物理像素。
   *  2. 上限封顶:不能超过画布短边的一半,避免圆角变胶囊。
   */
  private applyUniforms(uniforms: Uniforms, canvasWidth: number, canvasHeight: number, textureSize: Size): void {
    const gl = this.gl;
    gl.uniform2f(uniforms.canvasSize, canvasWidth, canvasHeight);
    gl.uniform2f(uniforms.textureSize, textureSize.width, textureSize.height);
    gl.uniform1f(uniforms.radius, Math.min(this.borderRadius * (canvasWidth / this.cssWidth), Math.min(canvasWidth, canvasHeight) / 2));
  }

  /**
   * 获取或创建指定 slot 的 RenderSlot 状态。
   * 新 slot 的初始状态:profile='auto', priority=0, order=当前序号,其余全 null/false。
   * 创建后立即调用 rebalancePools —— 新 slot 会被分配到合适的池。
   */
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
  /**
   * 池重排算法 —— 重新决定每个 slot 进 high pool 还是 wall pool。
   *
   * 重排触发时机:
   *  - setFocusedSlot(聚焦变化) / setSlotRenderPolicy(策略变化)
   *  - setVideoConfig / submitFrame(分辨率变化) / ensureSlot(新增 slot) / removeSlot(移除 slot)
   *
   * 算法分两步:
   *  Step 1:计算 high pool 候选名单,按 4 层优先级排序后取前 capacity 个。
   *  Step 2:为每个 slot 分配池;池分配变化时清零 backend/textureSize/hasTextureData,
   *          下一帧会重新 upload。
   *
   * "不变就不动" 优化:
   *    只有当 (pool 变了) 或 (pool 同但 layer 状态不一致) 时才真正释放/申请层,
   *    减少 push/pop 开销。
   */
  private rebalancePools(): void {
    if (this.disposed || this.arrayDirectSupport === 'unsupported') return;

    // Step 1:计算 high pool 候选名单(按优先级排序,取前 capacity 个)。
    const highCandidates = [...this.slots.entries()]
      .filter(([slotId, slot]) => this.shouldUseHighPool(slotId, slot) && this.slotFitsPool(slot, this.highPool))
      .sort(([leftId, left], [rightId, right]) => {
        // 排序优先级(数值大的排前面):
        //  1. 聚焦路(1) > 非聚焦路(0)
        const leftFocused = leftId === this.focusedSlotId ? 1 : 0;
        const rightFocused = rightId === this.focusedSlotId ? 1 : 0;
        if (leftFocused !== rightFocused) return rightFocused - leftFocused;
        //  2. 显式 'high'(1) > 非显式(0)
        const leftExplicit = left.requestedProfile === 'high' ? 1 : 0;
        const rightExplicit = right.requestedProfile === 'high' ? 1 : 0;
        if (leftExplicit !== rightExplicit) return rightExplicit - leftExplicit;
        //  3. priority 大的排前面
        if (left.priority !== right.priority) return right.priority - left.priority;
        //  4. order 小的(更早创建的)排前面 —— 稳定性,避免抖动
        return left.order - right.order;
      })
      .slice(0, this.highPool.capacity)
      .map(([slotId]) => slotId);

    const highIds = new Set(highCandidates);

    // Step 2:为每个 slot 分配池。不变不动 —— 减少不必要的 push/pop。
    for (const [slotId, slot] of this.slots) {
      const preferred = highIds.has(slotId) ? this.highPool : this.wallPool;
      const pool = this.slotFitsPool(slot, preferred) ? preferred : null;
      if (slot.pool === pool && (pool ? slot.layer !== null : slot.layer === null)) continue;
      this.releasePoolLayer(slot);
      if (pool) {
        const layer = pool.allocate();
        if (layer !== null) { slot.pool = pool; slot.layer = layer; }
      }
      // 池迁移会使旧 GPU 位置失效,下一帧会重新 upload。
      slot.backend = null;
      slot.textureSize = null;
      slot.hasTextureData = false;
    }
  }

  /**
   * 判断一路 slot 是否"有资格"尝试进入 high pool。
   *
   * 优先级从强到弱:
   *  1. 用户显式要求 'wall' → 直接排除。
   *  2. 用户显式要求 'high' 或当前是聚焦路 → 直接进 high。
   *  3. 用户设置了 priority > 0 → 自动升档。
   *  4. 视频分辨率超过 wall pool 上限(1280×720) → 自动升档。
   */
  private shouldUseHighPool(slotId: SlotId, slot: RenderSlot): boolean {
    if (slot.requestedProfile === 'wall') return false;
    if (slot.requestedProfile === 'high' || slotId === this.focusedSlotId) return true;
    if (slot.priority > 0) return true;
    // 自动升档:当源分辨率超过 wall pool 物理限制时,自动走 high。
    return Boolean(slot.videoSize && !this.slotFitsPool(slot, this.wallPool));
  }

  /**
   * 检查一路 slot 的分辨率是否在某个 pool 的物理限制内。
   * 同时要求 pool 已经成功创建了 GPU 资源(pool.texture !== null)。
   * capacity=0 或 texture=null 时返回 false —— 该池完全不可用。
   */
  private slotFitsPool(slot: RenderSlot, pool: TextureArrayPool): boolean {
    return pool.capacity > 0 && Boolean(pool.texture) && Boolean(slot.videoSize)
      && slot.videoSize!.width <= pool.size.width && slot.videoSize!.height <= pool.size.height;
  }
  /** 释放 slot 在池中占用的层,并重置 pool/layer 字段。 */
  private releasePoolLayer(slot: RenderSlot): void {
    if (slot.pool && slot.layer !== null) slot.pool.release(slot.layer);
    slot.pool = null; slot.layer = null;
  }

  // -------------------------------------------------------------------------
  // 私有:帧上传
  // -------------------------------------------------------------------------

  /** 取 pendingFrame 并调用 uploadFrame(replaceLastFrame=true)。 */
  private uploadPendingFrame(slot: RenderSlot): void {
    const frame = slot.pendingFrame;
    if (!frame) return;
    slot.pendingFrame = null;
    this.uploadFrame(slot, frame, true);
  }

  /** 用 lastFrame 兜底(replaceLastFrame=false)。画面不黑屏就靠这个。 */
  private uploadRetainedFrame(slot: RenderSlot): void { if (slot.lastFrame) this.uploadFrame(slot, slot.lastFrame, false); }

  /**
   * 帧上传入口 —— 处理 context lost 异常和 VideoFrame 生命周期。
   *
   * @param slot              目标 slot。
   * @param frame             要上传的 VideoFrame。
   * @param replaceLastFrame  是否把 lastFrame 替换为这个 frame。
   *
   * 异常处理设计:
   *  - context lost 时:如果 replaceLastFrame=true,把 frame 塞回 pendingFrame,
   *    等 webglcontextrestored 事件后自动重传。
   *  - 普通错误时:打印 console.error,但不抛错(不打断渲染循环)。
   *
   * finally 块负责 close 未成功保存到 lastFrame 的 frame,防止 GPU 解码资源泄漏。
   */
  private uploadFrame(slot: RenderSlot, frame: VideoFrame, replaceLastFrame: boolean): void {
    let keepPendingFrame = false;
    try {
      const sourceSize = getFrameDisplaySize(frame);
      const uploadSize = getUploadSize(slot, sourceSize, this.maxTextureSize);

      // context 已丢失:直接放弃本帧,但保留 frame 等恢复。
      if (this.contextLost) {
        if (replaceLastFrame) { slot.pendingFrame = frame; keepPendingFrame = true; }
        return;
      }

      // 先试 array 路径(最高效),不行再试 2D 路径。
      const uploaded = this.tryUploadToArray(slot, frame, sourceSize, uploadSize)
        || this.tryUploadToTexture2D(slot, frame, sourceSize, uploadSize);
      if (!uploaded) throw new Error('Unable to upload ' + sourceSize.width + 'x' + sourceSize.height + ' video frame');

      // 上传成功:替换 lastFrame(关闭旧 frame)。
      if (replaceLastFrame) { slot.lastFrame?.close(); slot.lastFrame = frame; }
    } catch (error) {
      if (this.contextLost && replaceLastFrame) { slot.pendingFrame = frame; keepPendingFrame = true; }
      else if (!this.contextLost) console.error('[wall] failed to upload video frame', error);
    } finally {
      // 只有没成功替换 lastFrame 且也没留在 pendingFrame 的 frame 才需要 close。
      if (replaceLastFrame && !keepPendingFrame && slot.lastFrame !== frame) frame.close();
    }
  }

  /**
   * 尝试将 VideoFrame 直传到 TextureArrayPool 的指定层(主路径)。
   *
   * 必要条件:
   *  - slot.pool.texture !== null(池子创建成功)。
   *  - slot.layer !== null(已分配层)。
   *  - sourceSize === uploadSize(不等尺寸必须先缩放,不支持 here)。
   *  - arrayDirectSupport !== 'unsupported'(上次没失败过)。
   *
   * 成功时:slot.backend = 'array', hasTextureData = true。
   * 失败时(try/catch 或 getError):
   *  - 把 arrayDirectSupport 标记为 'unsupported'(全局降级,不再尝试 array)。
   *  - releaseAllArraySlots(把所有走 array 的 slot 清零,强制下一帧重传)。
   */
  private tryUploadToArray(slot: RenderSlot, frame: VideoFrame, sourceSize: Size, uploadSize: Size): boolean {
    const pool = slot.pool;
    if (!pool?.texture || slot.layer === null || this.arrayDirectSupport === 'unsupported') return false;
    // sourceSize === uploadSize 是 texSubImage3D(VideoFrame) 零拷贝的必要条件。
    if (!sameSize(sourceSize, uploadSize)) return false;
    if (uploadSize.width > pool.size.width || uploadSize.height > pool.size.height) return false;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, pool.texture);
    // VideoFrame 本身是 top-down,不需要 flip Y。
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.clearGlErrors();
    let failed = false;
    try {
      // texSubImage3D 第 4 参数(zoffset)即层号。
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, slot.layer, uploadSize.width, uploadSize.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    } catch {
      failed = true;
    }
    if (failed || gl.getError() !== gl.NO_ERROR) {
      // 探测到失败 → 全局降级,不再尝试 array 路径。
      this.arrayDirectSupport = 'unsupported';
      this.releaseAllArraySlots();
      return false;
    }
    this.arrayDirectSupport = 'supported';
    this.destroySlotTexture(slot); // 2D fallback 纹理不再需要。
    slot.backend = 'array'; slot.textureSize = uploadSize; slot.hasTextureData = true;
    return true;
  }

  /**
   * 尝试将 VideoFrame 上传到 per-slot 2D 纹理(Fallback 路径)。
   *
   * 实现三个子路径,按优先级尝试:
   *
   *  1. 同尺寸直传(texSubImage2D):最快,GPU 端不需要重新分配显存。
   *     - 先试 texSubImage2D(VideoFrame)。
   *     - 失败后再试 texImage2D(VideoFrame) —— 强制分配。
   *
   *  2. 不同尺寸/直传失败:走 OffscreenCanvas 中转兜底。
   *     - drawImage(VideoFrame) 到 stagingCanvas(等比缩放)。
   *     - texSubImage2D(OffscreenCanvas) 或 texImage2D(OffscreenCanvas)。
   *     - 这是兼容性最好的路径,支持所有浏览器(包括老 Safari)。
   *
   * 关键设计:allocatedTextureSize 用于决定走 texSubImage(复用)还是 texImage(重分配)。
   */
  private tryUploadToTexture2D(slot: RenderSlot, frame: VideoFrame, sourceSize: Size, uploadSize: Size): boolean {
    const texture = this.ensureSlotTexture(slot);
    if (!texture) return false;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    // 尝试直传路径(VideoFrame → GPU)。
    if (sameSize(sourceSize, uploadSize) && this.texture2dDirectSupport !== 'unsupported') {
      this.clearGlErrors();
      let failed = false;

      // 分支 1:同尺寸,尝试 texSubImage2D(复用已有显存)。
      try {
        if (sameSize(slot.allocatedTextureSize, uploadSize)) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        }
      } catch { failed = true; }

      if (!failed && gl.getError() === gl.NO_ERROR) {
        this.texture2dDirectSupport = 'supported';
        slot.backend = 'texture2d-direct'; slot.textureSize = uploadSize;
        slot.allocatedTextureSize = uploadSize; slot.hasTextureData = true;
        return true;
      }

      // 分支 2:texSubImage 失败,强制分配显存再试一次。
      this.clearGlErrors();
      failed = false;
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      } catch { failed = true; }

      if (!failed && gl.getError() === gl.NO_ERROR) {
        this.texture2dDirectSupport = 'supported';
        slot.backend = 'texture2d-direct'; slot.textureSize = uploadSize;
        slot.allocatedTextureSize = uploadSize; slot.hasTextureData = true;
        return true;
      }

      // 分支 1+2 都失败:标记为不支持,走 canvas 路径。
      this.texture2dDirectSupport = 'unsupported';
    }

    // 分支 3:OffscreenCanvas 中转。这是兜底路径。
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
    } catch { return false; }
    if (gl.getError() !== gl.NO_ERROR) return false;
    slot.backend = 'texture2d-canvas';
    slot.textureSize = uploadSize;
    slot.allocatedTextureSize = uploadSize;
    slot.hasTextureData = true;
    return true;
  }

  /**
   * 把所有走 array 后端的 slot 从 array 池中移除。
   * 用于 array 路径探测失败后的全局降级。
   */
  private releaseAllArraySlots(): void {
    for (const slot of this.slots.values()) {
      if (slot.backend === 'array') {
        slot.backend = null;
        slot.textureSize = null;
        slot.hasTextureData = false;
      }
      this.releasePoolLayer(slot);
    }
  }

  /**
   * 获取或创建 slot 独占的 2D 纹理(用于 fallback 路径)。
   * 纹理创建后会设置 LINEAR 过滤 + CLAMP_TO_EDGE 包裹,
   * 与 array pool 的参数一致,确保渲染一致性。
   */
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

  /** 删除 slot 独占的 2D 纹理,并重置 allocatedTextureSize。 */
  private destroySlotTexture(slot: RenderSlot): void {
    if (slot.texture && !this.contextLost) this.gl.deleteTexture(slot.texture);
    slot.texture = null;
    slot.allocatedTextureSize = null;
  }

  /**
   * 获取 OffscreenCanvas 2D 渲染上下文,用于 VideoFrame → canvas → GL 中转。
   *
   * stagingCanvas 随 uploadSize 大小自适应:
   *  - 首次调用:新建 OffscreenCanvas。
   *  - 后续调用:如果尺寸变了,重设 width/height;否则复用已有 canvas。
   * 这样可以避免每帧都创建/销毁 OffscreenCanvas,减少 GC 压力。
   */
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

  /** Drain 掉 GL 错误队列,用于在关键调用前清除"历史错误",避免误判。 */
  private clearGlErrors(): void { while (this.gl.getError() !== this.gl.NO_ERROR) { /* drain */ } }

  // -------------------------------------------------------------------------
  // 私有:GPU 资源初始化与销毁
  // -------------------------------------------------------------------------

  /**
   * 初始化全部 GPU 资源。
   *
   * 初始化顺序:
   *  1. 编译两个 shader program。
   *  2. 收集两个 program 的 uniform 句柄。
   *  3. 创建 VAO 和所有 buffer(position/uv/instance)。
   *  4. 创建两个 pool 的纹理数组(显存分配)。
   *  5. reset pool 层状态(全空闲)。
   *  6. 绑定 sampler uniform 到 TEXTURE0。
   *  7. 配置 GL 状态(关闭深度/背面剔除/混合,设置背景色)。
   *  8. 重置所有已有 slot 的 GPU 状态(防御:防止恢复上下文后残留脏数据)。
   *  9. 调用 rebalancePools 分配池。
   *
   * 注意事项:
   *  - pool.create() 失败时(texture=null)不会抛错,后续 rebalance 会自动走降级路径。
   *  - 这个方法会在构造时和 webglcontextrestored 时调用,必须幂等。
   */
  private initializeResources(): void {
    this.arrayProgram = this.buildProgram(MULTI_SLOT_FRAGMENT_SHADER); // 高性能路径：用 sampler2DArray + 实例属性 i_layer 一次 draw call 画所有路
    this.texture2dProgram = this.buildProgram(SINGLE_TEXTURE_FRAGMENT_SHADER); // 降级 使用sampler2D，每个 slot 一张 2D 纹理，每个 slot 一次 draw call
    this.arrayUniforms = this.collectUniforms(this.arrayProgram);
    this.texture2dUniforms = this.collectUniforms(this.texture2dProgram);
    this.vao = this.buildQuad();
    this.highPool.create(this.gl);
    this.wallPool.create(this.gl);
    this.highPool.reset();
    this.wallPool.reset();
    const gl = this.gl;
    // sampler uniform 绑定到 TEXTURE0。
    gl.useProgram(this.arrayProgram);
    gl.uniform1i(this.arrayUniforms.sampler, 0);
    gl.useProgram(this.texture2dProgram);
    gl.uniform1i(this.texture2dUniforms.sampler, 0);
    // 2D 视频墙不需要深度测试/背面剔除/混合。
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    // 深蓝灰背景色(0.02, 0.03, 0.05, 1)。
    gl.clearColor(0.02, 0.03, 0.05, 1);
    // 重置已有 slot 的 GPU 状态,防止恢复上下文后残留脏数据。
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

  /**
   * 编译一个 shader program(vertex + fragment)。
   *
   * vertex shader 只有一个(MULTI_SLOT_VERTEX_SHADER),两个 program 共用;
   * fragment shader 有两个,MULTI_SLOT_FRAGMENT_SHADER(array 用)和 SINGLE_TEXTURE_FRAGMENT_SHADER(2D 用)。
   *
   * attrib 位置硬编码(0~5),与 shader 源码中的 location 声明对应:
   *   layout(location=0) in vec2 a_pos;
   *   layout(location=1) in vec2 a_uv;
   *   layout(location=2) in vec2 i_offset;
   *   layout(location=3) in vec2 i_size;
   *   layout(location=4) in vec2 i_videoSize;
   *   layout(location=5) in float i_layer;
   */
  private buildProgram(fragmentSource: string): WebGLProgram {
    const gl = this.gl;
    const program = gl.createProgram(); // 创建着色程序
    if (!program) throw new Error('Failed to create WebGL program');
    const vertex = compileShader(gl, gl.VERTEX_SHADER, MULTI_SLOT_VERTEX_SHADER);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    // 绑定 attrib location,保证 shader 中声明的 layout(location=N) 和这里的数字对应。
    gl.bindAttribLocation(program, 0, 'a_pos');
    gl.bindAttribLocation(program, 1, 'a_uv');
    gl.bindAttribLocation(program, 2, 'i_offset');
    gl.bindAttribLocation(program, 3, 'i_size');
    gl.bindAttribLocation(program, 4, 'i_videoSize');
    gl.bindAttribLocation(program, 5, 'i_layer');
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    // link 后就可以删掉中间产物,节省 GPU 内存。
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Shader program link error: ' + gl.getProgramInfoLog(program));
    return program;
  }

  /** 收集 program 中全部 uniform 句柄并打包成 Uniforms 结构。 */
  private collectUniforms(program: WebGLProgram): Uniforms {
    return {
      canvasSize: requiredUniform(this.gl, program, 'u_canvasSize'),
      textureSize: requiredUniform(this.gl, program, 'u_textureSize'),
      sampler: requiredUniform(this.gl, program, 'u_sampler'),
      radius: requiredUniform(this.gl, program, 'u_radius'),
    };
  }

  /**
   * 构建全屏 quad 的 VAO,包含:
   *  - position buffer:4 个顶点的屏幕坐标 [-1,-1, 1,-1, -1,1, 1,1]。
   *  - uv buffer:4 个顶点的 UV 坐标,注意 v 是反的(原点在左上)。
   *  - instance buffer:每帧更新,存放 slot 的位置/尺寸/层号数据。
   *
   * instance 属性用 vertexAttribDivisor 标记为"每实例推进一次",
   * 这样一次 drawArraysInstanced 就能画完所有 slot。
   *
   * 所有 buffer 设为 STATIC_DRAW,因为顶点数据从不改变(只有 instance buffer 是 DYNAMIC_DRAW)。
   */
  private buildQuad(): WebGLVertexArrayObject {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    const positionBuffer = gl.createBuffer();
    const uvBuffer = gl.createBuffer();
    const instanceBuffer = gl.createBuffer();
    if (!vao || !positionBuffer || !uvBuffer || !instanceBuffer) throw new Error('Failed to allocate WebGL buffers');
    this.positionBuffer = positionBuffer; this.uvBuffer = uvBuffer; this.instanceBuffer = instanceBuffer;

    gl.bindVertexArray(vao);

    // Position buffer(TRIANGLE_STRIP 4 个顶点)。
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const position = requiredAttribute(gl, this.arrayProgram, 'a_pos');
    gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    // UV buffer(v=1 在下,这是为了配合 VideoFrame 的 top-down 坐标系)。
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 1, 1, 1, 0, 0, 1, 0]), gl.STATIC_DRAW);
    const uv = requiredAttribute(gl, this.arrayProgram, 'a_uv');
    gl.enableVertexAttribArray(uv); gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);

    // Instance buffer(DYNAMIC_DRAW,每帧更新)。
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
    const stride = INSTANCE_STRIDE * Float32Array.BYTES_PER_ELEMENT;
    this.configureInstanceAttribute(requiredAttribute(gl, this.arrayProgram, 'i_offset'), 2, stride, 0);
    this.configureInstanceAttribute(requiredAttribute(gl, this.arrayProgram, 'i_size'), 2, stride, 2 * Float32Array.BYTES_PER_ELEMENT);
    this.configureInstanceAttribute(requiredAttribute(gl, this.arrayProgram, 'i_videoSize'), 2, stride, 4 * Float32Array.BYTES_PER_ELEMENT);
    this.configureInstanceAttribute(requiredAttribute(gl, this.arrayProgram, 'i_layer'), 1, stride, 6 * Float32Array.BYTES_PER_ELEMENT);

    return vao;
  }

  /**
   * 配置一个 instance 属性。
   *
   * @param location  attribute 在 program 中的位置。
   * @param size      每顶点数据分量数(vec2=2, float=1)。
   * @param stride    整个 instance stride 字节数。
   * @param offset    在 stride 中的字节偏移。
   *
   * vertexAttribDivisor(1) 是 instanced 绘制的核心:
   * 告诉 GPU 每绘制 1 个图元(primitive)就推进一次这个属性值,
   * 而不是每个顶点都推进一次。
   */
  private configureInstanceAttribute(location: number, size: number, stride: number, offset: number): void {
    const gl = this.gl;
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
    gl.vertexAttribDivisor(location, 1);
  }

  /** 销毁全部 GPU 资源。调用时必须保证 context 未丢失。 */
  private deleteResources(): void {
    this.highPool.destroy(this.gl); this.wallPool.destroy(this.gl);
    this.gl.deleteBuffer(this.positionBuffer); this.gl.deleteBuffer(this.uvBuffer); this.gl.deleteBuffer(this.instanceBuffer);
    this.gl.deleteVertexArray(this.vao); this.gl.deleteProgram(this.arrayProgram); this.gl.deleteProgram(this.texture2dProgram);
  }

  // -------------------------------------------------------------------------
  // 私有:WebGL 上下文丢失/恢复处理
  // -------------------------------------------------------------------------

  /**
   * context lost 事件处理。
   *
   * 必须调用 event.preventDefault() —— 否则某些浏览器会在 lost 后禁止自动恢复,
   * 用户必须刷新页面才能重建 context。
   *
   * 丢失后设置 contextLost=true,这样:
   *  - requestRender 不会投递 RAF。
   *  - render() 会在开头直接返回。
   *  - uploadFrame() 会把 pendingFrame 保留,等恢复后重传。
   */
  private onContextLost = (event: Event): void => { event.preventDefault(); this.contextLost = true; this.renderPending = false; };

  /**
   * context restored 事件处理。
   *
   * 恢复后:
   *  1. 重置 contextLost 标志。
   *  2. 重新 initializeResources(重建所有 GPU 资源)。
   *  3. 触发 requestRender —— 此时所有 slot 的 lastFrame 还在,
   *     会走 uploadRetainedFrame 兜底路径把画面重建出来。
   */
  private onContextRestored = (): void => { if (!this.disposed) { this.contextLost = false; this.initializeResources(); this.requestRender(); } };

  /**
   * 注册 canvas 的 webglcontextlost/restored 事件监听。
   *
   * canvas 类型不一定是 EventTarget(如 OffscreenCanvas 在某些环境),
   * 所以用 `?.` 可选调用,+ `as unknown as Partial<EventTarget>` 做类型擦黑板。
   */
  private addContextListeners(): void {
    const target = this.canvas as unknown as Partial<EventTarget>;
    target.addEventListener?.('webglcontextlost', this.onContextLost, false);
    target.addEventListener?.('webglcontextrestored', this.onContextRestored, false);
  }

  /** 注销上下文事件监听。 */
  private removeContextListeners(): void {
    const target = this.canvas as unknown as Partial<EventTarget>;
    target.removeEventListener?.('webglcontextlost', this.onContextLost);
    target.removeEventListener?.('webglcontextrestored', this.onContextRestored);
  }
}

// -----------------------------------------------------------------------------
// 工具函数 —— 与 MultiSlotRenderer 实例无关,纯函数,方便测试和复用。
// -----------------------------------------------------------------------------

/**
 * 把理想 pool 尺寸 clamp 到 GPU 支持的最大纹理尺寸内。
 * 某些低端设备(如老旧平板)的 MAX_TEXTURE_SIZE 可能只有 2048 或 4096,
 * 直接分配 2560×1440 会导致 texImage3D 失败。
 */
function clampPoolSize(size: Size, maxTextureSize: number): Size {
  return { width: Math.max(1, Math.min(size.width, maxTextureSize)), height: Math.max(1, Math.min(size.height, maxTextureSize)) };
}

/**
 * 计算一帧上传到 GPU 时的实际分辨率。
 *
 * 逻辑:
 *  1. 先找上传尺寸上限:优先用当前 pool 的物理尺寸,没有 pool 时用 fallback 尺寸 clamp 到 GPU 上限。
 *  2. 如果源分辨率在上限内 → 直接返回源尺寸(不缩放)。
 *  3. 否则按比例缩放到不超过上限。
 *
 * 关键点:用的是 slot.pool?.size 而不是只看 requestedProfile —— 因为自动升档后
 * 实际已经在 high pool 里了,这时候上传上限应该用 high pool 尺寸。
 */
function getUploadSize(slot: RenderSlot, sourceSize: Size, maxTextureSize: number): Size {
  const fallbackSize = slot.requestedProfile === 'high' ? HIGH_POOL_SIZE : WALL_POOL_SIZE;
  const limit = slot.pool?.size ?? clampPoolSize(fallbackSize, maxTextureSize);
  const maxWidth = Math.min(limit.width, maxTextureSize);
  const maxHeight = Math.min(limit.height, maxTextureSize);
  if (sourceSize.width <= maxWidth && sourceSize.height <= maxHeight) return sourceSize;
  // 按比例缩放,保证宽高比不变。
  const scale = Math.min(maxWidth / sourceSize.width, maxHeight / sourceSize.height);
  return {
    width: Math.max(1, Math.floor(sourceSize.width * scale)),
    height: Math.max(1, Math.floor(sourceSize.height * scale)),
  };
}

/** 判断两个尺寸是否相等。current=null 也返回 false。 */
function sameSize(current: Size | null, next: Size): boolean { return current?.width === next.width && current.height === next.height; }

/**
 * 获取设备像素比。兼容 SSR/测试环境(undefined → 1)。
 * 注意:window.devicePixelRatio 在某些浏览器会返回小数(如 1.5),
 * 但 DPR 上限已经在 resize() 里 clamp 到 [1,2]。
 */
function getDevicePixelRatio(): number {
  const global = globalThis as typeof globalThis & { devicePixelRatio?: number };
  return typeof global.devicePixelRatio === 'number' ? global.devicePixelRatio : 1;
}

/**
 * 调度下一帧渲染。
 *
 * 优先使用 requestAnimationFrame(浏览器垂直同步)。
 * 回退到 setTimeout(0):用于 SSR 环境(Node.js)或测试场景。
 *
 * @returns RAF handle 或 setTimeout handle,用于 potential cancel(当前代码未使用 cancel)。
 */
function scheduleFrame(callback: FrameRequestCallback): number {
  if (typeof globalThis.requestAnimationFrame === 'function') return globalThis.requestAnimationFrame(callback);
  return globalThis.setTimeout(() => callback(performance.now()), 0) as unknown as number;
}

/** 从 VideoFrame 读取显示尺寸(displayWidth/displayHeight),兜底为至少 1×1 像素。 */
function getFrameDisplaySize(frame: VideoFrame): Size { return { width: Math.max(1, frame.displayWidth), height: Math.max(1, frame.displayHeight) }; }

/**
 * 根据 fitMode 计算视频在目标矩形内的实际绘制位置和尺寸。
 *
 * @param rect     目标 slot 矩形(CSS 像素)。
 * @param video    视频源尺寸(物理像素)。
 * @param dpr      设备像素比,用于把 rect 从 CSS 像素换算到物理像素。
 * @param mode     适应模式。
 * @returns        目标矩形在物理像素坐标系中的位置和尺寸(不含 slotId/visible 字段)。
 *
 * 实现细节:
 *  - stretch:直接覆盖整个 rect,无视宽高比。
 *  - contain/cover:MinScale 居中,留黑边/裁剪(当前 contain 和 cover 行为相同,
 *    因为没有区分两种模式,如有需要可以扩展)。
 */
function fitRect(rect: SlotRect, video: Size, dpr: number, mode: VideoFitMode): Omit<SlotRect, 'slotId' | 'visible'> {
  const slotWidth = rect.width * dpr;
  const slotHeight = rect.height * dpr;
  if (mode === 'stretch') return { x: rect.x * dpr, y: rect.y * dpr, width: slotWidth, height: slotHeight };
  // MinScale:保证视频完整显示,可能留黑边。
  const scale = Math.min(slotWidth / video.width, slotHeight / video.height);
  const width = video.width * scale;
  const height = video.height * scale;
  return { x: rect.x * dpr + (slotWidth - width) / 2, y: rect.y * dpr + (slotHeight - height) / 2, width, height };
}

/** 编译单个 WebGL shader。失败时抛带 shader 源码的错误信息。 */
function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Failed to create shader');
  gl.shaderSource(shader, source); gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader); gl.deleteShader(shader); throw new Error('Shader compile error: ' + info);
  }
  return shader;
}

/** 获取并验证 attribute 位置。location < 0 表示 shader 里没有这个 attribute。 */
function requiredAttribute(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): number {
  const location = gl.getAttribLocation(program, name);
  if (location < 0) throw new Error('Attribute not found: ' + name);
  return location;
}

/** 获取并验证 uniform 位置。null 表示 shader 里没有这个 uniform。 */
function requiredUniform(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation {
  const location = gl.getUniformLocation(program, name);
  if (!location) throw new Error('Uniform not found: ' + name);
  return location;
}
