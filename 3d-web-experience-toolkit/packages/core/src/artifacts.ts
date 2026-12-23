import * as path from 'node:path';
import type { ToolkitConfig } from './config.js';
import { writeFileSafe } from './fs-safe.js';

export interface ArtifactRef {
  /** Relative file path (writes enabled) or a data URL (writes disabled); null when the artifact had to be dropped. */
  ref: string | null;
  storage: 'file' | 'inline' | 'dropped';
  bytes: number;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'artifact';

/**
 * Hands generated binaries (screenshots, video frames) back to the caller without violating the read-only default:
 * with writes enabled they go to <projectRoot>/<outputDir>/<tool>/; otherwise small ones are returned as data URLs.
 */
export class ArtifactSink {
  private counter = 0;
  readonly warnings: string[] = [];
  private readonly stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);

  constructor(
    private readonly opts: { config: ToolkitConfig; projectRoot: string; tool: string },
  ) {}

  async emit(name: string, data: Buffer, mime: string): Promise<ArtifactRef> {
    const { config, projectRoot, tool } = this.opts;
    const ext = mime === 'image/png' ? 'png' : mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1] ?? 'bin';
    if (config.writeOutputs) {
      const rel = path.posix.join(config.outputDir, tool, `${this.stamp}-${String(++this.counter).padStart(2, '0')}-${slug(name)}.${ext}`);
      const written = await writeFileSafe(projectRoot, rel, data, config);
      return { ref: written.path, storage: 'file', bytes: data.length };
    }
    if (data.length <= config.limits.maxInlineArtifactBytes) {
      return { ref: `data:${mime};base64,${data.toString('base64')}`, storage: 'inline', bytes: data.length };
    }
    this.warnings.push(
      `Artifact "${name}" is ${data.length} bytes, too large to return inline while writes are disabled; enable --write-outputs to save it to disk.`,
    );
    return { ref: null, storage: 'dropped', bytes: data.length };
  }
}
