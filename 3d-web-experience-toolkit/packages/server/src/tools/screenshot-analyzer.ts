import {
  ToolkitError,
  deltaE,
  defineTool,
  resolveProjectRoot,
  toHex,
  withTimeout,
} from '@3dx/core';
import { tryImport } from '../lib/browser.js';
import { loadImageInput } from '../lib/image.js';

interface Input {
  imagePath: string;
  detectText?: boolean;
  projectRoot: string;
}

type Vec = [number, number, number];
interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
  meanColor: string;
}

const dist = (a: Vec, b: Vec): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

/** Splits a 1-D sequence of colours into runs whose colour stays within `thr` of the run's running mean. */
export function segmentRuns(colors: Vec[], thr: number, minLen: number): Array<[number, number]> {
  if (colors.length === 0) return [];
  const runs: Array<{ start: number; end: number; sum: Vec; n: number }> = [];
  let cur = { start: 0, end: 1, sum: [...colors[0]!] as Vec, n: 1 };
  for (let i = 1; i < colors.length; i++) {
    const mean: Vec = [cur.sum[0] / cur.n, cur.sum[1] / cur.n, cur.sum[2] / cur.n];
    if (dist(mean, colors[i]!) > thr) {
      runs.push(cur);
      cur = { start: i, end: i + 1, sum: [...colors[i]!] as Vec, n: 1 };
    } else {
      cur.end = i + 1;
      cur.n++;
      cur.sum = [cur.sum[0] + colors[i]![0], cur.sum[1] + colors[i]![1], cur.sum[2] + colors[i]![2]];
    }
  }
  runs.push(cur);
  // merge runs shorter than minLen into the closest-coloured neighbour
  let changed = true;
  while (changed && runs.length > 1) {
    changed = false;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]!;
      if (r.end - r.start >= minLen) continue;
      const mean: Vec = [r.sum[0] / r.n, r.sum[1] / r.n, r.sum[2] / r.n];
      const cand = [i - 1, i + 1].filter((j) => j >= 0 && j < runs.length);
      const best = cand.sort((a, b) => dist(mean, [runs[a]!.sum[0] / runs[a]!.n, runs[a]!.sum[1] / runs[a]!.n, runs[a]!.sum[2] / runs[a]!.n]) - dist(mean, [runs[b]!.sum[0] / runs[b]!.n, runs[b]!.sum[1] / runs[b]!.n, runs[b]!.sum[2] / runs[b]!.n]))[0]!;
      const t = runs[best]!;
      t.start = Math.min(t.start, r.start);
      t.end = Math.max(t.end, r.end);
      t.sum = [t.sum[0] + r.sum[0], t.sum[1] + r.sum[1], t.sum[2] + r.sum[2]];
      t.n += r.n;
      runs.splice(i, 1);
      changed = true;
      break;
    }
  }
  return runs.map((r) => [r.start, r.end]);
}

/** Pure function over an RGB raster: band/column segmentation by background colour. Exported for tests. */
export function detectRegions(rgb: Buffer, W: number, H: number, fullW: number, fullH: number): Region[] {
  const px = (x: number, y: number, c: number): number => rgb[(y * W + x) * 3 + c]!;
  const rowColors: Vec[] = [];
  for (let y = 0; y < H; y++) {
    const r: number[] = [], g: number[] = [], b: number[] = [];
    for (let x = 0; x < W; x++) {
      r.push(px(x, y, 0));
      g.push(px(x, y, 1));
      b.push(px(x, y, 2));
    }
    rowColors.push([median(r), median(g), median(b)]);
  }
  const bands = segmentRuns(rowColors, 24, Math.max(3, Math.round(H * 0.03)));
  const sx = fullW / W, sy = fullH / H;
  const regions: Region[] = [];
  for (const [y0, y1] of bands) {
    const colColors: Vec[] = [];
    for (let x = 0; x < W; x++) {
      const r: number[] = [], g: number[] = [], b: number[] = [];
      for (let y = y0; y < y1; y++) {
        r.push(px(x, y, 0));
        g.push(px(x, y, 1));
        b.push(px(x, y, 2));
      }
      colColors.push([median(r), median(g), median(b)]);
    }
    const cols = segmentRuns(colColors, 24, Math.max(3, Math.round(W * 0.05)));
    for (const [x0, x1] of cols) {
      const slice = colColors.slice(x0, x1);
      const mean: Vec = [median(slice.map((c) => c[0])), median(slice.map((c) => c[1])), median(slice.map((c) => c[2]))];
      regions.push({
        x: Math.round(x0 * sx),
        y: Math.round(y0 * sy),
        w: Math.round((x1 - x0) * sx),
        h: Math.round((y1 - y0) * sy),
        meanColor: toHex({ r: mean[0], g: mean[1], b: mean[2] }),
      });
    }
  }
  return regions.sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 32).sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Pure function: 4-bit-per-channel histogram, then greedy selection of perceptually distinct colours. */
export function dominantColors(rgb: Buffer, count = 6): string[] {
  const bins = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i + 2 < rgb.length; i += 3) {
    const key = ((rgb[i]! >> 4) << 8) | ((rgb[i + 1]! >> 4) << 4) | (rgb[i + 2]! >> 4);
    const e = bins.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    e.n++;
    e.r += rgb[i]!;
    e.g += rgb[i + 1]!;
    e.b += rgb[i + 2]!;
    bins.set(key, e);
  }
  const sorted = [...bins.values()].sort((a, b) => b.n - a.n).map((e) => ({ r: e.r / e.n, g: e.g / e.n, b: e.b / e.n }));
  const picked: Array<{ r: number; g: number; b: number }> = [];
  for (const c of sorted) {
    if (picked.every((p) => deltaE(p, c) > 12)) picked.push(c);
    if (picked.length >= count) break;
  }
  return picked.map(toHex);
}

export const screenshotAnalyzerTool = defineTool<Input, Record<string, unknown>>({
  name: 'screenshot_analyzer',
  title: 'Screenshot Analyzer',
  description:
    'Measures an image inside projectRoot: width/height, dominant colours, heuristic layout regions (background-colour bands/columns), and optional OCR text. ' +
    'Pure image processing: it does NOT label regions semantically (header/hero/CTA) or interpret the UI; regions are geometric heuristics. OCR needs the optional tesseract.js package.',
  inputSchema: {
    type: 'object',
    properties: {
      imagePath: { type: 'string', description: 'Image file relative to projectRoot (png/jpg/webp/gif/avif), or a base64 image data URL.' },
      detectText: { type: 'boolean', description: 'Run OCR (optional dependency).' },
      projectRoot: { type: 'string' },
    },
    required: ['imagePath', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      width: { type: 'number' },
      height: { type: 'number' },
      format: { type: 'string' },
      regions: {
        type: 'array',
        items: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' }, meanColor: { type: 'string' } },
        },
      },
      dominantColors: { type: 'array', items: { type: 'string' } },
      textBlocks: { type: 'array', items: { type: 'string' } },
      notes: { type: 'array', items: { type: 'string' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['width', 'height'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: ['sharp', 'tesseract.js (optional, OCR)'],
  writes: false,
  timeoutMs: 60_000,
  async handler(input, ctx) {
    const { config } = ctx;
    const root = resolveProjectRoot(input.projectRoot, config);
    const buf = await loadImageInput(root, input.imagePath, config.limits.maxImageBytes);
    const sharpMod = await tryImport('sharp');
    if (!sharpMod) throw new ToolkitError('DEPENDENCY_MISSING', 'sharp is not installed.', { hint: 'Run: npm install sharp' });
    const sharp = sharpMod.default ?? sharpMod;
    const warnings: string[] = [];

    return withTimeout(
      (async () => {
        let meta;
        try {
          meta = await sharp(buf, { limitInputPixels: 100_000_000, failOn: 'error' }).metadata();
        } catch (e) {
          throw new ToolkitError('INVALID_INPUT', `Image could not be decoded: ${(e as Error).message}`);
        }
        const width: number = meta.width ?? 0;
        const height: number = meta.height ?? 0;
        if (!width || !height) throw new ToolkitError('INVALID_INPUT', 'Image has no dimensions');

        const W = Math.min(160, width);
        const H = Math.max(1, Math.min(480, Math.round((height * W) / width)));
        const { data } = await sharp(buf, { limitInputPixels: 100_000_000 })
          .flatten({ background: '#ffffff' })
          .removeAlpha()
          .resize(W, H, { fit: 'fill' })
          .raw()
          .toBuffer({ resolveWithObject: true });

        const out: Record<string, unknown> = {
          width,
          height,
          format: meta.format ?? 'unknown',
          regions: detectRegions(data, W, H, width, height),
          dominantColors: dominantColors(data),
          notes: ['regions are geometric colour-band heuristics, not semantic UI labels'],
        };

        if (input.detectText) {
          const tess = await tryImport('tesseract.js');
          if (!tess) {
            warnings.push('OCR skipped: tesseract.js is not installed (npm install tesseract.js).');
          } else {
            try {
              const createWorker = tess.createWorker ?? tess.default?.createWorker;
              const worker = await createWorker('eng', 1, process.env.TESSDATA_PATH ? { langPath: process.env.TESSDATA_PATH, gzip: false } : {});
              try {
                const res = await worker.recognize(buf);
                const lines: string[] = Array.isArray(res.data?.lines) && res.data.lines.length
                  ? res.data.lines.map((l: { text: string }) => l.text)
                  : String(res.data?.text ?? '').split(/\n{2,}|\n/);
                out.textBlocks = lines.map((t) => t.trim()).filter(Boolean).slice(0, 500);
              } finally {
                await worker.terminate();
              }
            } catch (e) {
              warnings.push(`OCR failed: ${(e as Error).message.split('\n')[0]}`);
            }
          }
        }
        if (warnings.length) out.warnings = warnings;
        return out;
      })(),
      45_000,
      'screenshot_analyzer',
    );
  },
});
