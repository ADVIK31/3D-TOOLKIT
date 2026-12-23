import * as path from 'node:path';
import { configFromEnv, type ConfigOverrides, type ToolkitConfig } from '@3dx/core';

export interface PolicyFlags {
  root?: string[];
  allowHost?: string[];
  allowLocal?: boolean;
  writeOutputs?: boolean;
  artifactsDir?: string;
  robots?: boolean;
}

/** Operator policy: environment variables first, command-line flags win. Tool arguments can never widen it. */
export function configFromFlags(flags: PolicyFlags, env: NodeJS.ProcessEnv = process.env): ToolkitConfig {
  const o: ConfigOverrides = {};
  if (flags.root?.length) o.roots = flags.root.map((r) => path.resolve(r));
  if (flags.allowHost?.length) o.allowedHosts = flags.allowHost.map((h) => h.toLowerCase());
  if (flags.allowLocal) o.allowLocal = true;
  if (flags.writeOutputs) o.writeOutputs = true;
  if (flags.artifactsDir) o.outputDir = flags.artifactsDir;
  if (flags.robots === false) o.respectRobots = false;
  return configFromEnv(env, o);
}

/** Parses the policy flags accepted by the server binary. */
export function parsePolicyArgs(argv: string[]): PolicyFlags {
  const flags: PolicyFlags = {};
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = argv[i]!.split(/=(.*)/s);
    const value = (): string => {
      const v = inline ?? argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${name} needs a value`);
      return v;
    };
    switch (name) {
      case '--root':
        (flags.root ??= []).push(value());
        break;
      case '--allow-host':
        (flags.allowHost ??= []).push(value());
        break;
      case '--allow-local':
        flags.allowLocal = true;
        break;
      case '--write-outputs':
        flags.writeOutputs = true;
        break;
      case '--artifacts-dir':
        flags.artifactsDir = value();
        break;
      case '--no-robots':
        flags.robots = false;
        break;
      default:
        throw new Error(`Unknown option: ${name}`);
    }
  }
  return flags;
}
