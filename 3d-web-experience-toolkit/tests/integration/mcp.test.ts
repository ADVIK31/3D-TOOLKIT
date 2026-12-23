import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { silentLogger } from '@3dx/core';
import { McpServer } from '@3dx/server';
import { runnerFor, tmpProject } from '../helpers/index.js';

const root = tmpProject();

async function exchange(lines: Array<object | string>): Promise<any[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  let buffer = '';
  output.on('data', (c) => (buffer += c.toString()));
  const done = new McpServer(runnerFor(root), silentLogger).serve(input, output);
  for (const l of lines) input.write((typeof l === 'string' ? l : JSON.stringify(l)) + '\n');
  input.end();
  await done;
  return buffer.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const req = (id: number, method: string, params?: object): object => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const byId = (res: any[], id: number): any => res.find((r) => r.id === id);

describe('MCP server', () => {
  it('handshakes, negotiates the protocol version and lists every tool with schemas', async () => {
    const res = await exchange([
      req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }),
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      req(2, 'tools/list'),
      req(3, 'ping'),
      req(4, 'initialize', { protocolVersion: '1999-01-01' }),
    ]);
    assert.equal(res.length, 4, 'notifications get no response');
    assert.equal(byId(res, 1).result.protocolVersion, '2025-06-18');
    assert.equal(byId(res, 4).result.protocolVersion, '2025-11-25');
    const tools = byId(res, 2).result.tools;
    assert.equal(tools.length, 13);
    for (const t of tools) {
      assert.match(t.name, /^[a-z0-9_]+$/);
      assert.equal(t.inputSchema.type, 'object');
      assert.equal(t.outputSchema.type, 'object');
      assert.ok(t.description.length > 40);
    }
    assert.deepEqual(byId(res, 3).result, {});
  });

  it('returns structured results and separates tool errors from protocol errors', async () => {
    const res = await exchange([
      req(1, 'tools/call', { name: 'echo', arguments: { message: 'hello' } }),
      req(2, 'tools/call', { name: 'echo', arguments: { message: 5 } }),
      req(3, 'tools/call', { name: 'nope', arguments: {} }),
      req(4, 'resources/list'),
      '{not json',
      req(5, 'tools/call', { name: 'screenshot_analyzer', arguments: { imagePath: '../../etc/passwd', projectRoot: root } }),
      req(6, 'tools/call', { name: 'browser_qa', arguments: { url: 'http://169.254.169.254/', projectRoot: root } }),
      req(7, 'tools/call', { name: 'design_intelligence', arguments: { observedColors: [], projectRoot: '/' } }),
      [] as unknown as object,
    ]);
    assert.deepEqual(byId(res, 1).result.structuredContent, { message: 'hello' });
    assert.equal(byId(res, 1).result.isError, false);
    assert.equal(byId(res, 2).result.isError, true);
    assert.match(byId(res, 2).result.content[0].text, /INVALID_INPUT/);
    assert.equal(byId(res, 3).error.code, -32602);
    assert.equal(byId(res, 4).error.code, -32601);
    assert.ok(res.some((r) => r.error?.code === -32700));
    assert.ok(res.some((r) => r.error?.code === -32600));
    assert.match(byId(res, 5).result.content[0].text, /PATH_FORBIDDEN/);
    assert.match(byId(res, 6).result.content[0].text, /URL_FORBIDDEN/);
    assert.match(byId(res, 7).result.content[0].text, /PATH_FORBIDDEN/);
  });
});
