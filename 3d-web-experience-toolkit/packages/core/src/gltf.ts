import * as fs from 'node:fs';
import { ToolkitError } from './errors.js';

export interface GltfSummary {
  format: 'glb' | 'gltf';
  scenes: number;
  nodes: number;
  meshes: number;
  primitives: number;
  vertices: number;
  triangles: number;
  materials: number;
  textures: number;
  images: number;
  animations: number;
  skins: number;
  extensionsUsed: string[];
}

interface Gltf {
  asset?: { version?: string };
  scenes?: unknown[];
  nodes?: unknown[];
  meshes?: Array<{ primitives?: Array<{ attributes?: Record<string, number>; indices?: number; mode?: number }> }>;
  accessors?: Array<{ count?: number }>;
  materials?: unknown[];
  textures?: unknown[];
  images?: unknown[];
  animations?: unknown[];
  skins?: unknown[];
  extensionsUsed?: string[];
}

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a; // 'JSON'

/** Extracts the JSON chunk of a binary glTF (GLB 2.0). */
export function parseGlb(buf: Buffer): { json: Gltf } {
  if (buf.length < 20 || buf.readUInt32LE(0) !== GLB_MAGIC) throw new ToolkitError('INVALID_INPUT', 'Not a GLB file (bad magic)');
  const version = buf.readUInt32LE(4);
  if (version !== 2) throw new ToolkitError('INVALID_INPUT', `Unsupported GLB version ${version}`);
  const total = Math.min(buf.readUInt32LE(8), buf.length);
  let offset = 12;
  while (offset + 8 <= total) {
    const len = buf.readUInt32LE(offset);
    const type = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + len > buf.length) throw new ToolkitError('INVALID_INPUT', 'Truncated GLB chunk');
    if (type === CHUNK_JSON) {
      try {
        return { json: JSON.parse(buf.subarray(start, start + len).toString('utf8')) as Gltf };
      } catch {
        throw new ToolkitError('INVALID_INPUT', 'GLB JSON chunk is not valid JSON');
      }
    }
    offset = start + len + ((4 - (len % 4)) % 4);
  }
  throw new ToolkitError('INVALID_INPUT', 'GLB has no JSON chunk');
}

export function summarizeGltf(json: Gltf, format: 'glb' | 'gltf' = 'glb'): GltfSummary {
  let primitives = 0, vertices = 0, triangles = 0;
  const count = (i: number | undefined): number => (i === undefined ? 0 : (json.accessors?.[i]?.count ?? 0));
  for (const mesh of json.meshes ?? []) {
    for (const p of mesh.primitives ?? []) {
      primitives++;
      const pos = count(p.attributes?.POSITION);
      vertices += pos;
      const n = p.indices !== undefined ? count(p.indices) : pos;
      const mode = p.mode ?? 4;
      if (mode === 4) triangles += Math.floor(n / 3);
      else if (mode === 5 || mode === 6) triangles += Math.max(0, n - 2);
    }
  }
  return {
    format,
    scenes: json.scenes?.length ?? 0,
    nodes: json.nodes?.length ?? 0,
    meshes: json.meshes?.length ?? 0,
    primitives,
    vertices,
    triangles,
    materials: json.materials?.length ?? 0,
    textures: json.textures?.length ?? 0,
    images: json.images?.length ?? 0,
    animations: json.animations?.length ?? 0,
    skins: json.skins?.length ?? 0,
    extensionsUsed: json.extensionsUsed ?? [],
  };
}

/** Reads a .glb or .gltf file and summarises its geometry/material counts (no rendering, no external fetches). */
export async function readGltfSummary(file: string, maxBytes = 200 * 1024 * 1024): Promise<GltfSummary> {
  const st = await fs.promises.stat(file);
  if (st.size > maxBytes) throw new ToolkitError('LIMIT_EXCEEDED', `glTF file is ${st.size} bytes; limit is ${maxBytes}`);
  const buf = await fs.promises.readFile(file);
  if (buf.length >= 4 && buf.readUInt32LE(0) === GLB_MAGIC) return summarizeGltf(parseGlb(buf).json, 'glb');
  try {
    return summarizeGltf(JSON.parse(buf.toString('utf8')) as Gltf, 'gltf');
  } catch {
    throw new ToolkitError('INVALID_INPUT', 'File is neither a GLB nor a glTF JSON document');
  }
}

/** Builds a minimal valid GLB from a JSON document (used by tests and by the Blender stand-in fixture). */
export function buildGlb(json: object): Buffer {
  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(pad, 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length, 8);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.writeUInt32LE(jsonBuf.length, 0);
  chunkHeader.writeUInt32LE(CHUNK_JSON, 4);
  return Buffer.concat([header, chunkHeader, jsonBuf]);
}
