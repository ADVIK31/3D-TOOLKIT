import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  ToolkitError,
  assertValid,
  defineTool,
  normalizeHex,
  resolveInside,
  resolveProjectRoot,
  toPosix,
  writeFileSafe,
} from '@3dx/core';
import { tryImport } from '../lib/browser.js';
import { SCENE_SPEC_SCHEMA, type ObjectSpec, type SceneSpec, type Vec3 } from '../lib/scene-spec.js';
import { toPascal } from '../lib/util.js';

interface Input {
  sceneSpec: SceneSpec;
  projectRoot: string;
  outputDir?: string;
  overwrite?: boolean;
}

const DREI_PRESETS = ['apartment', 'city', 'dawn', 'forest', 'lobby', 'night', 'park', 'studio', 'sunset', 'warehouse'];
const num = (n: number): string => String(Math.round(n * 10000) / 10000);
const vec = (v: Vec3): string => `[${v.map(num).join(', ')}]`;
const q = (s: string): string => JSON.stringify(s);

const PRESETS: Record<string, { tag: string; props: Record<string, string | number | boolean> }> = {
  standard: { tag: 'meshStandardMaterial', props: {} },
  metal: { tag: 'meshStandardMaterial', props: { metalness: 1, roughness: 0.3 } },
  matte: { tag: 'meshStandardMaterial', props: { metalness: 0, roughness: 1 } },
  plastic: { tag: 'meshStandardMaterial', props: { metalness: 0, roughness: 0.4 } },
  glass: { tag: 'meshPhysicalMaterial', props: { transmission: 1, thickness: 0.5, roughness: 0, ior: 1.5 } },
  basic: { tag: 'meshBasicMaterial', props: {} },
  wireframe: { tag: 'meshBasicMaterial', props: { wireframe: true } },
  toon: { tag: 'meshToonMaterial', props: {} },
  emissive: { tag: 'meshStandardMaterial', props: { emissiveIntensity: 2 } },
};

function colorOf(c: string | undefined, warnings: string[], where: string): string | undefined {
  if (c === undefined) return undefined;
  const hex = normalizeHex(c);
  if (!hex) warnings.push(`${where}: unrecognised colour "${c.slice(0, 30)}" ignored`);
  return hex ?? undefined;
}

function materialJsx(o: ObjectSpec, warnings: string[], where: string): string {
  const m = typeof o.material === 'object' && o.material ? o.material : {};
  const presetName = typeof o.material === 'string' ? o.material : (m.type ?? 'standard');
  const preset = PRESETS[presetName] ?? (warnings.push(`${where}: unknown material "${String(presetName).slice(0, 30)}", using standard`), PRESETS.standard!);
  const props: Record<string, string | number | boolean> = { ...preset.props };
  const color = colorOf(o.color ?? m.color, warnings, where);
  if (color) props.color = color;
  if (presetName === 'emissive' && color) props.emissive = color;
  const emissive = colorOf(m.emissive, warnings, where);
  if (emissive) props.emissive = emissive;
  const metalness = o.metalness ?? m.metalness;
  const roughness = o.roughness ?? m.roughness;
  const opacity = o.opacity ?? m.opacity;
  if (metalness !== undefined && preset.tag !== 'meshBasicMaterial' && preset.tag !== 'meshToonMaterial') props.metalness = metalness;
  if (roughness !== undefined && preset.tag !== 'meshBasicMaterial' && preset.tag !== 'meshToonMaterial') props.roughness = roughness;
  if (m.wireframe) props.wireframe = true;
  if (opacity !== undefined && opacity < 1) {
    props.transparent = true;
    props.opacity = opacity;
  }
  const attrs = Object.entries(props).map(([k, v]) => (typeof v === 'string' ? `${k}=${q(v)}` : `${k}={${v}}`));
  return `<${preset.tag}${attrs.length ? ' ' + attrs.join(' ') : ''} />`;
}

function geometryJsx(o: ObjectSpec): string {
  const s = o.size;
  const arr = (Array.isArray(s) ? s : s === undefined ? [] : [s]) as number[];
  switch (o.type) {
    case 'box': {
      const [w = 1, h = w, d = h] = arr;
      return `<boxGeometry args={[${num(w)}, ${num(h)}, ${num(d)}]} />`;
    }
    case 'sphere':
      return `<sphereGeometry args={[${num(arr[0] ?? 0.5)}, 32, 32]} />`;
    case 'plane': {
      const [w = 10, h = w] = arr;
      return `<planeGeometry args={[${num(w)}, ${num(h)}]} />`;
    }
    case 'cylinder': {
      const [a = 0.5, b = a, c] = arr;
      // number -> radius with height 1; [rTop, rBottom, height] otherwise
      const h = arr.length >= 3 ? c! : 1;
      return `<cylinderGeometry args={[${num(a)}, ${num(arr.length >= 2 ? b : a)}, ${num(h)}, 32]} />`;
    }
    case 'cone': {
      const [r = 0.5, h = 1] = arr;
      return `<coneGeometry args={[${num(r)}, ${num(h)}, 32]} />`;
    }
    case 'torus': {
      const [R = 0.7, t = R / 3] = arr;
      return `<torusGeometry args={[${num(R)}, ${num(t)}, 16, 64]} />`;
    }
    default:
      return '';
  }
}

interface Generated {
  tsx: string;
  json: Record<string, unknown>;
  assets: string[];
  warnings: string[];
}

export function generateScene(spec: SceneSpec, projectRoot: string): Generated {
  const warnings: string[] = [];
  const assets: string[] = [];
  const name = toPascal(spec.name ?? 'Scene');
  const imports = { fiber: new Set<string>(['Canvas']), drei: new Set<string>(), react: new Set<string>() };
  const helpers: string[] = [];
  const body: string[] = [];
  const ind = '      ';

  const cam = spec.camera ?? {};
  const camPos = cam.position ?? ([0, 2, 6] as Vec3);
  const ortho = cam.type === 'orthographic';
  const camProps = [`position: ${vec(camPos)}`];
  if (ortho) {
    camProps.push(`zoom: ${num(cam.zoom ?? 80)}`);
  } else camProps.push(`fov: ${num(cam.fov ?? 50)}`);
  if (cam.near !== undefined) camProps.push(`near: ${num(cam.near)}`);
  if (cam.far !== undefined) camProps.push(`far: ${num(cam.far)}`);

  const objects = spec.objects ?? [];
  const lights = spec.lights ?? [];
  const wantsShadows = spec.shadows === true || objects.some((o) => o.castShadow || o.receiveShadow) || lights.some((l) => l.castShadow);

  const bg = colorOf(spec.background, warnings, 'background');
  if (bg) body.push(`${ind}<color attach="background" args={[${q(bg)}]} />`);
  if (spec.fog) {
    const fc = colorOf(spec.fog.color, warnings, 'fog.color');
    if (fc) body.push(`${ind}<fog attach="fog" args={[${q(fc)}, ${num(spec.fog.near)}, ${num(spec.fog.far)}]} />`);
  }

  if (lights.length === 0 && !spec.environment) {
    warnings.push('No lights or environment specified; added a default ambient + directional light so meshes are visible.');
    lights.push({ type: 'ambient', intensity: 0.6 }, { type: 'directional', position: [5, 5, 5], intensity: 1.2, castShadow: wantsShadows });
  }
  lights.forEach((l, i) => {
    const c = colorOf(l.color, warnings, `lights[${i}].color`);
    const props: string[] = [];
    if (c) props.push(`color=${q(c)}`);
    if (l.intensity !== undefined) props.push(`intensity={${num(l.intensity)}}`);
    if (l.position && l.type !== 'ambient' && l.type !== 'hemisphere') props.push(`position={${vec(l.position)}}`);
    if (l.type === 'hemisphere') {
      const g = colorOf(l.groundColor, warnings, `lights[${i}].groundColor`);
      if (g) props.push(`groundColor=${q(g)}`);
    }
    if (l.castShadow && l.type !== 'ambient' && l.type !== 'hemisphere') props.push('castShadow');
    if (l.type === 'spot') props.push('angle={0.5}', 'penumbra={0.5}');
    body.push(`${ind}<${l.type}Light${props.length ? ' ' + props.join(' ') : ''} />`);
  });

  if (spec.environment) {
    if (DREI_PRESETS.includes(spec.environment)) {
      imports.drei.add('Environment');
      body.push(`${ind}<Environment preset=${q(spec.environment)} />`);
    } else warnings.push(`environment "${spec.environment.slice(0, 20)}" is not a drei preset (${DREI_PRESETS.join(', ')}); ignored.`);
  }

  const normalizedObjects: Array<Record<string, unknown>> = [];
  let modelUsed = false;
  let particlesUsed = false;
  objects.forEach((o, i) => {
    const id = (o.id ?? `${o.type}-${i + 1}`).replace(/[^A-Za-z0-9_-]/g, '-');
    const where = `objects[${i}] (${id})`;
    const pos = o.position ? ` position={${vec(o.position)}}` : '';
    const rot = o.rotation ? ` rotation={${vec(o.rotation)}}` : '';
    const scl = o.scale !== undefined ? ` scale={${Array.isArray(o.scale) ? vec(o.scale as Vec3) : num(o.scale as number)}}` : '';
    const sh = `${o.castShadow ? ' castShadow' : ''}${o.receiveShadow ? ' receiveShadow' : ''}`;
    normalizedObjects.push({ ...o, id });
    if (o.type === 'model') {
      if (!o.model) {
        warnings.push(`${where}: type "model" needs a "model" path; skipped.`);
        return;
      }
      modelUsed = true;
      imports.drei.add('useGLTF');
      imports.react.add('useMemo');
      assets.push(o.model);
      if (!/\.(glb|gltf)$/i.test(o.model.split(/[?#]/)[0]!)) warnings.push(`${where}: model "${o.model.slice(0, 60)}" does not end in .glb/.gltf.`);
      if (!/^[a-z]+:\/\//i.test(o.model)) {
        const rel = o.model.replace(/^\/+/, '');
        const candidates = [rel, path.posix.join('public', rel)];
        const found = candidates.some((c) => {
          try {
            return fs.existsSync(resolveInside(projectRoot, c));
          } catch {
            return false;
          }
        });
        if (!found) warnings.push(`${where}: model file "${o.model.slice(0, 60)}" was not found under projectRoot (checked ${candidates.join(', ')}); assuming it is served at runtime.`);
      }
      body.push(`${ind}<Model url={${q(o.model)}}${pos}${rot}${scl} />`);
      return;
    }
    if (o.type === 'particles') {
      particlesUsed = true;
      imports.react.add('useMemo');
      const c = colorOf(o.color, warnings, where) ?? '#ffffff';
      body.push(`${ind}<Particles count={${o.count ?? 1000}} spread={${num(o.spread ?? 10)}} size={${num(o.pointSize ?? 0.03)}} color=${q(c)}${pos}${rot}${scl} />`);
      return;
    }
    body.push(
      `${ind}<mesh${pos}${rot}${scl}${sh}>`,
      `${ind}  ${geometryJsx(o)}`,
      `${ind}  ${materialJsx(o, warnings, where)}`,
      `${ind}</mesh>`,
    );
  });

  if (modelUsed) {
    helpers.push(
      `type ModelProps = { url: string; position?: [number, number, number]; rotation?: [number, number, number]; scale?: number | [number, number, number] };`,
      ``,
      `function Model({ url, ...props }: ModelProps) {`,
      `  const { scene } = useGLTF(url);`,
      `  // Clone so the same asset can appear more than once. Skinned meshes need SkeletonUtils.clone instead.`,
      `  const clone = useMemo(() => scene.clone(true), [scene]);`,
      `  return <primitive object={clone} {...props} />;`,
      `}`,
      ``,
    );
  }
  if (particlesUsed) {
    helpers.push(
      `type ParticlesProps = { count: number; spread: number; size: number; color: string; position?: [number, number, number]; rotation?: [number, number, number]; scale?: number | [number, number, number] };`,
      ``,
      `function Particles({ count, spread, size, color, ...props }: ParticlesProps) {`,
      `  // Deterministic pseudo-random positions (same output every render and every build).`,
      `  const positions = useMemo(() => {`,
      `    const arr = new Float32Array(count * 3);`,
      `    let s = 1234567;`,
      `    const rand = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);`,
      `    for (let i = 0; i < arr.length; i++) arr[i] = (rand() - 0.5) * spread;`,
      `    return arr;`,
      `  }, [count, spread]);`,
      `  return (`,
      `    <points {...props}>`,
      `      <bufferGeometry>`,
      `        <bufferAttribute attach="attributes-position" args={[positions, 3]} />`,
      `      </bufferGeometry>`,
      `      <pointsMaterial size={size} color={color} sizeAttenuation />`,
      `    </points>`,
      `  );`,
      `}`,
      ``,
    );
  }

  const controls = spec.controls ?? 'orbit';
  if (controls === 'orbit') {
    imports.drei.add('OrbitControls');
    body.push(`${ind}<OrbitControls${cam.lookAt ? ` target={${vec(cam.lookAt)}}` : ''} makeDefault />`);
  } else if (cam.lookAt) {
    imports.fiber.add('useThree');
    imports.react.add('useEffect');
    helpers.push(
      `function LookAt({ target }: { target: [number, number, number] }) {`,
      `  const camera = useThree((s) => s.camera);`,
      `  useEffect(() => {`,
      `    camera.lookAt(...target);`,
      `  }, [camera, target]);`,
      `  return null;`,
      `}`,
      ``,
    );
    body.push(`${ind}<LookAt target={${vec(cam.lookAt)}} />`);
  }

  const importLines: string[] = [];
  if (imports.react.size) importLines.push(`import { ${[...imports.react].sort().join(', ')} } from 'react';`);
  importLines.push(`import { ${[...imports.fiber].sort().join(', ')} } from '@react-three/fiber';`);
  if (imports.drei.size) importLines.push(`import { ${[...imports.drei].sort().join(', ')} } from '@react-three/drei';`);

  const canvasProps = `${wantsShadows ? 'shadows ' : ''}${ortho ? 'orthographic ' : ''}camera={{ ${camProps.join(', ')} }}`;
  const tsx = [
    `// Generated by 3d-web-experience-toolkit (scene_architect).`,
    `// This is scaffolding, not a finished scene: review, then refine geometry, materials and lighting.`,
    ...importLines,
    ``,
    ...helpers,
    `export default function ${name}() {`,
    `  return (`,
    `    <Canvas ${canvasProps}>`,
    ...body,
    `    </Canvas>`,
    `  );`,
    `}`,
    ``,
  ].join('\n');

  const json = {
    name,
    generator: '3d-web-experience-toolkit/scene_architect',
    camera: { type: ortho ? 'orthographic' : 'perspective', position: camPos, ...(ortho ? { zoom: cam.zoom ?? 80 } : { fov: cam.fov ?? 50 }), ...(cam.lookAt ? { lookAt: cam.lookAt } : {}) },
    controls,
    background: bg ?? null,
    environment: spec.environment && DREI_PRESETS.includes(spec.environment) ? spec.environment : null,
    shadows: wantsShadows,
    lights,
    objects: normalizedObjects,
  };
  return { tsx, json, assets: [...new Set(assets)], warnings };
}

interface ValidationReport {
  mode: 'types' | 'syntax' | 'skipped';
  ok: boolean;
  diagnostics: string[];
}

async function validateTsx(files: Array<{ path: string; content: string }>, root: string): Promise<ValidationReport> {
  const mod = await tryImport('typescript');
  const ts = mod?.default ?? mod;
  if (!ts) return { mode: 'skipped', ok: true, diagnostics: ['typescript is not installed; generated code was not validated.'] };
  const tsxFiles = files.filter((f) => f.path.endsWith('.tsx'));
  const diagnostics: string[] = [];
  const fmt = (d: any): string => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
    if (d.file && d.start !== undefined) {
      const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
      return `${path.basename(d.file.fileName)}:${line + 1}:${character + 1} TS${d.code}: ${msg}`;
    }
    return `TS${d.code}: ${msg}`;
  };

  for (const f of tsxFiles) {
    const r = ts.transpileModule(f.content, {
      fileName: path.basename(f.path),
      reportDiagnostics: true,
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    for (const d of r.diagnostics ?? []) diagnostics.push(fmt(d));
  }
  if (diagnostics.length) return { mode: 'syntax', ok: false, diagnostics };

  // Full type-check only when the project actually has the libraries installed.
  const probe = path.join(root, '__probe__.ts');
  const resolveOpts = { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
  const needed = ['react', 'three', '@react-three/fiber', '@react-three/drei'];
  const missing = needed.filter((m) => !ts.resolveModuleName(m, probe, resolveOpts, ts.sys).resolvedModule);
  if (missing.length) {
    return { mode: 'syntax', ok: true, diagnostics: [`Syntax OK. Type-check skipped: ${missing.join(', ')} not resolvable from projectRoot (run npm install there).`] };
  }
  const virtual = new Map(tsxFiles.map((f) => [path.resolve(root, f.path), f.content]));
  const options = {
    ...resolveOpts, jsx: ts.JsxEmit.ReactJSX, strict: true, noEmit: true, skipLibCheck: true, esModuleInterop: true, types: [],
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (f: string) => virtual.has(path.resolve(f)) || fileExists.call(host, f);
  host.readFile = (f: string) => virtual.get(path.resolve(f)) ?? readFile.call(host, f);
  host.getSourceFile = (f: string, lang: any, onErr: any, shouldCreate: any) =>
    virtual.has(path.resolve(f)) ? ts.createSourceFile(f, virtual.get(path.resolve(f))!, lang) : getSourceFile.call(host, f, lang, onErr, shouldCreate);
  const program = ts.createProgram([...virtual.keys()], options, host);
  const diags = ts.getPreEmitDiagnostics(program).filter((d: any) => d.file && virtual.has(path.resolve(d.file.fileName)));
  for (const d of diags) diagnostics.push(fmt(d));
  return { mode: 'types', ok: diagnostics.length === 0, diagnostics };
}

export const sceneArchitectTool = defineTool<Input, Record<string, unknown>>({
  name: 'scene_architect',
  title: 'Scene Architect',
  description:
    'Turns a high-level sceneSpec (camera, lights, objects, environment) into starter React Three Fiber code (Scene.tsx) plus a JSON scene description, then syntax-checks it (and type-checks it when three/@react-three/fiber/drei are installed in projectRoot). ' +
    'Template-driven and deterministic. Does NOT produce polished, production-ready art or a rendered preview: it is scaffolding for a developer to refine. Files are returned inline; they are written to <outputDir> (default "scene") only when the operator enabled writes, and existing files are never overwritten unless overwrite=true (a .bak copy is kept).',
  inputSchema: {
    type: 'object',
    properties: {
      sceneSpec: SCENE_SPEC_SCHEMA,
      projectRoot: { type: 'string' },
      outputDir: { type: 'string', description: 'Directory (relative to projectRoot) for generated files. Default "scene".' },
      overwrite: { type: 'boolean' },
    },
    required: ['sceneSpec', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      jsxFiles: { type: 'array', items: { type: 'string' } },
      assets: { type: 'array', items: { type: 'string' } },
      warnings: { type: 'array', items: { type: 'string' } },
      files: {
        type: 'array',
        items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
      },
      written: { type: 'boolean' },
      validation: {
        type: 'object',
        properties: { mode: { enum: ['types', 'syntax', 'skipped'] }, ok: { type: 'boolean' }, diagnostics: { type: 'array', items: { type: 'string' } } },
        required: ['mode', 'ok', 'diagnostics'],
      },
    },
    required: ['jsxFiles'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: ['typescript (validation)', 'three + @react-three/fiber + @react-three/drei in projectRoot (type-check)'],
  writes: true,
  async handler(input, ctx) {
    const { config } = ctx;
    const root = resolveProjectRoot(input.projectRoot, config);
    assertValid(SCENE_SPEC_SCHEMA, input.sceneSpec, 'sceneSpec');
    const outDir = toPosix(path.normalize(input.outputDir ?? 'scene')).replace(/^\.\//, '');
    resolveInside(root, outDir); // sandbox check, even for dry runs

    const gen = generateScene(input.sceneSpec, root);
    const name = toPascal(input.sceneSpec.name ?? 'Scene');
    const files = [
      { path: path.posix.join(outDir, `${name}.tsx`), content: gen.tsx },
      { path: path.posix.join(outDir, name === 'Scene' ? 'scene.json' : `${name}.scene.json`), content: JSON.stringify(gen.json, null, 2) + '\n' },
    ];
    const warnings = [...gen.warnings];
    const validation = await validateTsx(files, root);
    if (!validation.ok) warnings.push(`Generated code has ${validation.diagnostics.length} diagnostic(s); see validation.diagnostics.`);

    let written = false;
    if (config.writeOutputs) {
      let count = 0;
      for (const f of files) {
        try {
          await writeFileSafe(root, f.path, f.content, config, { overwrite: input.overwrite });
          count++;
        } catch (e) {
          if (e instanceof ToolkitError && /Refusing to overwrite/.test(e.message)) warnings.push(`${f.path} already exists; not overwritten (pass overwrite: true to replace it, a .bak copy is kept).`);
          else throw e;
        }
      }
      written = count > 0;
    } else {
      warnings.push('Writes are disabled, so nothing was saved; the generated files are returned inline. Start the server/CLI with --write-outputs to save them.');
    }

    return {
      jsxFiles: files.filter((f) => f.path.endsWith('.tsx')).map((f) => f.path),
      assets: gen.assets,
      warnings,
      files,
      written,
      validation,
    };
  },
});
