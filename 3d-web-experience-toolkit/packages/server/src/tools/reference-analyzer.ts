import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import {
  ArtifactSink,
  ToolkitError,
  assertUrlAllowed,
  checkRobots,
  defineTool,
  extractStaticFacts,
  normalizeHex,
  parseHtml,
  readFileLimited,
  resolveInside,
  resolveProjectRoot,
  toPosix,
  type HtmlNode,
  type ToolContext,
} from '@3dx/core';
import { LOCAL_ORIGIN, closeQuietly, createGuardedContext, detectBlockers, launchChromium, redirectViolations, unlocalize } from '../lib/browser.js';

interface Input {
  url?: string;
  htmlPath?: string;
  projectRoot: string;
  allowLocal?: boolean;
}

interface DomNodeOut {
  tag: string;
  id?: string;
  classes?: string[];
  box?: { x: number; y: number; w: number; h: number };
  text?: string;
  children?: DomNodeOut[];
}

interface Extraction {
  rootNode: DomNodeOut;
  colors: Array<{ color: string; elements: number; properties: string[] }>;
  fonts: Array<{ fontFamily: string; fontSize: string; fontWeight: string; elements: number }>;
  assets: { images: string[]; scripts: string[]; stylesheets: string[] };
  meta: { title: string; lang: string; viewport: string; description: string; canvasCount: number; nodeCount: number; truncated: boolean };
}

/** Runs inside the page. Must stay self-contained (it is serialised by Playwright). */
function extractDom(opts: { maxNodes: number; maxDepth: number }): Extraction {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const cache = new Map<string, string | null>();
  let ctx2d: CanvasRenderingContext2D | null = null;
  const hex = (n: number): string => Math.round(n).toString(16).padStart(2, '0');
  const toHex = (value: string): string | null => {
    if (!value) return null;
    const hit = cache.get(value);
    if (hit !== undefined) return hit;
    let out: string | null = null;
    const m = value.match(/^rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)(?:[,\s/]+(\d*\.?\d+%?))?\s*\)$/);
    if (m) {
      const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      if (a > 0) out = '#' + hex(parseFloat(m[1]!)) + hex(parseFloat(m[2]!)) + hex(parseFloat(m[3]!));
    } else {
      try {
        if (!ctx2d) {
          const c = document.createElement('canvas');
          c.width = c.height = 1;
          ctx2d = c.getContext('2d', { willReadFrequently: true });
        }
        if (ctx2d) {
          ctx2d.clearRect(0, 0, 1, 1);
          ctx2d.fillStyle = '#000';
          ctx2d.fillStyle = value;
          ctx2d.fillRect(0, 0, 1, 1);
          const d = ctx2d.getImageData(0, 0, 1, 1).data;
          if (d[3]! > 0) out = '#' + hex(d[0]!) + hex(d[1]!) + hex(d[2]!);
        }
      } catch {
        out = null;
      }
    }
    cache.set(value, out);
    return out;
  };

  const colorMap = new Map<string, { n: number; props: Set<string> }>();
  const fontMap = new Map<string, { family: string; size: string; weight: string; n: number }>();
  const bgImages = new Set<string>();
  let count = 0;
  let truncated = false;
  const sx = window.scrollX;
  const sy = window.scrollY;

  const addColor = (value: string, prop: string): void => {
    const h = toHex(value);
    if (!h) return;
    const e = colorMap.get(h) ?? { n: 0, props: new Set<string>() };
    e.n++;
    e.props.add(prop);
    colorMap.set(h, e);
  };

  const visit = (el: Element, depth: number): DomNodeOut | null => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return null;
    count++;
    const r = el.getBoundingClientRect();
    const out: DomNodeOut = { tag: el.tagName.toLowerCase() };
    if (el.id) out.id = el.id.slice(0, 80);
    if (el.classList.length) out.classes = Array.from(el.classList).slice(0, 8);
    if (r.width > 0 || r.height > 0) out.box = { x: Math.round(r.x + sx), y: Math.round(r.y + sy), w: Math.round(r.width), h: Math.round(r.height) };
    let own = '';
    el.childNodes.forEach((c) => {
      if (c.nodeType === 3) own += c.textContent ?? '';
    });
    own = own.replace(/\s+/g, ' ').trim();
    if (own) {
      out.text = own.slice(0, 80);
      addColor(cs.color, 'color');
      const key = `${cs.fontFamily}|${cs.fontSize}|${cs.fontWeight}`;
      const f = fontMap.get(key) ?? { family: cs.fontFamily, size: cs.fontSize, weight: cs.fontWeight, n: 0 };
      f.n++;
      fontMap.set(key, f);
    }
    addColor(cs.backgroundColor, 'background-color');
    if (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none') addColor(cs.borderTopColor, 'border-color');
    if (cs.backgroundImage && cs.backgroundImage !== 'none') {
      for (const m of cs.backgroundImage.matchAll(/url\(["']?([^"')]+)["']?\)/g)) if (!m[1]!.startsWith('data:')) bgImages.add(new URL(m[1]!, document.baseURI).href);
    }
    if (depth >= opts.maxDepth) {
      if (el.children.length) truncated = true;
      return out;
    }
    const kids: DomNodeOut[] = [];
    for (const child of Array.from(el.children)) {
      if (SKIP.has(child.tagName)) continue;
      if (count >= opts.maxNodes) {
        truncated = true;
        break;
      }
      const k = visit(child, depth + 1);
      if (k) kids.push(k);
    }
    if (kids.length) out.children = kids;
    return out;
  };

  const rootNode = visit(document.body, 0) ?? { tag: 'body' };
  const abs = (u: string): string => {
    try {
      return new URL(u, document.baseURI).href;
    } catch {
      return u;
    }
  };
  const images = new Set<string>(bgImages);
  document.querySelectorAll('img').forEach((i) => (i.currentSrc || i.src) && images.add(abs(i.currentSrc || i.src)));
  document.querySelectorAll('source[srcset], img[srcset]').forEach((s) => {
    for (const part of (s.getAttribute('srcset') ?? '').split(',')) {
      const u = part.trim().split(/\s+/)[0];
      if (u) images.add(abs(u));
    }
  });
  document.querySelectorAll('video[poster]').forEach((v) => images.add(abs(v.getAttribute('poster')!)));
  document.querySelectorAll('link[rel~="icon"]').forEach((l) => l.getAttribute('href') && images.add(abs(l.getAttribute('href')!)));
  const scripts = Array.from(document.querySelectorAll('script[src]')).map((s) => abs(s.getAttribute('src')!));
  const stylesheets = Array.from(document.querySelectorAll('link[rel~="stylesheet"][href]')).map((l) => abs(l.getAttribute('href')!));
  const meta = (name: string): string => document.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? '';

  return {
    rootNode,
    colors: [...colorMap.entries()]
      .sort((a, b) => b[1].n - a[1].n)
      .slice(0, 60)
      .map(([color, v]) => ({ color, elements: v.n, properties: [...v.props].sort() })),
    fonts: [...fontMap.values()]
      .sort((a, b) => b.n - a.n)
      .slice(0, 40)
      .map((f) => ({ fontFamily: f.family, fontSize: f.size, fontWeight: f.weight, elements: f.n })),
    assets: { images: [...images].slice(0, 500), scripts: [...new Set(scripts)].slice(0, 300), stylesheets: [...new Set(stylesheets)].slice(0, 100) },
    meta: {
      title: document.title,
      lang: document.documentElement.lang,
      viewport: meta('viewport'),
      description: meta('description'),
      canvasCount: document.querySelectorAll('canvas').length,
      nodeCount: count,
      truncated,
    },
  };
}

function staticTree(n: HtmlNode, depth = 0): DomNodeOut {
  const out: DomNodeOut = { tag: n.tag };
  if (n.id) out.id = n.id;
  if (n.classes?.length) out.classes = n.classes.slice(0, 8);
  if (n.text && n.tag !== 'script' && n.tag !== 'style') out.text = n.text.slice(0, 80);
  if (depth < 64 && n.children.length) {
    const kids = n.children.filter((c) => c.tag !== 'script' && c.tag !== 'style').map((c) => staticTree(c, depth + 1));
    if (kids.length) out.children = kids;
  }
  return out;
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    rootNode: { type: 'object' },
    styles: { type: 'array', items: { type: 'object' } },
    screenshot: { type: 'string' },
    assets: {
      type: 'object',
      properties: {
        images: { type: 'array', items: { type: 'string' } },
        scripts: { type: 'array', items: { type: 'string' } },
        stylesheets: { type: 'array', items: { type: 'string' } },
      },
    },
    metadata: { type: 'object' },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['rootNode'],
  additionalProperties: false,
} as const;

export const referenceAnalyzerTool = defineTool<Input, Record<string, unknown>>({
  name: 'reference_analyzer',
  title: 'Reference Analyzer',
  description:
    'Loads an allowlisted URL (or a local HTML file inside projectRoot) in headless Chromium and returns deterministic facts: DOM tree with bounding boxes, computed colour/font usage, asset URLs, page metadata and a screenshot. ' +
    'Respects robots.txt, refuses login/CAPTCHA walls, never submits forms. Does NOT interpret what the design means or guess a brand\'s purpose; that is left to the agent. ' +
    'Without Playwright it falls back to static HTML parsing for htmlPath only (no computed styles, boxes or screenshot).',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', format: 'uri', description: 'Page to analyse (http/https on the allowlist; file:// only with allowLocal on both the call and the server).' },
      htmlPath: { type: 'string', description: 'Local HTML file, relative to projectRoot.' },
      projectRoot: { type: 'string' },
      allowLocal: { type: 'boolean', description: 'Permit file:// URLs for local dev. Honoured only if the operator also enabled --allow-local.' },
    },
    required: ['projectRoot'],
    additionalProperties: false,
  },
  outputSchema: OUTPUT_SCHEMA as never,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  deterministic: true,
  dependencies: ['playwright (chromium)'],
  writes: true,
  async handler(input, ctx: ToolContext) {
    const { config } = ctx;
    const root = resolveProjectRoot(input.projectRoot, config);
    if ((input.url ? 1 : 0) + (input.htmlPath ? 1 : 0) !== 1) {
      throw new ToolkitError('INVALID_INPUT', 'Provide exactly one of "url" or "htmlPath".');
    }
    const warnings: string[] = [];
    let htmlRel: string | undefined;
    let remote: URL | undefined;

    if (input.htmlPath) {
      htmlRel = toPosix(path.relative(root, resolveInside(root, input.htmlPath, { mustExist: true })));
    } else {
      const raw = input.url!;
      if (/^file:/i.test(raw)) {
        if (!(input.allowLocal && config.allowLocal)) {
          throw new ToolkitError('URL_FORBIDDEN', 'file:// URLs need allowLocal=true on the call AND --allow-local on the server.');
        }
        htmlRel = toPosix(path.relative(root, resolveInside(root, fileURLToPath(raw), { mustExist: true })));
      } else {
        remote = await assertUrlAllowed(raw, config);
        const robots = await checkRobots(remote, config);
        if (robots.warning) warnings.push(robots.warning);
        if (!robots.allowed) throw new ToolkitError('BLOCKED', `robots.txt disallows fetching ${remote.pathname} for this user agent`);
      }
    }

    let browser = null;
    try {
      browser = await launchChromium(config);
    } catch (e) {
      if (!(e instanceof ToolkitError && e.code === 'DEPENDENCY_MISSING' && htmlRel)) throw e;
      warnings.push(`${e.message} Falling back to static HTML analysis (no computed styles, bounding boxes or screenshot).`);
    }

    if (!browser) {
      const html = (await readFileLimited(resolveInside(root, htmlRel!, { mustExist: true }), config.limits.maxHtmlBytes)).toString('utf8');
      const parsed = parseHtml(html);
      const facts = extractStaticFacts(parsed);
      const colors = new Map<string, number>();
      for (const [c, n] of Object.entries(facts.colors)) {
        const h = normalizeHex(c);
        if (h) colors.set(h, (colors.get(h) ?? 0) + n);
      }
      const body = parsed.root.children.flatMap((c) => (c.tag === 'html' ? c.children : [c])).find((c) => c.tag === 'body');
      if (parsed.truncated) warnings.push('Document exceeded parser limits; tree truncated.');
      return {
        rootNode: staticTree(body ?? parsed.root),
        styles: [
          ...[...colors.entries()].map(([color, elements]) => ({ kind: 'color', color, elements, properties: ['declared'] })),
          ...Object.entries(facts.fonts).map(([fontFamily, elements]) => ({ kind: 'font', fontFamily, elements })),
        ],
        assets: { images: facts.images, scripts: facts.scripts, stylesheets: facts.stylesheets },
        metadata: { mode: 'static', source: htmlRel, title: facts.title ?? '', lang: facts.lang ?? '', viewport: facts.viewport ?? '', description: facts.description ?? '', nodeCount: parsed.nodeCount },
        warnings,
      };
    }

    const blocked: string[] = [];
    const seen = new Set<string>();
    try {
      const context = await createGuardedContext(browser, config, {
        viewport: { width: 1280, height: 800 },
        reducedMotion: true,
        localRoot: htmlRel ? root : undefined,
        blocked,
      });
      const page = await context.newPage();
      page.on('response', (r) => {
        const t = r.request().resourceType();
        if (['image', 'script', 'stylesheet', 'font', 'media'].includes(t) && seen.size < 1000) seen.add(`${t}|${r.url()}`);
      });
      const target = htmlRel ? `${LOCAL_ORIGIN}/${htmlRel.split('/').map(encodeURIComponent).join('/')}` : remote!.href;
      const assertStayedAllowed = async (): Promise<void> => {
        const bad = await redirectViolations(context);
        if (bad.length) throw new ToolkitError('URL_FORBIDDEN', `A redirect left the allowlist: ${bad[0]}`);
      };
      let response;
      try {
        response = await page.goto(target, { waitUntil: 'load', timeout: config.limits.browserTimeoutMs });
      } catch (e) {
        await assertStayedAllowed();
        throw e;
      }
      await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => undefined);
      await assertStayedAllowed();
      const status = response?.status() ?? 0;
      if (status === 401 || status === 403) throw new ToolkitError('BLOCKED', `Page requires authentication or forbids access (HTTP ${status}); the tool does not bypass logins.`);
      if (status >= 400) throw new ToolkitError('TOOL_FAILED', `Page responded with HTTP ${status}`);
      const walls = await page.evaluate(detectBlockers);
      if (walls.captcha) throw new ToolkitError('BLOCKED', 'A CAPTCHA/bot challenge was detected; the tool does not bypass it.');
      if (walls.login) throw new ToolkitError('BLOCKED', 'A login form was detected; the tool does not authenticate.');

      const dom = await page.evaluate(extractDom, { maxNodes: 2000, maxDepth: 40 });
      const sink = new ArtifactSink({ config, projectRoot: root, tool: 'reference_analyzer' });
      let screenshot: string | undefined;
      try {
        const png = await page.screenshot({ type: 'png', animations: 'disabled', caret: 'hide', timeout: 15_000 });
        const art = await sink.emit(htmlRel ?? remote!.hostname, png, 'image/png');
        if (art.ref) screenshot = art.ref;
      } catch (e) {
        warnings.push(`Screenshot failed: ${(e as Error).message.split('\n')[0]}`);
      }
      warnings.push(...sink.warnings);
      if (dom.meta.truncated) warnings.push('DOM exceeded node/depth limits; tree truncated.');
      if (blocked.length) warnings.push(`${blocked.length} request(s) blocked by policy (first: ${blocked[0]})`);

      const assets = { images: new Set(dom.assets.images), scripts: new Set(dom.assets.scripts), stylesheets: new Set(dom.assets.stylesheets) };
      for (const entry of seen) {
        const [type, url] = [entry.slice(0, entry.indexOf('|')), entry.slice(entry.indexOf('|') + 1)];
        if (type === 'image' || type === 'media') assets.images.add(url);
        else if (type === 'script') assets.scripts.add(url);
        else if (type === 'stylesheet') assets.stylesheets.add(url);
      }
      const out = (s: Set<string>): string[] => [...s].map((u) => (htmlRel ? unlocalize(u) : u)).slice(0, 500);

      return {
        rootNode: dom.rootNode,
        styles: [
          ...dom.colors.map((c) => ({ kind: 'color', ...c })),
          ...dom.fonts.map((f) => ({ kind: 'font', ...f })),
        ],
        ...(screenshot ? { screenshot } : {}),
        assets: { images: out(assets.images), scripts: out(assets.scripts), stylesheets: out(assets.stylesheets) },
        metadata: {
          mode: 'browser',
          source: htmlRel ?? remote!.href,
          finalUrl: htmlRel ? htmlRel : page.url(),
          status,
          title: dom.meta.title,
          lang: dom.meta.lang,
          viewport: dom.meta.viewport,
          description: dom.meta.description,
          viewportSize: '1280x800',
          canvasCount: dom.meta.canvasCount,
          nodeCount: dom.meta.nodeCount,
          fetchedAt: new Date().toISOString(),
          blockedRequests: blocked.length,
        },
        warnings,
      };
    } finally {
      await closeQuietly(browser);
    }
  },
});
