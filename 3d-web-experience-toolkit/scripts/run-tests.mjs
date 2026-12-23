// Portable test runner: finds compiled test files under tests/dist/<suite> and runs them with `node --test`.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const suite = process.argv[2];
const suites = suite ? [suite] : ['unit', 'integration', 'e2e'];

function walk(dir) {
  const out = [];
  let entries = [];
  try { entries = readdirSync(dir); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.test.js')) out.push(p);
  }
  return out;
}

const files = suites.flatMap((s) => walk(join(root, 'tests', 'dist', s))).sort();
if (files.length === 0) {
  console.error('No compiled tests found. Run `npm run build` first.');
  process.exit(1);
}
const res = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-concurrency=1', ...files], { stdio: 'inherit', cwd: root });
process.exit(res.status ?? 1);
