import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ToolkitError,
  assertWritesEnabled,
  createRedactor,
  defineTool,
  findExecutable,
  readGltfSummary,
  resolveInside,
  resolveProjectRoot,
  runCommand,
  toPosix,
  writeFileSafe,
} from '@3dx/core';

interface Input {
  blendPath: string;
  outputPath: string;
  optimize?: boolean;
  projectRoot: string;
  overwrite?: boolean;
}

/**
 * Constant script passed via --python-expr. Paths are never interpolated into it: they arrive as argv after "--",
 * so a hostile file name cannot inject Python.
 */
export const BLENDER_SCRIPT = `
import bpy, sys, json, os
argv = sys.argv[sys.argv.index('--') + 1:]
out_path, optimize = argv[0], argv[1] == '1'
meshes, missing, textures = [], [], []
for obj in bpy.data.objects:
    if obj.type != 'MESH':
        continue
    polys = obj.data.polygons
    meshes.append({'name': obj.name, 'polygons': len(polys), 'triangles': sum(max(len(p.vertices) - 2, 0) for p in polys), 'uvLayers': len(obj.data.uv_layers)})
for mat in bpy.data.materials:
    tree = getattr(mat, 'node_tree', None)
    if tree is None:
        continue
    for node in tree.nodes:
        if node.type != 'TEX_IMAGE':
            continue
        img = node.image
        if img is None:
            missing.append({'material': mat.name, 'image': None})
        elif img.source == 'FILE' and img.packed_file is None and not os.path.exists(bpy.path.abspath(img.filepath)):
            missing.append({'material': mat.name, 'image': img.name})
        else:
            textures.append({'material': mat.name, 'image': img.name, 'width': img.size[0], 'height': img.size[1]})
props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())
kwargs = {'filepath': out_path, 'export_format': 'GLB'}
if optimize:
    kwargs.update({'export_apply': True, 'export_optimize_animation_size': True})
bpy.ops.export_scene.gltf(**{k: v for k, v in kwargs.items() if k in props})
print('__3DX_JSON__' + json.dumps({'objects': meshes[:500], 'missingTextures': missing[:100], 'textures': textures[:200], 'blenderVersion': bpy.app.version_string}))
`;

interface BlenderReport {
  objects?: Array<{ name: string; polygons: number; triangles: number; uvLayers: number }>;
  missingTextures?: Array<{ material: string; image: string | null }>;
  textures?: Array<{ material: string; image: string; width: number; height: number }>;
  blenderVersion?: string;
}

export const blenderAssistantTool = defineTool<Input, Record<string, unknown>>({
  name: 'blender_asset_assistant',
  title: 'Blender Asset Assistant',
  description:
    'Exports a .blend file inside projectRoot to GLB with headless Blender (auto-execution of embedded scripts disabled), then reports mesh/material counts from the exported GLB and flags missing or oversized textures and heavy meshes. ' +
    'Requires Blender and writes enabled. optimize=true applies modifiers and trims animation data; it does NOT decimate, bake normals, retopologise or compress: those are suggested, not performed.',
  inputSchema: {
    type: 'object',
    properties: {
      blendPath: { type: 'string' },
      outputPath: { type: 'string', description: 'Target .glb, relative to projectRoot.' },
      optimize: { type: 'boolean' },
      overwrite: { type: 'boolean', description: 'Replace an existing GLB (a .bak copy is kept).' },
      projectRoot: { type: 'string' },
    },
    required: ['blendPath', 'outputPath', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      glbPath: { type: 'string' },
      meshStats: { type: 'object' },
      materialStats: { type: 'object' },
      warnings: { type: 'array', items: { type: 'string' } },
      blenderVersion: { type: 'string' },
    },
    required: ['glbPath', 'meshStats'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: ['blender'],
  writes: true,
  timeoutMs: 240_000,
  async handler(input, ctx) {
    const { config, signal } = ctx;
    const root = resolveProjectRoot(input.projectRoot, config);
    const blend = resolveInside(root, input.blendPath, { mustExist: true });
    if (!/\.blend$/i.test(blend)) throw new ToolkitError('INVALID_INPUT', 'blendPath must be a .blend file');
    if (!/\.glb$/i.test(input.outputPath)) throw new ToolkitError('INVALID_INPUT', 'outputPath must end in .glb');
    const outAbs = resolveInside(root, input.outputPath);
    assertWritesEnabled(config);
    const rel = toPosix(path.relative(root, outAbs));
    if (fs.existsSync(outAbs) && !input.overwrite) {
      throw new ToolkitError('PATH_FORBIDDEN', `Refusing to overwrite existing file: ${rel}`, { hint: 'Pass overwrite: true (a .bak copy is kept).' });
    }
    const blender = findExecutable(config.blenderPath ?? 'blender');
    if (!blender) {
      throw new ToolkitError('DEPENDENCY_MISSING', 'Blender not installed, skipping assets.', { hint: 'Install Blender or set BLENDER_PATH to the executable.' });
    }

    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), '3dx-blender-'));
    try {
      const tmpOut = path.join(tmp, 'export.glb');
      const r = await runCommand(
        blender,
        ['-b', '--factory-startup', '--disable-autoexec', blend, '--python-exit-code', '1', '--python-expr', BLENDER_SCRIPT, '--', tmpOut, input.optimize ? '1' : '0'],
        { timeoutMs: 200_000, maxOutputBytes: 4 * 1024 * 1024, signal },
      );
      if (r.timedOut) throw new ToolkitError('TIMEOUT', 'Blender export timed out');
      if (r.code !== 0 || !fs.existsSync(tmpOut)) {
        const tail = (r.stderr || r.stdout).trim().split('\n').slice(-8).join('\n');
        throw new ToolkitError('TOOL_FAILED', `Blender export failed (exit ${r.code})`, { output: createRedactor().redactString(tail) });
      }
      const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith('__3DX_JSON__'));
      let report: BlenderReport = {};
      try {
        if (line) report = JSON.parse(line.slice('__3DX_JSON__'.length)) as BlenderReport;
      } catch {
        /* stats are best-effort; the GLB is still inspected below */
      }
      const summary = await readGltfSummary(tmpOut);
      const written = await writeFileSafe(root, rel, await fs.promises.readFile(tmpOut), config, { overwrite: input.overwrite });

      const warnings: string[] = [];
      for (const m of report.missingTextures ?? []) warnings.push(`Texture missing for material "${m.material}"${m.image ? ` (${m.image})` : ''}.`);
      for (const t of report.textures ?? []) {
        if (Math.max(t.width, t.height) > 2048) warnings.push(`Consider downscaling ${t.image} (${t.width}x${t.height}) used by "${t.material}".`);
      }
      if (summary.triangles > 100_000) warnings.push(`Consider reducing polygons (${summary.triangles} triangles): Decimate modifier or LODs, and bake detail into normal maps.`);
      if (summary.materials > 10) warnings.push(`Consider merging materials or using a texture atlas (${summary.materials} materials, each adds draw calls).`);
      const noUv = (report.objects ?? []).filter((o) => o.uvLayers === 0 && (report.textures?.length ?? 0) > 0);
      if (noUv.length) warnings.push(`${noUv.length} mesh(es) have no UV layer; textures will not map on them.`);
      if (!line) warnings.push('Blender did not report scene statistics; only GLB counts are shown.');
      if (written.backup) warnings.push(`Previous file backed up to ${written.backup}.`);

      return {
        glbPath: written.path,
        meshStats: {
          meshes: summary.meshes,
          primitives: summary.primitives,
          vertices: summary.vertices,
          triangles: summary.triangles,
          nodes: summary.nodes,
          sourceObjects: (report.objects ?? []).slice(0, 50),
        },
        materialStats: {
          materials: summary.materials,
          textures: summary.textures,
          images: summary.images,
          missingTextures: report.missingTextures ?? [],
          extensionsUsed: summary.extensionsUsed,
        },
        warnings,
        blenderVersion: report.blenderVersion ?? '',
      };
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  },
});
