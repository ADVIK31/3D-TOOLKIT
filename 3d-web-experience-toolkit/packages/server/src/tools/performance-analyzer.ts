import * as net from 'node:net';
import {
  ToolkitError,
  assertUrlAllowed,
  checkRobots,
  defineTool,
  resolveProjectRoot,
  type ToolkitConfig,
} from '@3dx/core';
import { closeQuietly, createGuardedContext, detectBlockers, launchChromium, redirectViolations, tryImport } from '../lib/browser.js';
import { startEgressProxy } from '../lib/egress-proxy.js';
import { round } from '../lib/util.js';

interface Input {
  url: string;
  projectRoot: string;
  durationMs?: number;
  lighthouse?: boolean;
}

/** Installed before any page script: counts WebGL work. Self-contained (serialised by Playwright). */
function instrumentGl(): void {
  const stats = { draws: 0, triangles: 0, textures: 0, buffers: 0, programs: 0, framebuffers: 0, textureBytes: 0, contexts: [] as any[] };
  (window as any).__3dxPerf = stats;
  const origGet = HTMLCanvasElement.prototype.getContext as any;
  (HTMLCanvasElement.prototype as any).getContext = function (this: HTMLCanvasElement, type: string, ...rest: any[]) {
    const ctx = origGet.call(this, type, ...rest);
    if (ctx && /webgl/i.test(type) && !stats.contexts.includes(ctx)) stats.contexts.push(ctx);
    return ctx;
  };
  const TRIANGLES = 4;
  const patch = (proto: any): void => {
    if (!proto) return;
    const wrap = (name: string, record: (a: any[]) => void): void => {
      const orig = proto[name];
      if (typeof orig !== 'function') return;
      proto[name] = function (this: unknown, ...args: any[]) {
        try {
          record(args);
        } catch {
          /* never break the page */
        }
        return orig.apply(this, args);
      };
    };
    const draw = (mode: number, count: number, instances: number): void => {
      stats.draws++;
      if (mode === TRIANGLES) stats.triangles += (count / 3) * instances;
    };
    wrap('drawArrays', (a) => draw(a[0], a[2], 1));
    wrap('drawElements', (a) => draw(a[0], a[1], 1));
    wrap('drawArraysInstanced', (a) => draw(a[0], a[2], a[3]));
    wrap('drawElementsInstanced', (a) => draw(a[0], a[1], a[4]));
    wrap('createTexture', () => stats.textures++);
    wrap('createBuffer', () => stats.buffers++);
    wrap('createProgram', () => stats.programs++);
    wrap('createFramebuffer', () => stats.framebuffers++);
    wrap('texImage2D', (a) => {
      if (a[1] !== 0) return;
      const src = a[a.length - 1];
      const w = a.length >= 9 ? a[3] : (src?.videoWidth ?? src?.naturalWidth ?? src?.width ?? 0);
      const h = a.length >= 9 ? a[4] : (src?.videoHeight ?? src?.naturalHeight ?? src?.height ?? 0);
      stats.textureBytes += w * h * 4;
    });
    wrap('texStorage2D', (a) => (stats.textureBytes += a[3] * a[4] * 4));
  };
  patch((window as any).WebGLRenderingContext?.prototype);
  patch((window as any).WebGL2RenderingContext?.prototype);
}

/** Runs in the page: samples requestAnimationFrame for `duration` ms. */
function sampleFrames(duration: number): Promise<{ deltas: number[]; draws: number; triangles: number }> {
  return new Promise((resolve) => {
    const stats = (window as any).__3dxPerf;
    const d0 = stats.draws;
    const t0 = stats.triangles;
    const deltas: number[] = [];
    let start = 0;
    let last = 0;
    const tick = (now: number): void => {
      if (!start) start = now;
      else deltas.push(now - last);
      last = now;
      if (now - start < duration) requestAnimationFrame(tick);
      else resolve({ deltas, draws: stats.draws - d0, triangles: stats.triangles - t0 });
    };
    requestAnimationFrame(tick);
  });
}

function collectPageFacts() {
  const stats = (window as any).__3dxPerf;
  const gl = stats.contexts[0];
  let glInfo: Record<string, unknown> | null = null;
  if (gl) {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const canvas = gl.canvas as HTMLCanvasElement;
    glInfo = {
      renderer: String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
      vendor: String(gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR)),
      version: String(gl.getParameter(gl.VERSION)),
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      drawingBuffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
      cssSize: [canvas.clientWidth ?? 0, canvas.clientHeight ?? 0],
      antialias: !!gl.getContextAttributes()?.antialias,
    };
  }
  const resources = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).map((r) => ({
    url: r.name,
    bytes: r.transferSize || r.encodedBodySize || 0,
  }));
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  return {
    glInfo,
    counts: { glContexts: stats.contexts.length, textures: stats.textures, buffers: stats.buffers, programs: stats.programs, framebuffers: stats.framebuffers },
    textureBytes: stats.textureBytes as number,
    resources,
    domNodes: document.getElementsByTagName('*').length,
    canvases: document.getElementsByTagName('canvas').length,
    threeVersion: String((window as any).__THREE__ ?? ''),
    timing: nav ? { domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd), loadMs: Math.round(nav.loadEventEnd) } : null,
  };
}

export interface PerfSummary {
  fps: number;
  p95FrameMs: number;
  drawCallsPerFrame: number;
  trianglesPerFrame: number;
  textureUploadMB: number;
  assetBytes3d: number;
  transferBytes: number;
  jsHeapUsedMB: number;
  programs: number;
  softwareRenderer: boolean;
  hasWebgl: boolean;
  pixelRatio: number;
}

export function suggest(s: PerfSummary): string[] {
  const out: string[] = [];
  if (s.softwareRenderer) out.push('[info] Measured with a software WebGL renderer: FPS and frame times are NOT representative of real hardware. Re-measure on a target device.');
  if (!s.hasWebgl) out.push('[info] No WebGL context was created; 3D metrics are empty. Check that the scene actually mounted.');
  if (s.fps > 0 && s.fps < 30) out.push(`[high] Low frame rate (${round(s.fps, 1)} fps, measured). Profile the heaviest pass first.`);
  else if (s.p95FrameMs > 33) out.push(`[medium] Frame-time spikes: p95 ${round(s.p95FrameMs, 1)} ms (measured). Avoid per-frame allocations and main-thread work.`);
  if (s.drawCallsPerFrame > 200) out.push(`[${s.drawCallsPerFrame > 1000 ? 'high' : 'medium'}] ${Math.round(s.drawCallsPerFrame)} draw calls per frame (measured). Use InstancedMesh/BatchedMesh or merge static geometries.`);
  if (s.trianglesPerFrame > 500_000) out.push(`[medium] About ${Math.round(s.trianglesPerFrame / 1000)}k triangles per frame (estimated). Decimate meshes or add LODs.`);
  if (s.textureUploadMB > 128) out.push(`[${s.textureUploadMB > 256 ? 'high' : 'medium'}] About ${Math.round(s.textureUploadMB)} MB of texture uploads (estimated, RGBA8). Downscale textures or use KTX2/Basis.`);
  if (s.assetBytes3d > 5 * 1024 * 1024) out.push(`[medium] ${round(s.assetBytes3d / 1048576, 1)} MB of 3D assets (measured). Compress GLBs with meshopt or Draco.`);
  if (s.transferBytes > 10 * 1024 * 1024) out.push(`[medium] ${round(s.transferBytes / 1048576, 1)} MB transferred (measured). Lazy-load below-the-fold assets.`);
  if (s.jsHeapUsedMB > 200) out.push(`[medium] JS heap ${Math.round(s.jsHeapUsedMB)} MB (measured). Look for retained geometries/textures.`);
  if (s.programs > 30) out.push(`[low] ${s.programs} shader programs created (measured). Share materials to reduce compile stalls.`);
  if (s.pixelRatio > 2.05) out.push('[low] Drawing buffer exceeds 2x CSS size (measured). Cap dpr, e.g. dpr={[1, 2]}.');
  if (!out.some((x) => !x.startsWith('[info]'))) out.push('[info] No obvious bottlenecks in the sampled window (heuristic thresholds only).');
  const rank = (x: string): number => (x.startsWith('[high]') ? 0 : x.startsWith('[medium]') ? 1 : x.startsWith('[low]') ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** Optional Lighthouse pass. It drives Chromium itself, so it gets the egress proxy but not request interception. */
async function runLighthouse(url: string, config: ToolkitConfig): Promise<Record<string, unknown>> {
  const mod = await tryImport('lighthouse');
  if (!mod) throw new ToolkitError('DEPENDENCY_MISSING', 'lighthouse is not installed (npm install lighthouse)');
  const port = await freePort();
  const proxy = await startEgressProxy(config, []);
  const browser = await launchChromium(config, [`--remote-debugging-port=${port}`], { server: proxy.url, bypass: '<-loopback>' });
  try {
    const res = await (mod.default ?? mod)(url, { port, output: 'json', logLevel: 'error', onlyCategories: ['performance'] });
    const lhr = res?.lhr;
    if (!lhr) throw new ToolkitError('TOOL_FAILED', 'Lighthouse returned no report');
    const val = (id: string): number | null => lhr.audits?.[id]?.numericValue ?? null;
    return {
      performanceScore: lhr.categories?.performance?.score ?? null,
      firstContentfulPaintMs: val('first-contentful-paint'),
      largestContentfulPaintMs: val('largest-contentful-paint'),
      totalBlockingTimeMs: val('total-blocking-time'),
      cumulativeLayoutShift: val('cumulative-layout-shift'),
      speedIndexMs: val('speed-index'),
    };
  } finally {
    await closeQuietly(browser);
    await proxy.close();
  }
}

export const performanceAnalyzerTool = defineTool<Input, Record<string, unknown>>({
  name: 'performance_analyzer_3d',
  title: '3D Performance Analyzer',
  description:
    'Loads an allowlisted 3D page in headless Chromium and samples it: FPS and frame times, main-thread time, JS heap, WebGL draw calls/programs/GL info, resource sizes; then lists prioritised heuristic suggestions. Lighthouse is optional (lighthouse=true). ' +
    'Measured and estimated values are reported separately. Does NOT measure GPU memory (browsers do not expose it) or replace profiling on real target hardware; headless/software GL frame rates are not representative.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', format: 'uri' },
      projectRoot: { type: 'string' },
      durationMs: { type: 'number', minimum: 500, maximum: 10000, description: 'Sampling window (default 3000).' },
      lighthouse: { type: 'boolean', description: 'Also run Lighthouse (optional dependency).' },
    },
    required: ['url', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      metrics: { type: 'object' },
      suggestions: { type: 'array', items: { type: 'string' } },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['metrics'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  deterministic: false,
  dependencies: ['playwright (chromium)', 'lighthouse (optional)'],
  writes: false,
  timeoutMs: 180_000,
  async handler(input, ctx) {
    const { config } = ctx;
    resolveProjectRoot(input.projectRoot, config);
    const url = await assertUrlAllowed(input.url, config);
    const robots = await checkRobots(url, config);
    if (!robots.allowed) throw new ToolkitError('BLOCKED', `robots.txt disallows ${url.pathname} for this user agent`);
    const warnings: string[] = robots.warning ? [robots.warning] : [];
    const duration = input.durationMs ?? 3000;

    const browser = await launchChromium(config, ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader']);
    const blocked: string[] = [];
    let metrics: Record<string, unknown>;
    let summary: PerfSummary;
    try {
      // Animations must run to be measured, so reduced motion is deliberately NOT emulated here.
      const context = await createGuardedContext(browser, config, { viewport: { width: 1280, height: 800 }, reducedMotion: false, blocked });
      await context.addInitScript(instrumentGl);
      const page = await context.newPage();
      const res = await page.goto(url.href, { waitUntil: 'load', timeout: config.limits.browserTimeoutMs }).catch(async (e: Error) => {
        if ((await redirectViolations(context)).length) throw new ToolkitError('URL_FORBIDDEN', 'A redirect left the allowlist.');
        throw e;
      });
      if ((await redirectViolations(context)).length) throw new ToolkitError('URL_FORBIDDEN', 'A redirect left the allowlist.');
      if (!res || res.status() >= 400) throw new ToolkitError('TOOL_FAILED', `Page responded with HTTP ${res?.status() ?? 'no response'}`);
      const walls = await page.evaluate(detectBlockers);
      if (walls.captcha || walls.login) throw new ToolkitError('BLOCKED', 'Login/CAPTCHA wall detected; not bypassed.');
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
      await page.waitForTimeout(500);

      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      const read = async (): Promise<Record<string, number>> =>
        Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
      const before = await read();
      const sample = await page.evaluate(sampleFrames, duration);
      const after = await read();
      const facts = await page.evaluate(collectPageFacts);

      const frames = sample.deltas.length;
      const total = sample.deltas.reduce((a, b) => a + b, 0);
      const sorted = [...sample.deltas].sort((a, b) => a - b);
      const fps = total > 0 ? (frames * 1000) / total : 0;
      const p95 = sorted[Math.min(frames - 1, Math.floor(frames * 0.95))] ?? 0;
      const transferBytes = facts.resources.reduce((a, r) => a + r.bytes, 0);
      const assetBytes3d = facts.resources.filter((r) => /\.(glb|gltf|bin|ktx2|hdr|exr|fbx|obj)(\?|#|$)/i.test(r.url)).reduce((a, r) => a + r.bytes, 0);
      const gl = facts.glInfo as { renderer?: string; drawingBuffer?: number[]; cssSize?: number[] } | null;

      summary = {
        fps,
        p95FrameMs: p95,
        drawCallsPerFrame: frames ? sample.draws / frames : 0,
        trianglesPerFrame: frames ? sample.triangles / frames : 0,
        textureUploadMB: facts.textureBytes / 1048576,
        assetBytes3d,
        transferBytes,
        jsHeapUsedMB: (after.JSHeapUsedSize ?? 0) / 1048576,
        programs: facts.counts.programs,
        softwareRenderer: /swiftshader|llvmpipe|software/i.test(gl?.renderer ?? ''),
        hasWebgl: !!gl,
        pixelRatio: gl?.drawingBuffer?.[0] && gl.cssSize?.[0] ? gl.drawingBuffer[0] / gl.cssSize[0] : 1,
      };
      const delta = (k: string): number => round(((after[k] ?? 0) - (before[k] ?? 0)) * 1000, 1);
      metrics = {
        measured: {
          fps: round(fps, 1),
          frames,
          sampleMs: round(total, 0),
          avgFrameMs: frames ? round(total / frames, 2) : 0,
          p95FrameMs: round(p95, 2),
          longFrames: sample.deltas.filter((d) => d > 33.4).length,
          mainThreadBusyMs: delta('TaskDuration'),
          scriptMs: delta('ScriptDuration'),
          layoutMs: delta('LayoutDuration'),
          jsHeapUsedMB: round(summary.jsHeapUsedMB, 1),
          domNodes: facts.domNodes,
          canvases: facts.canvases,
          drawCallsPerFrame: round(summary.drawCallsPerFrame, 1),
          ...facts.counts,
          requests: facts.resources.length,
          transferBytes,
          assetBytes3d,
          largestResources: [...facts.resources].sort((a, b) => b.bytes - a.bytes).slice(0, 5),
          timing: facts.timing,
        },
        estimated: {
          trianglesPerFrame: Math.round(summary.trianglesPerFrame),
          textureUploadMB: round(summary.textureUploadMB, 1),
        },
        gl: facts.glInfo,
        environment: { headless: true, viewport: '1280x800', threeVersion: facts.threeVersion || null, reducedMotion: false, blockedRequests: blocked.length },
      };
    } finally {
      await closeQuietly(browser);
    }

    if (input.lighthouse) {
      try {
        metrics.lighthouse = await runLighthouse(url.href, config);
      } catch (e) {
        warnings.push(`Lighthouse skipped: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    if (blocked.length) warnings.push(`${blocked.length} request(s) blocked by policy, e.g. ${blocked[0]}`);
    return { metrics, suggestions: suggest(summary), ...(warnings.length ? { warnings } : {}) };
  },
});
