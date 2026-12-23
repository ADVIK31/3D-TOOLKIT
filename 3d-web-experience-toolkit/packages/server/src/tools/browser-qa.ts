import { createRequire } from 'node:module';
import {
  ArtifactSink,
  ToolkitError,
  assertUrlAllowed,
  checkRobots,
  createRedactor,
  defineTool,
  resolveProjectRoot,
} from '@3dx/core';
import type { Page } from 'playwright';
import { closeQuietly, createGuardedContext, detectBlockers, launchChromium, redirectViolations } from '../lib/browser.js';
import { a11yAudit, activeElementDescriptor, resetFocus } from '../lib/a11y.js';
import { assertSafeSelector } from '../lib/util.js';

type ActionType = 'click' | 'type' | 'press' | 'wait' | 'scroll' | 'hover' | 'screenshot' | 'waitForSelector';
interface Action {
  type: ActionType;
  selector?: string;
  text?: string;
  key?: string;
  ms?: number;
  y?: number;
  name?: string;
}
interface Viewport {
  width: number;
  height: number;
  name?: string;
}
interface Input {
  url: string;
  actions?: Action[];
  viewports?: Viewport[];
  projectRoot: string;
  reducedMotion?: boolean;
}

const DEFAULT_VIEWPORTS: Viewport[] = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 },
];

/** Reject malformed actions before any browser is launched. */
function checkActions(actions: Action[]): void {
  actions.forEach((a, i) => {
    if (['click', 'type', 'hover', 'waitForSelector'].includes(a.type)) {
      if (!a.selector) throw new ToolkitError('INVALID_INPUT', `actions[${i}] (${a.type}) needs a "selector"`);
      assertSafeSelector(a.selector);
    }
    if (a.type === 'type' && a.text === undefined) throw new ToolkitError('INVALID_INPUT', `actions[${i}] (type) needs "text"`);
    if (a.type === 'press' && !(a.key && /^([A-Za-z0-9]{1,20}|.)(\+([A-Za-z0-9]{1,20}|.)){0,3}$/.test(a.key))) {
      throw new ToolkitError('INVALID_INPUT', `actions[${i}] (press) needs a valid "key"`);
    }
  });
}

async function runAction(page: Page, a: Action, timeout: number): Promise<void> {
  switch (a.type) {
    case 'click':
      await page.locator(a.selector!).first().click({ timeout });
      return;
    case 'hover':
      await page.locator(a.selector!).first().hover({ timeout });
      return;
    case 'type': {
      const el = page.locator(a.selector!).first();
      const type = await el.getAttribute('type', { timeout });
      if (type?.toLowerCase() === 'password') throw new ToolkitError('BLOCKED', 'Typing into password fields is not allowed (no authentication attempts).');
      await el.fill(a.text!, { timeout });
      return;
    }
    case 'press':
      await page.keyboard.press(a.key!);
      return;
    case 'wait':
      await page.waitForTimeout(Math.min(a.ms ?? 500, 5000));
      return;
    case 'scroll':
      await page.mouse.wheel(0, a.y ?? 600);
      await page.waitForTimeout(150);
      return;
    case 'waitForSelector':
      await page.locator(a.selector!).first().waitFor({ state: 'visible', timeout });
      return;
    case 'screenshot':
  }
}

export const browserQaTool = defineTool<Input, Record<string, unknown>>({
  name: 'browser_qa',
  title: 'Browser QA',
  description:
    'Drives headless Chromium against an allowlisted URL at one or more viewports (default desktop + mobile): page load, scripted actions, console errors, uncaught exceptions, failed requests, ARIA snapshot, built-in accessibility checks (plus axe-core if installed), keyboard tab order and screenshots. ' +
    'Deterministic, driven only by your action script: it does NOT explore on its own, run arbitrary JavaScript, log in, or judge visual design. localhost/private targets need --allow-local; file:// is never allowed.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', format: 'uri' },
      actions: {
        type: 'array',
        maxItems: 100,
        items: {
          type: 'object',
          properties: {
            type: { enum: ['click', 'type', 'press', 'wait', 'scroll', 'hover', 'screenshot', 'waitForSelector'] },
            selector: { type: 'string', maxLength: 200 },
            text: { type: 'string', maxLength: 2000 },
            key: { type: 'string', maxLength: 64 },
            ms: { type: 'number', minimum: 0, maximum: 5000 },
            y: { type: 'number', minimum: -100000, maximum: 100000 },
            name: { type: 'string', maxLength: 60 },
          },
          required: ['type'],
          additionalProperties: false,
        },
      },
      viewports: {
        type: 'array',
        minItems: 1,
        maxItems: 5,
        items: {
          type: 'object',
          properties: { width: { type: 'integer', minimum: 200, maximum: 1920 }, height: { type: 'integer', minimum: 200, maximum: 1920 }, name: { type: 'string', maxLength: 40 } },
          required: ['width', 'height'],
          additionalProperties: false,
        },
      },
      reducedMotion: { type: 'boolean', description: 'Emulate prefers-reduced-motion (default true).' },
      projectRoot: { type: 'string' },
    },
    required: ['url', 'projectRoot'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      navigationPass: { type: 'boolean' },
      passed: { type: 'boolean' },
      errors: { type: 'array', items: { type: 'string' } },
      warnings: { type: 'array', items: { type: 'string' } },
      accessibility: { type: 'object' },
      screenshots: { type: 'array', items: { type: 'string' } },
      actionResults: { type: 'array', items: { type: 'object' } },
      viewports: { type: 'array', items: { type: 'object' } },
    },
    required: ['navigationPass'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  deterministic: true,
  dependencies: ['playwright (chromium)', 'axe-core (optional)'],
  writes: true,
  timeoutMs: 180_000,
  async handler(input, ctx) {
    const { config, signal } = ctx;
    const root = resolveProjectRoot(input.projectRoot, config);
    const actions = input.actions ?? [];
    checkActions(actions);
    const url = await assertUrlAllowed(input.url, config);
    const robots = await checkRobots(url, config);
    if (!robots.allowed) throw new ToolkitError('BLOCKED', `robots.txt disallows ${url.pathname} for this user agent`);

    const viewports = input.viewports ?? DEFAULT_VIEWPORTS;
    const redactor = createRedactor();
    const errors = new Set<string>();
    const warnings = new Set<string>(robots.warning ? [robots.warning] : []);
    const screenshots: string[] = [];
    const accessibility: Record<string, unknown> = {};
    const actionResults: Array<Record<string, unknown>> = [];
    const perViewport: Array<Record<string, unknown>> = [];
    const sink = new ArtifactSink({ config, projectRoot: root, tool: 'browser_qa' });
    const note = (set: Set<string>, msg: string): void => {
      if (set.size < 200) set.add(redactor.redactString(msg).slice(0, 500));
    };
    let axePath: string | null = null;
    try {
      axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
    } catch {
      warnings.add('axe-core is not installed; only built-in accessibility checks ran (npm install axe-core for more).');
    }

    const actionTimeout = Math.min(10_000, config.limits.browserTimeoutMs);
    const browser = await launchChromium(config);
    const onAbort = (): void => void browser.close().catch(() => undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (const [vi, vp] of viewports.entries()) {
        const label = vp.name ?? `${vp.width}x${vp.height}`;
        const blocked: string[] = [];
        const context = await createGuardedContext(browser, config, { viewport: { width: vp.width, height: vp.height }, reducedMotion: input.reducedMotion, blocked });
        const page = await context.newPage();
        page.on('console', (m) => {
          if (m.type() === 'error') note(errors, `[${label}] console.error: ${m.text()}`);
          else if (m.type() === 'warning') note(warnings, `[${label}] console.warn: ${m.text()}`);
        });
        page.on('pageerror', (e) => note(errors, `[${label}] uncaught: ${e.message}`));
        page.on('requestfailed', (r) => {
          const why = r.failure()?.errorText ?? 'failed';
          if (!/BLOCKED_BY_CLIENT/i.test(why)) note(errors, `[${label}] request failed: ${r.url()} (${why})`);
        });
        page.on('response', (r) => {
          if (r.status() >= 400) note(errors, `[${label}] HTTP ${r.status()} ${r.url()}`);
        });
        page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
        context.on('page', (p) => {
          if (p !== page) void p.close().catch(() => undefined);
        });

        let navigationPass = false;
        let status = 0;
        const snap = async (name: string): Promise<void> => {
          if (screenshots.length >= config.limits.maxScreenshots) return void warnings.add('Screenshot limit reached.');
          try {
            const png = await page.screenshot({ type: 'png', timeout: 15_000 });
            const art = await sink.emit(`${label}-${name}`, png, 'image/png');
            if (art.ref) screenshots.push(art.ref);
          } catch (e) {
            warnings.add(`[${label}] screenshot failed: ${(e as Error).message.split('\n')[0]}`);
          }
        };
        try {
          const res = await page.goto(url.href, { waitUntil: 'load', timeout: config.limits.browserTimeoutMs });
          status = res?.status() ?? 0;
          navigationPass = status > 0 && status < 400;
          await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => undefined);
          const walls = await page.evaluate(detectBlockers);
          if (walls.captcha || walls.login) {
            navigationPass = false;
            note(errors, `[${label}] ${walls.captcha ? 'CAPTCHA/bot challenge' : 'login form'} detected; not bypassed, actions skipped.`);
          }
        } catch (e) {
          note(errors, `[${label}] navigation failed: ${(e as Error).message.split('\n')[0]}`);
        }

        // A redirect off the allowlist invalidates everything observed on that page: stop before capturing it.
        const leftAllowlist = async (): Promise<boolean> => {
          const bad = await redirectViolations(context);
          if (bad.length) note(errors, `[${label}] a redirect left the allowlist; results discarded: ${bad[0]}`);
          return bad.length > 0;
        };
        if (await leftAllowlist()) navigationPass = false;

        if (navigationPass) {
          for (const [i, a] of actions.entries()) {
            if (await leftAllowlist()) break;
            if (signal.aborted) throw new ToolkitError('CANCELLED', 'Cancelled');
            try {
              if (a.type === 'screenshot') await snap(a.name ?? `step-${i + 1}`);
              else await runAction(page, a, actionTimeout);
              actionResults.push({ viewport: label, index: i, type: a.type, ok: true });
            } catch (e) {
              const msg = redactor.redactString((e as Error).message.split('\n')[0]!);
              actionResults.push({ viewport: label, index: i, type: a.type, ok: false, error: msg });
              note(errors, `[${label}] action ${i + 1} (${a.type}${a.selector ? ` ${a.selector}` : ''}) failed: ${msg}`);
            }
          }
          if (await leftAllowlist()) navigationPass = false;
          else await snap('final');
          if (navigationPass) try {
            const audit = await page.evaluate(a11yAudit);
            const entry: Record<string, unknown> = { ...audit };
            try {
              entry.ariaSnapshot = (await page.locator('body').ariaSnapshot({ timeout: 5000 })).slice(0, 6000);
            } catch {
              warnings.add(`[${label}] ARIA snapshot unavailable.`);
            }
            const order: string[] = [];
            await page.evaluate(resetFocus);
            for (let k = 0; k < 25; k++) {
              await page.keyboard.press('Tab');
              const d = await page.evaluate(activeElementDescriptor);
              if (!d || (order.length > 1 && d === order[0])) break;
              order.push(d);
            }
            entry.keyboard = { tabOrder: order };
            if (axePath && vi === 0) {
              try {
                await page.addScriptTag({ path: axePath });
                entry.axe = await page.evaluate(async () => {
                  const r = await (window as any).axe.run();
                  return r.violations.slice(0, 30).map((v: any) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length }));
                });
              } catch (e) {
                warnings.add(`axe-core run failed: ${(e as Error).message.split('\n')[0]}`);
              }
            }
            accessibility[label] = entry;
          } catch (e) {
            warnings.add(`[${label}] accessibility audit failed: ${(e as Error).message.split('\n')[0]}`);
          }
        }
        if (blocked.length) note(warnings, `[${label}] ${blocked.length} request(s) blocked by policy, e.g. ${blocked[0]}`);
        perViewport.push({ name: label, width: vp.width, height: vp.height, status, navigationPass });
        await closeQuietly(context);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      await closeQuietly(browser);
    }

    sink.warnings.forEach((w) => warnings.add(w));
    const navigationPass = perViewport.every((v) => v.navigationPass === true);
    return {
      navigationPass,
      passed: navigationPass && errors.size === 0 && actionResults.every((a) => a.ok),
      errors: [...errors],
      warnings: [...warnings],
      accessibility,
      screenshots,
      actionResults,
      viewports: perViewport,
    };
  },
});
