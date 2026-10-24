import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { build } from 'vite';

const aggregateEntry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const flvEntry = fileURLToPath(new URL('../dist/flv.js', import.meta.url));

async function bundleFlvConsumer(entry) {
  const virtualEntry = '\0flv-consumer';
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [{
      name: 'flv-consumer-entry',
      resolveId(id) {
        return id === 'virtual:flv-consumer' ? virtualEntry : null;
      },
      load(id) {
        if (id !== virtualEntry) return null;
        const modulePath = JSON.stringify(entry.replaceAll('\\', '/'));
        return `import { FlvDemuxer } from ${modulePath}; globalThis.__FlvDemuxer = FlvDemuxer;`;
      },
    }],
    build: {
      target: 'es2022',
      minify: false,
      write: false,
      rollupOptions: { input: 'virtual:flv-consumer' },
    },
  });

  const outputs = Array.isArray(result) ? result : [result];
  return outputs.flatMap((output) => output.output)
    .filter((item) => item.type === 'chunk')
    .map((item) => item.code)
    .join('\n');
}

for (const [name, entry] of [['aggregate', aggregateEntry], ['flv subpath', flvEntry]]) {
  test(`Vite tree-shakes TS and mpegts adapters from the ${name} FLV bundle`, async () => {
    const code = await bundleFlvConsumer(entry);

    assert.match(code, /class FlvDemuxer/);
    assert.doesNotMatch(code, /class TSDemuxer/);
    assert.doesNotMatch(code, /SCTE35/);
    assert.doesNotMatch(code, /MpegtsTsDemuxerAdapter/);
  });
}

test('package entry does not emit an MPEG-TS subpath or parser', async () => {
  const dist = new URL('../dist/', import.meta.url);
  const outputFiles = await readdir(dist);
  assert.equal(outputFiles.some((name) => /^ts\.(?:js|d\.ts)/.test(name)), false);
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.hasOwn(packageJson.exports, './ts'), false);
  const code = await readFile(aggregateEntry, 'utf8');
  assert.doesNotMatch(code, /TsDemuxer|MpegtsTsDemuxerAdapter|SCTE35/);
});
