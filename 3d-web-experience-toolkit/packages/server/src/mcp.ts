import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Logger } from '@3dx/core';
import type { ToolRunner } from './registry.js';

export const SERVER_NAME = '3d-web-experience-toolkit';
export const SERVER_VERSION = '0.1.0';
export const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

const INSTRUCTIONS = [
  'Deterministic helpers for building 3D web experiences. Tools return measured facts (DOM, metrics, pixels) and clearly labelled suggestions; interpretation is left to you.',
  'Every call needs `projectRoot` (a directory the operator allowed). Network access is deny-by-default and limited to allowlisted hosts; file writes are disabled unless the operator started the server with --write-outputs.',
  'Tools that need optional software (Chromium via Playwright, FFmpeg, Blender, sharp) report a DEPENDENCY_MISSING error instead of failing silently.',
].join(' ');

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const rpcError = (id: JsonRpcResponse['id'], code: number, message: string, data?: unknown): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
});

/** Replace huge inline data URLs in the text copy of a result; the full value stays in structuredContent. */
function compactForText(value: unknown): unknown {
  if (typeof value === 'string') return value.startsWith('data:') && value.length > 200 ? `${value.slice(0, value.indexOf(',') + 1)}…[${value.length} chars omitted; see structuredContent/image block]` : value;
  if (Array.isArray(value)) return value.map(compactForText);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, compactForText(v)]));
  return value;
}

function collectImages(value: unknown, out: Array<{ type: 'image'; data: string; mimeType: string }>): void {
  if (out.length >= 4) return;
  if (typeof value === 'string') {
    const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/s.exec(value);
    if (m) out.push({ type: 'image', data: m[2]!, mimeType: m[1]! });
  } else if (Array.isArray(value)) value.forEach((v) => collectImages(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectImages(v, out));
}

export class McpServer {
  private readonly inflight = new Map<string | number, AbortController>();
  private readonly pending = new Set<Promise<void>>();
  initialized = false;

  constructor(
    private readonly runner: ToolRunner,
    private readonly logger: Logger,
  ) {}

  /** Serve newline-delimited JSON-RPC (the MCP stdio transport) until `input` ends. */
  async serve(input: Readable, output: Writable): Promise<void> {
    const send = (msg: JsonRpcResponse): void => void output.write(JSON.stringify(msg) + '\n');
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const p = this.handleLine(line, send).catch((e) => this.logger.error('mcp_internal_error', { message: (e as Error).message }));
      this.pending.add(p);
      void p.finally(() => this.pending.delete(p));
    });
    await new Promise<void>((resolve) => rl.once('close', resolve));
    await Promise.allSettled([...this.pending]);
  }

  private async handleLine(line: string, send: (m: JsonRpcResponse) => void): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      send(rpcError(null, -32700, 'Parse error'));
      return;
    }
    const res = await this.handleMessage(msg);
    if (res) send(res);
  }

  async handleMessage(msg: unknown): Promise<JsonRpcResponse | undefined> {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return rpcError(null, -32600, 'Invalid Request: expected a JSON-RPC object (batches are not supported)');
    const req = msg as Partial<JsonRpcRequest>;
    const hasId = req.id !== undefined && req.id !== null;
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return hasId ? rpcError(req.id as string | number, -32600, 'Invalid Request') : undefined;
    }
    const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>;

    if (!hasId) {
      if (req.method === 'notifications/initialized') this.initialized = true;
      else if (req.method === 'notifications/cancelled') {
        const rid = params.requestId;
        if (typeof rid === 'string' || typeof rid === 'number') this.inflight.get(rid)?.abort();
      }
      return undefined;
    }
    const id = req.id as string | number;

    switch (req.method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = (SUPPORTED_PROTOCOLS as readonly string[]).includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, title: '3D Web Experience Toolkit', version: SERVER_VERSION },
            instructions: INSTRUCTIONS,
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: this.runner.registry.list().map((t) => ({
              name: t.name,
              title: t.title,
              description: t.description,
              inputSchema: t.inputSchema,
              outputSchema: t.outputSchema,
              annotations: { title: t.title, ...t.annotations },
            })),
          },
        };
      case 'tools/call':
        return this.callTool(id, params);
      default:
        return rpcError(id, -32601, `Method not found: ${req.method}`);
    }
  }

  private async callTool(id: string | number, params: Record<string, unknown>): Promise<JsonRpcResponse> {
    const name = params.name;
    if (typeof name !== 'string' || name.length === 0) return rpcError(id, -32602, 'Invalid params: "name" is required');
    if (params.arguments !== undefined && (typeof params.arguments !== 'object' || params.arguments === null || Array.isArray(params.arguments))) {
      return rpcError(id, -32602, 'Invalid params: "arguments" must be an object');
    }
    if (!this.runner.registry.get(name)) return rpcError(id, -32602, `Unknown tool: ${name}`);

    const controller = new AbortController();
    this.inflight.set(id, controller);
    try {
      const result = await this.runner.invoke(name, params.arguments ?? {}, { signal: controller.signal, requestId: String(id) });
      if (!result.ok) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: result.error }) }] },
        };
      }
      const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];
      collectImages(result.output, images);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(compactForText(result.output)) }, ...images],
          structuredContent: result.output,
        },
      };
    } finally {
      this.inflight.delete(id);
    }
  }
}
