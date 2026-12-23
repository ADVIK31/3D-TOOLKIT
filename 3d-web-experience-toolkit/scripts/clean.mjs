import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
for (const p of ['core', 'server', 'cli', 'adapters']) rmSync(join(root, 'packages', p, 'dist'), { recursive: true, force: true });
rmSync(join(root, 'tests', 'dist'), { recursive: true, force: true });
for (const p of ['core', 'server', 'cli', 'adapters']) rmSync(join(root, 'packages', p, 'tsconfig.tsbuildinfo'), { force: true });
rmSync(join(root, 'tests', 'tsconfig.tsbuildinfo'), { force: true });
console.log('cleaned');
