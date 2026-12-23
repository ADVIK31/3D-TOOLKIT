import {
  Semaphore,
  ToolkitError,
  assertValid,
  toErrorInfo,
  validateAgainstSchema,
  withTimeout,
  type ErrorInfo,
  type Logger,
  type ToolContext,
  type ToolDefinition,
  type ToolkitConfig,
} from '@3dx/core';
import { randomUUID } from 'node:crypto';

export class ToolRegistry {
  private readonly byName = new Map<string, ToolDefinition>();
  constructor(tools: ToolDefinition[]) {
    for (const t of tools) {
      if (this.byName.has(t.name)) throw new Error(`Duplicate tool name: ${t.name}`);
      this.byName.set(t.name, t);
    }
  }
  list(): ToolDefinition[] {
    return [...this.byName.values()];
  }
  get(name: string): ToolDefinition | undefined {
    return this.byName.get(name);
  }
}

export type InvokeResult =
  | { ok: true; output: unknown; durationMs: number }
  | { ok: false; error: ErrorInfo; durationMs: number };

/** Runs tools with the cross-cutting guarantees from the plan: schema validation, timeouts, concurrency caps, audit logging. */
export class ToolRunner {
  private readonly semaphore: Semaphore;
  constructor(
    readonly registry: ToolRegistry,
    readonly config: ToolkitConfig,
    readonly logger: Logger,
  ) {
    this.semaphore = new Semaphore(Math.max(1, config.limits.maxConcurrency));
  }

  async invoke(name: string, args: unknown, opts: { signal?: AbortSignal; requestId?: string } = {}): Promise<InvokeResult> {
    const started = Date.now();
    const requestId = opts.requestId ?? randomUUID();
    const log = this.logger.child({ tool: name, requestId });
    const tool = this.registry.get(name);
    if (!tool) {
      const error = new ToolkitError('UNKNOWN_TOOL', `Unknown tool: ${name}`).toJSON();
      log.warn('tool_call', { status: 'unknown_tool' });
      return { ok: false, error, durationMs: Date.now() - started };
    }

    const controller = new AbortController();
    const onOuterAbort = (): void => controller.abort();
    opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
    const release = await this.semaphore.acquire();
    try {
      assertValid(tool.inputSchema, args ?? {}, `input for ${name}`);
      const ctx: ToolContext = { config: this.config, logger: log, signal: controller.signal, requestId };
      const limit = tool.timeoutMs ?? this.config.limits.toolTimeoutMs;
      const output = await withTimeout(
        (async () => {
          const out = await tool.handler(args as never, ctx);
          return out;
        })(),
        limit,
        `Tool ${name}`,
      );
      const problems = validateAgainstSchema(tool.outputSchema, output);
      if (problems.length > 0) {
        log.error('tool_output_invalid', { problems });
        throw new ToolkitError('OUTPUT_INVALID', `Tool ${name} produced output that violates its schema: ${problems[0]}`, { problems });
      }
      const durationMs = Date.now() - started;
      log.info('tool_call', { status: 'ok', durationMs, args: summarize(args) });
      return { ok: true, output, durationMs };
    } catch (e) {
      const durationMs = Date.now() - started;
      const error = controller.signal.aborted && !(e instanceof ToolkitError) ? new ToolkitError('CANCELLED', 'Cancelled').toJSON() : toErrorInfo(e);
      if (error.code === 'TIMEOUT') controller.abort();
      log.warn('tool_call', { status: 'error', code: error.code, message: error.message, durationMs, args: summarize(args) });
      return { ok: false, error, durationMs };
    } finally {
      release();
      opts.signal?.removeEventListener('abort', onOuterAbort);
    }
  }
}

function summarize(args: unknown): string {
  try {
    return JSON.stringify(args ?? {}).slice(0, 300);
  } catch {
    return '[unserializable]';
  }
}
