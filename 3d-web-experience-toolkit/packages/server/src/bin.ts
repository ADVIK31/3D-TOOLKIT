#!/usr/bin/env node
import { configFromFlags, parsePolicyArgs } from './options.js';
import { startStdioServer } from './start.js';

try {
  await startStdioServer(configFromFlags(parsePolicyArgs(process.argv.slice(2))));
} catch (e) {
  process.stderr.write(`3dx-mcp-server: ${(e as Error).message}\n`);
  process.exit(1);
}
