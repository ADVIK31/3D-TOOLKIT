import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ArtifactSink,
  ToolkitError,
  defineTool,
  findExecutable,
  resolveInside,
  resolveProjectRoot,
  runCommand,
} from '@3dx/core';
import { round } from '../lib/util.js';

interface Input {
  videoPath: string;
  frames?: number;
  projectRoot: string;
}

function parseRate(r: string | undefined): number {
  if (!r) return 0;
  const [a, b] = r.split('/').map(Number);
  if (!a || !b) return 0;
  return round(a / b, 3);
}

export const videoAnalyzerTool = defineTool<Input, Record<string, unknown>>({
  name: 'video_analyzer',
  title: 'Video Analyzer',
  description:
    'Reads a video inside projectRoot with ffprobe and extracts N evenly spaced JPEG frames with ffmpeg (default 5, max 100). Returns duration, resolution, frame rate and the frames ' +
    '(files under the output directory when writes are enabled, otherwise inline data URLs). Does NOT understand motion or content: hand the frames to a vision-capable model. ' +
    'Rejects files over 100 MB or above 4K by default. Requires the ffmpeg and ffprobe binaries.',
  inputSchema: {
    type: 'object',
    properties: {
      videoPath: { type: 'string' },
      frames: { type: 'number', minimum: 1, maximum: 100, description: 'Number of frames to extract (default 5).' },
      projectRoot: { type: 'string' },
    },
    required: ['videoPath', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      durationSec: { type: 'number' },
      resolution: { type: 'string' },
      frameRate: { type: 'number' },
      codec: { type: 'string' },
      frameImages: { type: 'array', items: { type: 'string' } },
      frameTimesSec: { type: 'array', items: { type: 'number' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['durationSec', 'frameImages'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: ['ffmpeg', 'ffprobe'],
  writes: true,
  timeoutMs: 180_000,
  async handler(input, ctx) {
    const { config, signal } = ctx;
    const root = resolveProjectRoot(input.projectRoot, config);
    const file = resolveInside(root, input.videoPath, { mustExist: true });
    const st = await fs.promises.stat(file);
    if (!st.isFile()) throw new ToolkitError('NOT_FOUND', 'videoPath is not a file');
    if (st.size > config.limits.maxVideoBytes) {
      throw new ToolkitError('LIMIT_EXCEEDED', `Video is ${st.size} bytes; limit is ${config.limits.maxVideoBytes}`);
    }
    const ffprobe = findExecutable(config.ffprobePath ?? 'ffprobe');
    const ffmpeg = findExecutable(config.ffmpegPath ?? 'ffmpeg');
    if (!ffprobe || !ffmpeg) {
      throw new ToolkitError('DEPENDENCY_MISSING', 'FFmpeg not installed (ffmpeg and ffprobe must be on PATH).', {
        hint: 'Install FFmpeg, or set FFMPEG_PATH / FFPROBE_PATH.',
      });
    }

    const probe = await runCommand(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {
      timeoutMs: 20_000,
      signal,
    });
    if (probe.code !== 0) throw new ToolkitError('INVALID_INPUT', `ffprobe could not read this file: ${probe.stderr.split('\n')[0] ?? 'unknown error'}`);
    let info: { format?: { duration?: string }; streams?: Array<Record<string, any>> };
    try {
      info = JSON.parse(probe.stdout);
    } catch {
      throw new ToolkitError('TOOL_FAILED', 'ffprobe returned unparseable output');
    }
    const v = info.streams?.find((s) => s.codec_type === 'video');
    if (!v) throw new ToolkitError('INVALID_INPUT', 'File contains no video stream');
    const width = Number(v.width) || 0;
    const height = Number(v.height) || 0;
    if (width * height > config.limits.maxVideoPixels) {
      throw new ToolkitError('LIMIT_EXCEEDED', `Resolution ${width}x${height} exceeds the ${config.limits.maxVideoPixels}-pixel limit`);
    }
    const duration = Number(info.format?.duration ?? v.duration) || 0;
    const frameRate = parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate);

    const n = Math.min(Math.max(1, Math.floor(input.frames ?? 5)), config.limits.maxFrames);
    const times = Array.from({ length: n }, (_, i) => (duration > 0 ? round((duration * (i + 0.5)) / n, 3) : 0));
    const sink = new ArtifactSink({ config, projectRoot: root, tool: 'video_analyzer' });
    const warnings: string[] = [];
    const frameImages: string[] = [];
    const frameTimesSec: number[] = [];

    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), '3dx-frames-'));
    try {
      for (let i = 0; i < times.length; i++) {
        if (signal.aborted) break;
        const out = path.join(tmp, `f${i}.jpg`);
        const r = await runCommand(
          ffmpeg,
          ['-v', 'error', '-ss', String(times[i]), '-i', file, '-frames:v', '1', '-vf', 'scale=min(640\\,iw):-2', '-q:v', '4', '-y', out],
          { timeoutMs: 20_000, signal },
        );
        if (r.code !== 0 || !fs.existsSync(out)) {
          warnings.push(`Frame ${i + 1} at ${times[i]}s could not be extracted${r.timedOut ? ' (timeout)' : ''}.`);
          continue;
        }
        const art = await sink.emit(`frame-${i + 1}`, await fs.promises.readFile(out), 'image/jpeg');
        if (art.ref) {
          frameImages.push(art.ref);
          frameTimesSec.push(times[i]!);
        }
      }
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
    warnings.push(...sink.warnings);
    return {
      durationSec: round(duration, 3),
      resolution: `${width}x${height}`,
      frameRate,
      codec: String(v.codec_name ?? ''),
      frameImages,
      frameTimesSec,
      ...(warnings.length ? { warnings } : {}),
    };
  },
});
