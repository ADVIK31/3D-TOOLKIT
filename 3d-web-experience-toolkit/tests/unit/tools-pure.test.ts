import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { parseColor, rgbToHsl } from '@3dx/core';
import { call, expectError, runnerFor, tmpProject } from '../helpers/index.js';

const ts = createRequire(import.meta.url)('typescript');

function syntaxErrors(code: string): string[] {
  const r = ts.transpileModule(code, { fileName: 'x.tsx', reportDiagnostics: true, compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  return (r.diagnostics ?? []).map((d: any) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
}

const root = tmpProject();
const runner = runnerFor(root);

describe('material_lighting_assistant', () => {
  it('suggests a reddish standard material for "red"', async () => {
    const out = await call(runner, 'material_lighting_assistant', { prompt: 'red', projectRoot: root });
    const m = /<meshStandardMaterial color="(#[0-9a-f]{6})"/.exec(out.materials[0].threeCode)!;
    const h = rgbToHsl(parseColor(m[1]!)!).h;
    assert.ok(h < 20 || h > 340, `hue ${h}`);
    assert.equal(out.inferred, true);
  });
  it('handles metal, mood, hints and unclear prompts', async () => {
    const a = await call(runner, 'material_lighting_assistant', { prompt: 'metallic orange sphere at sunset', projectRoot: root });
    assert.match(a.materials[0].threeCode, /metalness=\{1\}/);
    assert.match(a.environment, /sunset/);
    const b = await call(runner, 'material_lighting_assistant', { prompt: 'zzz', colorHints: ['"/><img onerror=x>'], projectRoot: root });
    assert.equal(b.materials.length, 1);
    assert.doesNotMatch(JSON.stringify(b.materials), /onerror/);
    assert.ok(b.notes.some((n: string) => /neutral default/.test(n)));
    for (const code of [...a.lights, a.environment, a.materials[0].threeCode]) assert.deepEqual(syntaxErrors(`const x = ${code};`), []);
  });
});

describe('design_intelligence', () => {
  it('groups near-identical colours and flags them', async () => {
    const out = await call(runner, 'design_intelligence', { observedColors: ['#ff0000', '#ff1111', '#00ff00'], projectRoot: root });
    assert.equal(out.colorRoles.primary, '#ff0000');
    assert.equal(out.colorRoles.secondary, '#00ff00');
    assert.ok(out.consistencyWarnings.some((w: string) => w.includes('#ff1111')));
  });
  it('derives a type scale and reports empty input', async () => {
    const out = await call(runner, 'design_intelligence', { observedColors: ['#000', '#010101', '#fff'], observedFonts: ['Inter 16px', 'Inter 20px', 'Inter 25px'], projectRoot: root });
    assert.equal(out.typeScale.ratio, 1.25);
    assert.ok(out.consistencyWarnings.some((w: string) => w.includes('#010101')));
    const empty = await call(runner, 'design_intelligence', { observedColors: [], projectRoot: root });
    assert.deepEqual(empty.colorRoles, {});
    assert.equal(empty.consistencyWarnings.length, 1);
  });
});

describe('animation_architect', () => {
  it('emits rotate for a simple target and enforces one owner', async () => {
    const out = await call(runner, 'animation_architect', {
      targets: [{ id: 'box', type: 'css', selector: '#box' }],
      actions: [
        { targetId: 'box', property: 'rotate', to: '90deg' },
        { targetId: 'box', property: 'rotate', to: '45deg', library: 'gsap' },
        { targetId: 'box', property: 'x', to: 10, library: 'gsap' },
      ],
      projectRoot: root,
    });
    assert.match(out.motionSnippets.join('\n'), /rotate/);
    assert.equal(out.gsapSnippets.length, 0);
    assert.equal(out.warnings.filter((w: string) => w.startsWith('Conflict')).length, 2);
    assert.match(out.motionSnippets[0], /prefers-reduced-motion/);
  });

  it('generates syntactically valid code for every type/trigger/library combination', async () => {
    let checked = 0;
    for (const type of ['css', 'three', 'motion']) {
      for (const trigger of ['load', 'hover', 'click', 'scroll', 'timeline']) {
        for (const library of ['motion', 'gsap']) {
          for (const reducedMotion of ['respect', 'ignore']) {
            const property = type === 'three' ? 'rotation.x' : 'opacity';
            const out = await call(runner, 'animation_architect', {
              targets: [{ id: 'my-item', type, selector: '.item' }],
              actions: [{ targetId: 'my-item', property, from: 0, to: 1, trigger, library, repeat: -1, yoyo: true, delay: 1, ease: 'power2.inOut' }],
              reducedMotion,
              projectRoot: root,
            });
            const snippets = [...out.motionSnippets, ...out.gsapSnippets];
            assert.ok(snippets.length > 0, `${type}/${trigger}/${library} produced nothing`);
            for (const s of snippets) {
              assert.deepEqual(syntaxErrors(s), [], `${type}/${trigger}/${library}\n${s}`);
              if (reducedMotion === 'ignore') assert.doesNotMatch(s, /reduceMotion/, s);
              else assert.match(s, /reduceMotion/, s);
              checked++;
            }
          }
        }
      }
    }
    assert.ok(checked >= 60);
  });

  it('rejects hostile selectors', async () => {
    await expectError(runner, 'animation_architect', { targets: [{ id: 'a', type: 'css', selector: 'a{};alert(1)' }], projectRoot: root }, 'INVALID_INPUT');
  });
});

describe('error_diagnostic', () => {
  const proj = tmpProject({ 'src/Scene.tsx': 'line1\nline2\nconst x = ref.current.rotation;\nline4\n' });
  const r = runnerFor(proj);
  it('classifies, shows a snippet from the project and suggests a fix', async () => {
    const out = await call(r, 'error_diagnostic', {
      errorMessage: "TypeError: Cannot read properties of null (reading 'rotation')",
      stackTrace: 'TypeError: x\n    at Scene (http://localhost:5173/src/Scene.tsx?t=1:3:11)\n    at x (node_modules/react/index.js:1:1)',
      projectRoot: proj,
    });
    assert.equal(out.matchedRule, 'null-transform');
    assert.match(out.context, /> 3 \| const x = ref\.current\.rotation;/);
  });
  it('covers WebGL, unknown errors, secrets and path escapes', async () => {
    const nan = await call(r, 'error_diagnostic', { errorMessage: 'THREE.BufferGeometry.computeBoundingSphere(): Computed radius is NaN.', stackTrace: '', projectRoot: proj });
    assert.equal(nan.errorClass, 'ThreeJS WebGL');
    const unknown = await call(r, 'error_diagnostic', { errorMessage: 'zorp token=abcdef123456', stackTrace: 'at f (../../../../etc/passwd:1:1)', projectRoot: proj });
    assert.equal(unknown.errorClass, 'Unclassified');
    assert.match(unknown.suggestedFix, /Could not classify/);
    assert.doesNotMatch(JSON.stringify(unknown), /abcdef123456|root:/);
  });
});

describe('scene_architect', () => {
  const spec = { camera: { position: [0, 1, 4], lookAt: [0, 0, 0] }, lights: [{ type: 'ambient' }], objects: [{ type: 'box', material: 'metal', color: 'orange' }] };

  it('generates code for a minimal spec without writing by default', async () => {
    const out = await call(runner, 'scene_architect', { sceneSpec: spec, projectRoot: root });
    assert.deepEqual(out.jsxFiles, ['scene/Scene.tsx']);
    assert.equal(out.written, false);
    assert.equal(out.validation.ok, true);
    assert.equal(fs.existsSync(path.join(root, 'scene')), false);
    assert.match(out.files[0].content, /<Canvas camera=/);
    assert.match(out.files[0].content, /metalness=\{1\}/);
  });

  it('supports every object type, escapes hostile strings and stays valid', async () => {
    const out = await call(runner, 'scene_architect', {
      sceneSpec: {
        name: 'x"; process.exit() //',
        background: '"}/><script>',
        controls: 'none',
        environment: 'studio',
        shadows: true,
        fog: { color: '#000', near: 1, far: 10 },
        camera: { type: 'orthographic', lookAt: [1, 0, 0] },
        lights: ['ambient', 'directional', 'point', 'spot', 'hemisphere'].map((type) => ({ type, castShadow: true, color: 'white' })),
        objects: [
          ...['box', 'sphere', 'plane', 'cylinder', 'cone', 'torus'].map((type) => ({ type, material: 'glass', size: 2, scale: 2, rotation: [0, 1, 0] })),
          { type: 'model', model: '/m/a"}{evil().glb' },
          { type: 'particles', count: 500 },
          { type: 'box', id: '*/ evil', material: { type: 'emissive', color: 'red', opacity: 0.5 } },
        ],
      },
      projectRoot: root,
    });
    const code: string = out.files[0].content;
    assert.deepEqual(syntaxErrors(code), [], code);
    assert.equal(out.validation.ok, true, JSON.stringify(out.validation));
    assert.doesNotMatch(code, /<script>|process\.exit\(\)/);
    assert.match(code, /url=\{"\/m\/a\\"}\{evil\(\)\.glb"\}/);
    assert.ok(out.warnings.some((w: string) => /background/.test(w)));
  });

  it('writes when enabled and refuses to clobber unless asked', async () => {
    const proj = tmpProject();
    const w = runnerFor(proj, { writeOutputs: true });
    assert.equal((await call(w, 'scene_architect', { sceneSpec: spec, projectRoot: proj })).written, true);
    fs.writeFileSync(path.join(proj, 'scene/Scene.tsx'), 'mine');
    const again = await call(w, 'scene_architect', { sceneSpec: spec, projectRoot: proj });
    assert.equal(again.written, false);
    assert.equal(fs.readFileSync(path.join(proj, 'scene/Scene.tsx'), 'utf8'), 'mine');
    await call(w, 'scene_architect', { sceneSpec: spec, projectRoot: proj, overwrite: true });
    assert.equal(fs.readFileSync(path.join(proj, 'scene/Scene.tsx.bak'), 'utf8'), 'mine');
    await expectError(w, 'scene_architect', { sceneSpec: spec, projectRoot: proj, outputDir: '../out' }, 'PATH_FORBIDDEN');
    await expectError(w, 'scene_architect', { sceneSpec: { objects: [{ type: 'teapot' }] }, projectRoot: proj }, 'INVALID_INPUT');
  });

  it('runs a full type-check when the libraries resolve (stub typings, not the real R3F types)', async () => {
    const stub = (name: string, dts: string): Record<string, string> => ({
      [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: '0.0.0', types: 'index.d.ts' }),
      [`node_modules/${name}/index.d.ts`]: dts,
    });
    const proj = tmpProject({
      ...stub('react', 'export function useMemo<T>(f: () => T, d: unknown[]): T; export function useEffect(f: () => void, d: unknown[]): void;'),
      ...stub('react/jsx-runtime', 'export namespace JSX { interface IntrinsicElements { [k: string]: any } interface Element {} } export function jsx(a: any, b: any): any; export function jsxs(a: any, b: any): any;'),
      ...stub('three', 'export {};'),
      ...stub('@react-three/fiber', 'export function Canvas(p: { camera?: object; children?: any; shadows?: boolean }): any;'),
      ...stub('@react-three/drei', 'export function OrbitControls(p: { target?: number[]; makeDefault?: boolean }): any;'),
    });
    const r = runnerFor(proj);
    const out = await call(r, 'scene_architect', { sceneSpec: spec, projectRoot: proj });
    assert.equal(out.validation.mode, 'types');
    assert.equal(out.validation.ok, true, out.validation.diagnostics.join('\n'));
  });
});

describe('responsive_3d_adapter', () => {
  it('suggests hiding heavy objects on a narrow viewport', async () => {
    const out = await call(runner, 'responsive_3d_adapter', {
      sceneSpec: { shadows: true, objects: [{ type: 'particles', id: 'dust', count: 5000 }, { type: 'model', model: 'hero.glb' }] },
      screenshots: [],
      viewports: [{ width: 1280, height: 800 }, { width: 390, height: 844 }],
      projectRoot: root,
    });
    const text = out.recommendations.join('\n');
    assert.match(text, /Consider hiding heavy objects/);
    assert.match(text, /hero-low\.glb/);
    assert.match(text, /from 5000 to about 1500/);
    assert.ok(out.recommendations.every((r: string) => r.startsWith('Consider')));
  });
});
