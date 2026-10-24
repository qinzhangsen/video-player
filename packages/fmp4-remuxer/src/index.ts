// 兼容聚合入口；新调用方优先使用 /flv、/remux，/mpegts 仅保留旧适配器入口。
export * from './flv.js';
export * from './remux.js';
export * from './mpegts.js';
