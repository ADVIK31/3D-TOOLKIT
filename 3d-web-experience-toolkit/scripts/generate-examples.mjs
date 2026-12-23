// Writes real request/response pairs to examples/ by running the tools on a throwaway sample project.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, silentLogger } from '../packages/core/dist/index.js';
import { createRunner } from '../packages/server/dist/index.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), '3dx-example-')));
writeFileSync(join(root, 'page.html'), '<!doctype html><html lang="en"><head><title>Sample</title><style>body{background:#101820;color:#f2f2f2;font-family:sans-serif}a{color:#ff8800}</style></head><body><h1>Sample</h1><a href="#">Explore</a></body></html>');
const runner = createRunner(createConfig({ roots: [root] }), silentLogger);

const examples = {
  reference_analyzer: { htmlPath: 'page.html' },
  scene_architect: { sceneSpec: { background: '#101820', camera: { position: [0, 2, 6] }, lights: [{ type: 'ambient', intensity: 0.5 }], objects: [{ type: 'box', material: 'metal', color: 'orange' }] } },
  material_lighting_assistant: { prompt: 'metallic orange sphere at sunset' },
  animation_architect: { targets: [{ id: 'box', type: 'three' }], actions: [{ targetId: 'box', property: 'rotation.x', duration: 2, ease: 'power2.inOut' }] },
  design_intelligence: { observedColors: ['#ff0000', '#ff1111', '#00ff00'], observedFonts: ['Inter 16px', 'Inter 32px'] },
  responsive_3d_adapter: { sceneSpec: { objects: [{ type: 'particles', id: 'dust', count: 5000 }] }, screenshots: [], viewports: [{ width: 1280, height: 800 }, { width: 390, height: 844 }] },
  error_diagnostic: { errorMessage: 'THREE.BufferGeometry.computeBoundingSphere(): Computed radius is NaN.', stackTrace: '' },
};

const dir = new URL('../examples/', import.meta.url);
mkdirSync(dir, { recursive: true });
const short = (_k, v) => (typeof v === 'string' && v.startsWith('data:') && v.length > 80 ? `${v.slice(0, 40)}…[abbreviated]` : v);
for (const [name, input] of Object.entries(examples)) {
  const res = await runner.invoke(name, { ...input, projectRoot: root });
  if (!res.ok) throw new Error(`${name}: ${res.error.message}`);
  writeFileSync(new URL(`${name}.input.json`, dir), JSON.stringify({ ...input, projectRoot: '.' }, null, 2) + '\n');
  writeFileSync(new URL(`${name}.output.json`, dir), JSON.stringify(res.output, short, 2) + '\n');
}
rmSync(root, { recursive: true, force: true });
console.log(`wrote ${Object.keys(examples).length} example pairs`);
