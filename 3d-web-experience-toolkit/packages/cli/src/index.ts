import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { Command, Option } from 'commander';
import { createLogger, type JsonSchema, type ToolDefinition } from '@3dx/core';
import {
  ALL_TOOLS,
  SERVER_VERSION,
  configFromFlags,
  createRunner,
  detectDependencies,
  startStdioServer,
  type PolicyFlags,
} from '@3dx/server';
import { MCP_CLIENTS, mcpClientConfig, type McpClient } from '@3dx/adapters';

/** Friendly verbs from the plan, registered as aliases of the canonical tool-named commands. */
export const ALIASES: Record<string, string> = {
  reference_analyzer: 'analyze-reference',
  screenshot_analyzer: 'analyze-screenshot',
  video_analyzer: 'analyze-video',
  scene_architect: 'build-scene',
  material_lighting_assistant: 'suggest-materials',
  animation_architect: 'suggest-animation',
  design_intelligence: 'extract-design-tokens',
  browser_qa: 'run-browser-qa',
  performance_analyzer_3d: 'analyze-performance',
  blender_asset_assistant: 'export-blender',
  responsive_3d_adapter: 'adapt-responsive',
  error_diagnostic: 'diagnose-error',
};

export const commandName = (tool: string): string => tool.replace(/_/g, '-');
const kebab = (s: string): string => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const POLICY_FLAG_NAMES = new Set(['root', 'allow-host', 'allow-local', 'write-outputs', 'artifacts-dir', 'robots']);

export class UsageError extends Error {}

function addPolicyOptions(cmd: Command): Command {
  return cmd
    .option('--root <dir...>', 'directories tools may access (default: current directory)')
    .option('--allow-host <host...>', 'allow network access to a host (repeatable; "*.example.com" ok)')
    .option('--allow-local', 'allow allowlisted hosts that resolve to localhost/private addresses')
    .option('--write-outputs', 'allow writing files (tools are read-only by default)')
    .option('--artifacts-dir <dir>', 'where screenshots/frames go, relative to projectRoot (default .3dx-output)')
    .option('--no-robots', 'do not consult robots.txt (only for sites you operate)');
}

function scalarType(s: JsonSchema): 'string' | 'number' | 'boolean' | null {
  return s.type === 'string' || s.type === 'number' || s.type === 'boolean' ? s.type : null;
}

function readJsonInput(opts: { input?: string; inputFile?: string }): Record<string, unknown> {
  if (opts.input !== undefined && opts.inputFile !== undefined) throw new UsageError('Use either --input or --input-file, not both.');
  let text: string | undefined = opts.input;
  if (opts.inputFile !== undefined) {
    try {
      text = fs.readFileSync(opts.inputFile === '-' ? 0 : opts.inputFile, 'utf8');
    } catch (e) {
      throw new UsageError(`Cannot read --input-file: ${(e as Error).message}`);
    }
  }
  if (text === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`Input is not valid JSON: ${(e as Error).message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UsageError('Input must be a JSON object.');
  return value as Record<string, unknown>;
}

const shorten = (_k: string, v: unknown): unknown =>
  typeof v === 'string' && v.startsWith('data:') && v.length > 200 ? `${v.slice(0, v.indexOf(',') + 1)}…[${v.length} chars; use --full, --output or --write-outputs]` : v;

async function runTool(tool: ToolDefinition, opts: Record<string, any>): Promise<void> {
  const flags = opts as PolicyFlags;
  const input = readJsonInput(opts);
  const props = tool.inputSchema.properties ?? {};
  for (const [name, schema] of Object.entries(props)) {
    if (POLICY_FLAG_NAMES.has(kebab(name))) continue;
    const value = opts[name];
    if (value === undefined) continue;
    if (scalarType(schema) === 'number') {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new UsageError(`--${kebab(name)} must be a number`);
      input[name] = n;
    } else input[name] = value;
  }
  if ('allowLocal' in props && opts.allowLocal) input.allowLocal = true;
  if ('projectRoot' in props && input.projectRoot === undefined) input.projectRoot = process.cwd();

  const logger = createLogger({ level: (process.env.TOOLKIT_LOG_LEVEL as 'info' | undefined) ?? 'error' });
  const runner = createRunner(configFromFlags(flags), logger);
  const result = await runner.invoke(tool.name, input);
  if (!result.ok) {
    process.stderr.write(JSON.stringify({ error: result.error }, null, 2) + '\n');
    process.exitCode = 1;
    return;
  }
  if (opts.output) {
    const file = path.resolve(opts.output);
    fs.writeFileSync(file, JSON.stringify(result.output, null, 2) + '\n');
    process.stdout.write(JSON.stringify({ ok: true, output: file }) + '\n');
  } else {
    process.stdout.write(JSON.stringify(result.output, opts.full ? undefined : shorten, 2) + '\n');
  }
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('3dx')
    .description('3D Web Experience Toolkit: the MCP tools, from your terminal.\nNetwork access is deny-by-default and nothing is written unless you pass --write-outputs.')
    .version(SERVER_VERSION);

  for (const tool of ALL_TOOLS) {
    const cmd = program.command(commandName(tool.name)).summary(tool.title).description(tool.description);
    const alias = ALIASES[tool.name];
    if (alias) cmd.alias(alias);
    cmd
      .option('--input <json>', 'tool input as a JSON object')
      .option('--input-file <file>', 'read tool input from a JSON file ("-" for stdin)')
      .option('--output <file>', 'write the JSON result to a file')
      .option('--full', 'print data URLs in full instead of abbreviating them');
    for (const [name, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
      const flag = kebab(name);
      const type = scalarType(schema);
      if (!type || POLICY_FLAG_NAMES.has(flag)) continue;
      cmd.addOption(new Option(type === 'boolean' ? `--${flag}` : `--${flag} <${type}>`, schema.description ?? `input "${name}"`));
    }
    addPolicyOptions(cmd).action((opts) => runTool(tool, opts));
  }

  addPolicyOptions(program.command('serve').description('Start the MCP server on stdin/stdout')).action((opts: PolicyFlags) => startStdioServer(configFromFlags(opts)));

  program
    .command('list')
    .description('List the available tools')
    .action(() => {
      for (const t of ALL_TOOLS) process.stdout.write(`${commandName(t.name).padEnd(30)} ${t.title}\n`);
    });

  program
    .command('schema <tool>')
    .description('Print the input and output JSON schema of a tool')
    .action((name: string) => {
      const tool = ALL_TOOLS.find((t) => t.name === name || commandName(t.name) === name || ALIASES[t.name] === name);
      if (!tool) throw new UsageError(`Unknown tool: ${name}`);
      process.stdout.write(JSON.stringify({ name: tool.name, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema }, null, 2) + '\n');
    });

  program
    .command('doctor')
    .description('Check which optional dependencies (Chromium, FFmpeg, Blender, ...) are available')
    .action(async () => {
      for (const d of await detectDependencies(configFromFlags({}))) {
        process.stdout.write(`${d.available ? 'ok     ' : 'missing'}  ${d.name.padEnd(14)} ${d.usedBy.join(', ')}${d.hint ? `  (${d.hint})` : ''}\n`);
      }
    });

  program
    .command('config <client>')
    .description(`Print MCP client configuration (${MCP_CLIENTS.join(' | ')})`)
    .option('--root <dir...>', 'directories the server may access', [process.cwd()])
    .action((client: string, opts: { root: string[] }) => {
      if (!MCP_CLIENTS.includes(client as McpClient)) throw new UsageError(`Unknown client "${client}". Use one of: ${MCP_CLIENTS.join(', ')}`);
      const require = createRequire(import.meta.url);
      const serverBin = path.join(path.dirname(require.resolve('@3dx/server')), 'bin.js');
      const args = opts.root.flatMap((r) => ['--root', path.resolve(r)]);
      process.stdout.write(mcpClientConfig(client as McpClient, serverBin, args) + '\n');
    });

  return program;
}

export async function main(argv: string[] = process.argv): Promise<void> {
  try {
    await buildProgram().parseAsync(argv);
  } catch (e) {
    process.stderr.write(`3dx: ${(e as Error).message}\n`);
    process.exitCode = e instanceof UsageError ? 2 : 1;
  }
}
