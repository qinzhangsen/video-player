import type { DecoderAssetOptions } from '../shared/protocol';

/** decoder.js 对应的 Emscripten 模块最小接口。 */
export interface JessibucaWasmModule {
  HEAPU8: Uint8Array;
  VideoDecoder: new (callback: unknown) => {
    decode: (data: ArrayBuffer, timestamp: number) => void;
    clear?: () => void;
    delete?: () => void;
  };
  AudioDecoder?: new (callback: unknown) => {
    decode: (data: ArrayBuffer, timestamp: number) => void;
    clear?: () => void;
    delete?: () => void;
    sample_rate?: number;
  };
}

type WasmFactory = (options: {
  locateFile: (file: string) => string;
  print?: (message: string) => void;
  printErr?: (message: string) => void;
}) => Promise<JessibucaWasmModule>;

type WasmModuleNamespace = { default?: WasmFactory };

// Vite 开发模式会把源码里的 import(blobUrl) 包装成 /@vite/client 的 injectQuery。
// Worker 随后会加载只适用于 Window 的错误浮层并因 document 不存在而崩溃。
// Emscripten 生成物本身依赖动态函数，这里显式调用浏览器原生 import()，阻止 Vite 改写。
const importNativeModule = new Function(
  'url',
  'return import(url)',
) as (url: string) => Promise<WasmModuleNamespace>;

/** 在 Worker 内运行时加载 Emscripten ESM 工厂。 */
export async function loadJessibucaWasm(assets?: DecoderAssetOptions): Promise<JessibucaWasmModule> {
  const decoderUrl = resolveAssetUrl(assets?.decoderUrl ?? '/decoder.js');
  const response = await fetch(decoderUrl, { credentials: 'same-origin' });
  if (!response.ok) throw new Error(`Failed to load ${decoderUrl} (${response.status})`);
  const source = await response.text();
  const blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  let imported: WasmModuleNamespace;
  try {
    imported = await importNativeModule(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
  if (typeof imported.default !== 'function') {
    throw new Error('Invalid /decoder.js: expected an ESM Emscripten factory');
  }
  return imported.default({
    locateFile: (file) => assets?.wasmUrl
      ? resolveAssetUrl(assets.wasmUrl)
      : (assets?.decoderUrl
        ? new URL(file, resolveAssetUrl(assets.decoderUrl)).href
        : new URL(`/${file}`, self.location.origin).href),
    print: (message) => console.debug('[wasm]', message),
    printErr: (message) => console.warn('[wasm]', message),
  });
}

function resolveAssetUrl(value: string): string {
  try {
    return new URL(value).href;
  } catch {
    return new URL(value, self.location.origin).href;
  }
}
