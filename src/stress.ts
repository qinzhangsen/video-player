import { createMultiSlotRenderSurface } from './renderer/MultiSlotRenderSurface';
import type { SlotRect } from './core/wall-types';
import './ui/styles/stress.css';

const canvas = document.getElementById('stress-canvas') as HTMLCanvasElement;
const slotCountSelect = document.getElementById('slot-count') as HTMLSelectElement;
const fpsSelect = document.getElementById('fps') as HTMLSelectElement;
const frameSizeSelect = document.getElementById('frame-size') as HTMLSelectElement;
const startButton = document.getElementById('start') as HTMLButtonElement;
const stopButton = document.getElementById('stop') as HTMLButtonElement;
const loseContextButton = document.getElementById('lose-context') as HTMLButtonElement;
const metricsElement = document.getElementById('metrics') as HTMLPreElement;

const renderer = createMultiSlotRenderSurface(canvas, 'contain');
const sourceCanvas = document.createElement('canvas');
const sourceContext = sourceCanvas.getContext('2d');
if (!sourceContext) throw new Error('2D canvas is not supported');

let running = false;
let animationFrame = 0;
let lastTickAt = 0;
let lastMetricAt = performance.now();
let framesSubmitted = 0;
let framesReplaced = 0;
let ticks = 0;
let totalTickMs = 0;
let slotLastSubmitted = new Map<string, number>();

function slotCount(): number {
  return Number(slotCountSelect.value);
}

function targetFps(): number {
  return Number(fpsSelect.value);
}

function frameSize(index = 0): { width: number; height: number } {
  if (frameSizeSelect.value === 'mixed') return index < 5 ? { width: 2560, height: 1440 } : { width: 1280, height: 720 };
  const [width = 320, height = 180] = frameSizeSelect.value.split('x').map(Number);
  return { width, height };
}

function buildLayout(count: number): Map<string, SlotRect> {
  const columns = count === 16 ? 4 : count === 25 ? 5 : 8;
  const rows = Math.ceil(count / columns);
  const gap = 4;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const cellWidth = (width - gap * (columns - 1)) / columns;
  const cellHeight = (height - gap * (rows - 1)) / rows;
  const layout = new Map<string, SlotRect>();
  for (let index = 0; index < count; index += 1) {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const slotId = `stress-${index + 1}`;
    layout.set(slotId, {
      slotId,
      x: column * (cellWidth + gap),
      y: row * (cellHeight + gap),
      width: cellWidth,
      height: cellHeight,
      visible: true,
    });
  }
  return layout;
}

function resize(): void {
  const rect = canvas.getBoundingClientRect();
  renderer.resize({ width: Math.max(rect.width, 1), height: Math.max(rect.height, 1) });
  renderer.setLayout(buildLayout(slotCount()));
}

function drawSource(index: number, now: number): void {
  const { width, height } = frameSize(index);
  if (sourceCanvas.width !== width || sourceCanvas.height !== height) {
    sourceCanvas.width = width;
    sourceCanvas.height = height;
  }
  const hue = (index * 37 + Math.floor(now / 100)) % 360;
  sourceContext.fillStyle = `hsl(${hue} 55% 28%)`;
  sourceContext.fillRect(0, 0, width, height);
  sourceContext.fillStyle = '#f2f6fb';
  sourceContext.font = `${Math.max(12, Math.floor(height / 7))}px sans-serif`;
  sourceContext.fillText(`CH ${index + 1}`, 12, Math.max(24, Math.floor(height / 3)));
  sourceContext.fillStyle = '#9ed8ff';
  sourceContext.fillText(`${Math.round(now)} ms`, 12, Math.max(44, Math.floor(height / 2)));
}

function submitFrames(now: number): void {
  const interval = 1000 / Math.max(targetFps(), 1);
  const count = slotCount();
  for (let index = 0; index < count; index += 1) {
    const slotId = `stress-${index + 1}`;
    renderer.setSlotRenderPolicy(slotId, { profile: index < 5 ? 'high' : 'wall', priority: index < 5 ? 100 - index : 0 });
    const previous = slotLastSubmitted.get(slotId) ?? -Infinity;
    if (now - previous < interval) continue;
    if (previous > -Infinity && now - previous > interval * 1.5) framesReplaced += 1;
    drawSource(index, now);
    const frame = new VideoFrame(sourceCanvas, { timestamp: Math.round(now * 1000) });
    renderer.submitFrame(slotId, frame);
    slotLastSubmitted.set(slotId, now);
    framesSubmitted += 1;
  }
}

function updateMetrics(now: number): void {
  if (now - lastMetricAt < 500) return;
  const elapsed = Math.max((now - lastMetricAt) / 1000, 0.001);
  const tickFps = ticks / elapsed;
  const averageTickMs = ticks > 0 ? totalTickMs / ticks : 0;
  metricsElement.textContent = [
    `状态: ${running ? 'running' : 'stopped'}`,
    `renderer: ${renderer.backend}  slots: ${slotCount()}  target: ${targetFps()} fps  canvas: ${canvas.width} x ${canvas.height}`,
    `submitted: ${framesSubmitted}  replaced-before-upload: ${framesReplaced}`,
    `driver tick: ${tickFps.toFixed(1)} fps  average JS tick: ${averageTickMs.toFixed(2)} ms`,
    `performance.memory: ${formatMemory()}`,
  ].join('\n');
  ticks = 0;
  totalTickMs = 0;
  lastMetricAt = now;
}

function formatMemory(): string {
  const memory = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  if (!memory) return 'unavailable';
  return `${(memory.usedJSHeapSize / 1048576).toFixed(1)} / ${(memory.jsHeapSizeLimit / 1048576).toFixed(0)} MB`;
}

function tick(now: number): void {
  if (!running) return;
  const start = performance.now();
  if (lastTickAt === 0 || now - lastTickAt >= 8) {
    submitFrames(now);
    lastTickAt = now;
  }
  ticks += 1;
  totalTickMs += performance.now() - start;
  updateMetrics(now);
  animationFrame = requestAnimationFrame(tick);
}

function start(): void {
  if (running) return;
  resize();
  running = true;
  lastTickAt = 0;
  lastMetricAt = performance.now();
  framesSubmitted = 0;
  framesReplaced = 0;
  slotLastSubmitted = new Map();
  startButton.disabled = true;
  stopButton.disabled = false;
  animationFrame = requestAnimationFrame(tick);
}

function stop(): void {
  if (!running) return;
  running = false;
  cancelAnimationFrame(animationFrame);
  startButton.disabled = false;
  stopButton.disabled = true;
  updateMetrics(performance.now());
}

startButton.addEventListener('click', start);
stopButton.addEventListener('click', stop);
slotCountSelect.addEventListener('change', resize);
frameSizeSelect.addEventListener('change', resize);
window.addEventListener('resize', resize);
loseContextButton.addEventListener('click', () => {
  if (!renderer.loseContextForTesting()) {
    metricsElement.textContent = '当前浏览器未暴露 WEBGL_lose_context 扩展';
    return;
  }
  metricsElement.textContent = '已请求模拟 Context 丢失，约 1.5 秒后恢复。';
});

resize();
metricsElement.textContent = '状态: stopped\n点击“开始”启动压力测试。';
