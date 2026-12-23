import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Browser, BrowserContext, LaunchOptions } from 'playwright';
import {
  ToolkitError,
  assertNotInternal,
  assertUrlAllowed,
  defaultResolver,
  readFileLimited,
  resolveInside,
  type Resolver,
  type ToolkitConfig,
} from '@3dx/core';
import { startEgressProxy } from './egress-proxy.js';

type Playwright = typeof import('playwright');

export async function loadPlaywright(): Promise<Playwright> {
  try {
    return await import('playwright');
  } catch {
    throw new ToolkitError('DEPENDENCY_MISSING', 'Playwright is not installed.', {
      hint: 'Run: npm install playwright && npx playwright install chromium',
    });
  }
}

export async function launchChromium(config: ToolkitConfig, extraArgs: string[] = [], proxy?: LaunchOptions['proxy']): Promise<Browser> {
  const pw = await loadPlaywright();
  try {
    return await pw.chromium.launch({
      headless: true,
      executablePath: config.chromiumPath,
      // WebRTC must not open UDP connections that skip the egress proxy.
      args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', ...extraArgs],
      proxy,
      timeout: config.limits.browserTimeoutMs,
    });
  } catch (e) {
    const first = String((e as Error).message).split('\n')[0];
    throw new ToolkitError('DEPENDENCY_MISSING', `Could not launch Chromium: ${first}`, {
      hint: 'Run: npx playwright install chromium (or set CHROMIUM_PATH to a Chromium/Chrome executable).',
    });
  }
}

/** Origin used to serve project files to the browser without ever opening file:// URLs. */
export const LOCAL_ORIGIN = 'http://3dx-local.invalid';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
  '.hdr': 'application/octet-stream', '.ktx2': 'image/ktx2', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
};

export interface GuardedContextOptions {
  viewport: { width: number; height: number };
  /** Honour prefers-reduced-motion (default true, per the plan's accessibility requirement). */
  reducedMotion?: boolean;
  /** Serve this project directory at LOCAL_ORIGIN so local HTML renders with its relative assets. */
  localRoot?: string;
  /** Collects requests the policy refused. */
  blocked: string[];
  resolver?: Resolver;
}

function cachedResolver(base: Resolver, ttlMs = 30_000): Resolver {
  const cache = new Map<string, { at: number; p: Promise<string[]> }>();
  return (host) => {
    const hit = cache.get(host);
    if (hit && Date.now() - hit.at < ttlMs) return hit.p;
    const p = base(host);
    cache.set(host, { at: Date.now(), p });
    p.catch(() => cache.delete(host));
    return p;
  };
}

const redirectChecks = new WeakMap<BrowserContext, Array<Promise<string | null>>>();

/** Navigation redirect hops that left the allowlist. Tools must call this and discard results if it is non-empty. */
export async function redirectViolations(context: BrowserContext): Promise<string[]> {
  return (await Promise.all(redirectChecks.get(context) ?? [])).filter((v): v is string => v !== null);
}

/**
 * Creates a browser context whose every request is vetted:
 *  - navigations (any frame, incl. redirects) must pass the strict URL allowlist;
 *  - sub-resources and WebSockets may reach public hosts but never internal/metadata addresses;
 *  - project files are served from LOCAL_ORIGIN, confined to `localRoot`;
 *  - no permissions, downloads, or service workers;
 *  - all network traffic (redirect hops included, which request interception never sees) passes an egress proxy
 *    that refuses internal addresses and connects to the address it checked.
 */
export async function createGuardedContext(browser: Browser, config: ToolkitConfig, opts: GuardedContextOptions): Promise<BrowserContext> {
  const resolver = cachedResolver(opts.resolver ?? defaultResolver);
  const proxy = await startEgressProxy(config, opts.blocked, resolver);
  const context = await browser.newContext({
    proxy: { server: proxy.url, bypass: '<-loopback>' },
    viewport: opts.viewport,
    userAgent: config.userAgent,
    reducedMotion: opts.reducedMotion === false ? 'no-preference' : 'reduce',
    serviceWorkers: 'block',
    acceptDownloads: false,
    ignoreHTTPSErrors: false,
    locale: 'en-US',
  });
  context.setDefaultTimeout(config.limits.browserTimeoutMs);
  context.on('close', () => void proxy.close());
  const checks: Array<Promise<string | null>> = [];
  redirectChecks.set(context, checks);
  context.on('request', (req) => {
    if (!req.isNavigationRequest() || !req.redirectedFrom()) return;
    checks.push(
      assertUrlAllowed(req.url(), config, resolver).then(
        () => null,
        (e: Error) => `${req.url()} (${e.message})`,
      ),
    );
  });

  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    try {
      if (opts.localRoot && (url === LOCAL_ORIGIN || url.startsWith(LOCAL_ORIGIN + '/'))) {
        const u = new URL(url);
        let rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
        let abs: string;
        try {
          abs = resolveInside(opts.localRoot, rel || 'index.html', { mustExist: true });
          if (fs.statSync(abs).isDirectory()) abs = resolveInside(opts.localRoot, path.join(rel, 'index.html'), { mustExist: true });
        } catch {
          await route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
          return;
        }
        rel = path.extname(abs).toLowerCase();
        const body = await readFileLimited(abs, 50 * 1024 * 1024);
        await route.fulfill({ status: 200, body, contentType: MIME[rel] ?? 'application/octet-stream', headers: { 'cache-control': 'no-store' } });
        return;
      }
      if (req.isNavigationRequest()) await assertUrlAllowed(url, config, resolver);
      else await assertNotInternal(url, config, resolver);
      await route.continue();
    } catch (e) {
      opts.blocked.push(`${url} (${(e as Error).message})`);
      await route.abort('blockedbyclient').catch(() => undefined);
    }
  });

  if ('routeWebSocket' in context) {
    await context.routeWebSocket(/.*/, async (ws) => {
      try {
        await assertNotInternal(ws.url(), config, resolver);
        ws.connectToServer();
      } catch (e) {
        opts.blocked.push(`${ws.url()} (${(e as Error).message})`);
        await ws.close().catch(() => undefined);
      }
    });
  }
  return context;
}

export async function closeQuietly(...things: Array<{ close(): Promise<void> } | null | undefined>): Promise<void> {
  for (const t of things) {
    try {
      await t?.close();
    } catch {
      /* ignore */
    }
  }
}

/** Strips the virtual local origin so results show project-relative URLs. */
export function unlocalize(url: string): string {
  return url.startsWith(LOCAL_ORIGIN) ? url.slice(LOCAL_ORIGIN.length) || '/' : url;
}

/** Heuristic wall detection run inside the page: CAPTCHA widgets and visible password fields. */
export function detectBlockers(): { captcha: boolean; login: boolean } {
  const captcha = !!document.querySelector(
    'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], #cf-challenge-running, .g-recaptcha, .h-captcha, #challenge-form',
  );
  const login = Array.from(document.querySelectorAll('input[type="password"]')).some((el) => {
    const r = (el as HTMLElement).getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  });
  return { captcha, login };
}

export async function tryImport(name: string): Promise<any | null> {
  try {
    return await import(name);
  } catch {
    return null;
  }
}
