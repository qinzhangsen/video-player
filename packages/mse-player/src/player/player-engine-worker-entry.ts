import PlayerEngineWorker from './player-engine-worker.js';
import type { WorkerScope } from './player-engine-worker.js';

// Vite 使用 DOM lib 编译 Worker 入口，运行时的 self 实际为 DedicatedWorkerGlobalScope。
PlayerEngineWorker(self as typeof self & WorkerScope);
