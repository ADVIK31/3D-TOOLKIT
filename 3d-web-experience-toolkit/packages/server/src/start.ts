import { createLogger, type ToolkitConfig } from '@3dx/core';
import { McpServer } from './mcp.js';
import { ToolRegistry, ToolRunner } from './registry.js';
import { ALL_TOOLS } from './tools/index.js';

export function createRunner(config: ToolkitConfig, logger = createLogger()): ToolRunner {
  return new ToolRunner(new ToolRegistry(ALL_TOOLS), config, logger);
}

/** Serves MCP over this process's stdin/stdout until the client closes the pipe. */
export async function startStdioServer(config: ToolkitConfig): Promise<void> {
  const logger = createLogger();
  // stdout carries the protocol only; anything a dependency prints with console.log goes to stderr instead.
  console.log = console.info = console.debug = (...args: unknown[]) => console.error(...args);
  logger.info('server_start', {
    roots: config.roots,
    allowedHosts: config.allowedHosts,
    allowLocal: config.allowLocal,
    writeOutputs: config.writeOutputs,
  });
  await new McpServer(createRunner(config, logger), logger).serve(process.stdin, process.stdout);
}
