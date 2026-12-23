import * as fs from 'node:fs';
import * as path from 'node:path';
import { ToolkitError } from './errors.js';
import type { ToolkitConfig } from './config.js';

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function rejectNul(p: string): void {
  if (p.includes('\0')) throw new ToolkitError('PATH_FORBIDDEN', 'Path contains a NUL byte');
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * Validates the `projectRoot` argument of a tool call: it must exist, be a directory, and live inside one of the
 * operator-configured roots (`config.roots`). The agent can therefore never widen the sandbox by passing `/`.
 */
export function resolveProjectRoot(input: string, config: ToolkitConfig): string {
  rejectNul(input);
  const abs = path.resolve(process.cwd(), input);
  const real = realpathOrNull(abs);
  if (!real || !fs.statSync(real).isDirectory()) {
    throw new ToolkitError('NOT_FOUND', `projectRoot does not exist or is not a directory: ${input}`);
  }
  const allowed = config.roots.map((r) => realpathOrNull(path.resolve(r)) ?? path.resolve(r));
  if (!allowed.some((r) => isInside(r, real))) {
    throw new ToolkitError('PATH_FORBIDDEN', 'projectRoot is outside the directories this server is allowed to access', {
      hint: 'Start the server with --root <dir> (or TOOLKIT_ROOT) to allow it.',
    });
  }
  return real;
}

/**
 * Resolves `p` (relative to `root`, or absolute) and guarantees the result is inside `root` after symlink resolution.
 * For paths that do not exist yet (outputs), the nearest existing ancestor is checked instead.
 */
export function resolveInside(root: string, p: string, opts: { mustExist?: boolean } = {}): string {
  rejectNul(p);
  const realRoot = realpathOrNull(root) ?? root;
  const abs = path.resolve(realRoot, p);
  if (!isInside(realRoot, abs)) {
    throw new ToolkitError('PATH_FORBIDDEN', `Path escapes projectRoot: ${p}`);
  }
  const real = realpathOrNull(abs);
  if (real) {
    if (!isInside(realRoot, real)) throw new ToolkitError('PATH_FORBIDDEN', `Path resolves (via symlink) outside projectRoot: ${p}`);
    return real;
  }
  if (opts.mustExist) throw new ToolkitError('NOT_FOUND', `File not found: ${p}`);
  let ancestor = path.dirname(abs);
  while (!realpathOrNull(ancestor) && ancestor !== path.dirname(ancestor)) ancestor = path.dirname(ancestor);
  const realAncestor = realpathOrNull(ancestor);
  if (!realAncestor || !isInside(realRoot, realAncestor)) {
    throw new ToolkitError('PATH_FORBIDDEN', `Path resolves outside projectRoot: ${p}`);
  }
  return abs;
}

export async function readFileLimited(file: string, maxBytes: number): Promise<Buffer> {
  const st = await fs.promises.stat(file);
  if (!st.isFile()) throw new ToolkitError('NOT_FOUND', `Not a regular file: ${path.basename(file)}`);
  if (st.size > maxBytes) {
    throw new ToolkitError('LIMIT_EXCEEDED', `File is ${st.size} bytes; limit is ${maxBytes}`, { size: st.size, limit: maxBytes });
  }
  return fs.promises.readFile(file);
}

export function assertWritesEnabled(config: ToolkitConfig): void {
  if (!config.writeOutputs) {
    throw new ToolkitError('WRITE_NOT_ENABLED', 'This operation writes files, but writes are disabled (tools are read-only by default).', {
      hint: 'Start the server/CLI with --write-outputs (or WRITE_OUTPUTS=1) to opt in.',
    });
  }
}

/** Writes `data` to `rel` inside `root`. Refuses to overwrite unless asked; overwritten files are backed up to `<file>.bak`. */
export async function writeFileSafe(
  root: string,
  rel: string,
  data: string | Uint8Array,
  config: ToolkitConfig,
  opts: { overwrite?: boolean } = {},
): Promise<{ path: string; backup?: string }> {
  assertWritesEnabled(config);
  const abs = resolveInside(root, rel);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  // Re-check after mkdir: the directory chain now exists and must still be inside root.
  resolveInside(root, rel);
  let backup: string | undefined;
  if (opts.overwrite && fs.existsSync(abs)) {
    backup = `${abs}.bak`;
    await fs.promises.copyFile(abs, backup);
    await fs.promises.writeFile(abs, data);
  } else {
    try {
      await fs.promises.writeFile(abs, data, { flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ToolkitError('PATH_FORBIDDEN', `Refusing to overwrite existing file: ${rel}`, { hint: 'Pass overwrite: true to replace it (a .bak backup is kept).' });
      }
      throw e;
    }
  }
  return { path: path.relative(root, abs).split(path.sep).join('/'), ...(backup ? { backup: path.relative(root, backup).split(path.sep).join('/') } : {}) };
}

export const toPosix = (p: string): string => p.split(path.sep).join('/');
