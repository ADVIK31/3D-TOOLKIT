import type { JsonSchema } from './schema.js';
import type { ToolkitConfig } from './config.js';
import type { Logger } from './logger.js';

export interface ToolContext {
  config: ToolkitConfig;
  logger: Logger;
  /** Aborted on timeout or client cancellation; long operations should honour it. */
  signal: AbortSignal;
  requestId: string;
}

export interface ToolAnnotations {
  /** The tool never modifies anything (writes are opt-in and disabled by default; see `writes`). */
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  /** Talks to hosts outside the local machine (allowlisted). */
  openWorldHint: boolean;
}

export interface ToolDefinition<I = any, O = any> {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  annotations: ToolAnnotations;
  /** true: output is a pure function of input + environment; false: heuristic / model-assisted. */
  deterministic: boolean;
  /** Optional external software/packages the tool degrades without. */
  dependencies: string[];
  /** Does the tool write files when writes are enabled? */
  writes: boolean;
  /** Per-tool ceiling in ms (defaults to config.limits.toolTimeoutMs). */
  timeoutMs?: number;
  handler(input: I, ctx: ToolContext): Promise<O>;
}

export function defineTool<I, O>(def: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return def;
}
