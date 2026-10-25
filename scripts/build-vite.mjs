import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import path from 'node:path';
import process from 'node:process';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const viteCli = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const env = { ...process.env };

if (process.platform === 'win32') {
  // A low-integrity workspace can launch esbuild at low integrity. Keep its
  // temporary output inside the workspace instead of the medium-integrity %TEMP%.
  const buildTemp = path.join(projectRoot, 'node_modules', '.cache', 'hq-video-build');
  mkdirSync(buildTemp, { recursive: true });
  env.TEMP = buildTemp;
  env.TMP = buildTemp;
}

const result = spawnSync(process.execPath, [viteCli, 'build', ...process.argv.slice(2)], {
  cwd: projectRoot,
  env,
  stdio: 'inherit',
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
