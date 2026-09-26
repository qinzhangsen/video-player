// 兼容聚合入口；新调用方应优先使用 /flv、/ts、/remux 或 /mpegts 子入口。
export * from './flv.js';
export * from './ts.js';
export * from './remux.js';
export * from './mpegts.js';
