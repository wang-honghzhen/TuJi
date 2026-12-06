import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = await mkdtemp(path.join(os.tmpdir(), 'tuji-canvas-test-'));
try {
  const options = {
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    packages: 'external',
    alias: { '@': path.join(root, 'src') },
  };
  for (const [name, entry] of [
    ['canvas.test', 'scripts/canvas-agent.test.ts'],
    ['table-query-worker', 'src/ai/server/tableQueryWorker.ts'],
    ['layout-worker', 'src/ai/server/layoutWorker.ts'],
  ])
    await build({ ...options, entryPoints: [entry], outfile: path.join(directory, name + '.cjs') });
  const test = spawnSync(process.execPath, ['--test', path.join(directory, 'canvas.test.cjs')], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NODE_PATH: path.join(root, 'node_modules') },
  });
  if (test.error) throw test.error;
  process.exitCode = test.status ?? 1;
} finally {
  if (
    path.dirname(directory) === path.resolve(os.tmpdir()) &&
    path.basename(directory).startsWith('tuji-canvas-test-')
  )
    await rm(directory, { recursive: true, force: true });
}
