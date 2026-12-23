import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import { createConfig, silentLogger, type ConfigOverrides, type ErrorCode } from '@3dx/core';
import { createRunner, type ToolRunner } from '@3dx/server';

/** Creates a throwaway project directory containing `files`. */
export function tmpProject(files: Record<string, string | Buffer> = {}): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '3dx-test-')));
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  return root;
}

export function runnerFor(root: string, overrides: ConfigOverrides = {}): ToolRunner {
  return createRunner(createConfig({ roots: [root], ...overrides }), silentLogger);
}

export const localPolicy: ConfigOverrides = { allowedHosts: ['127.0.0.1'], allowLocal: true };

export async function call(runner: ToolRunner, name: string, input: unknown): Promise<any> {
  const r = await runner.invoke(name, input);
  if (!r.ok) assert.fail(`${name} failed: ${r.error.code} ${r.error.message} ${JSON.stringify(r.error.details ?? '')}`);
  return r.output;
}

export async function expectError(runner: ToolRunner, name: string, input: unknown, code: ErrorCode): Promise<string> {
  const r = await runner.invoke(name, input);
  assert.equal(r.ok, false, `${name} unexpectedly succeeded`);
  if (r.ok) return '';
  assert.equal(r.error.code, code, `${r.error.code}: ${r.error.message}`);
  return r.error.message;
}

export interface Route {
  status?: number;
  type?: string;
  body?: string | Buffer;
  headers?: Record<string, string>;
}

export async function startSite(routes: Record<string, Route>): Promise<{ url: string; hits: string[]; close(): Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const p = (req.url ?? '/').split('?')[0]!;
    hits.push(p);
    const route = routes[p];
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(route.status ?? 200, { 'content-type': route.type ?? 'text/html; charset=utf-8', ...route.headers });
    res.end(route.body ?? '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

export const page = (body: string, head = '<title>Test</title>'): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
