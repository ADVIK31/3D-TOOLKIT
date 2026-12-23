export interface Limits {
  /** Navigation / interaction timeout for any headless-browser operation. */
  browserTimeoutMs: number;
  /** Hard ceiling for one tool call. */
  toolTimeoutMs: number;
  maxImageBytes: number;
  maxVideoBytes: number;
  /** Reject videos larger than this many pixels per frame (default 4K). */
  maxVideoPixels: number;
  maxFrames: number;
  maxHtmlBytes: number;
  maxConcurrency: number;
  /** Largest artifact that may be returned inline as a data URL when writes are disabled. */
  maxInlineArtifactBytes: number;
  maxScreenshots: number;
}

export interface ToolkitConfig {
  /** Absolute directories a tool call's `projectRoot` must live in. Defaults to the server's cwd. */
  roots: string[];
  /** Host patterns tools may contact: `example.com`, `*.example.com`, or an IP literal. Empty = deny all. */
  allowedHosts: string[];
  /** Allow allowlisted hosts that resolve to loopback/private addresses (local dev servers). */
  allowLocal: boolean;
  /** Allow tools to write files under projectRoot/outputDir. Off by default (tools are read-only). */
  writeOutputs: boolean;
  /** Output directory relative to projectRoot. */
  outputDir: string;
  respectRobots: boolean;
  userAgent: string;
  blenderPath?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  chromiumPath?: string;
  limits: Limits;
}

export const DEFAULT_LIMITS: Limits = {
  browserTimeoutMs: 30_000,
  toolTimeoutMs: 120_000,
  maxImageBytes: 10 * 1024 * 1024,
  maxVideoBytes: 100 * 1024 * 1024,
  maxVideoPixels: 3840 * 2160,
  maxFrames: 100,
  maxHtmlBytes: 5 * 1024 * 1024,
  maxConcurrency: 2,
  maxInlineArtifactBytes: 1_500_000,
  maxScreenshots: 20,
};

export const USER_AGENT = 'Mozilla/5.0 (compatible; 3d-web-toolkit/0.1; +https://github.com/3d-web-experience-toolkit)';

export type ConfigOverrides = Partial<Omit<ToolkitConfig, 'limits'>> & { limits?: Partial<Limits> };

export function createConfig(overrides: ConfigOverrides = {}): ToolkitConfig {
  return {
    roots: [process.cwd()],
    allowedHosts: [],
    allowLocal: false,
    writeOutputs: false,
    outputDir: '.3dx-output',
    respectRobots: true,
    userAgent: USER_AGENT,
    ...overrides,
    limits: { ...DEFAULT_LIMITS, ...(overrides.limits ?? {}) },
  };
}

const truthy = (v: string | undefined): boolean => v !== undefined && /^(1|true|yes|on)$/i.test(v.trim());

/**
 * Build a config from environment variables:
 * TOOLKIT_ROOT (path-delimited), URL_ALLOWLIST (comma-separated), ALLOW_LOCAL, WRITE_OUTPUTS, TOOLKIT_OUTPUT_DIR,
 * RESPECT_ROBOTS (set to 0 to disable), BLENDER_PATH, FFMPEG_PATH, FFPROBE_PATH, CHROMIUM_PATH.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env, overrides: ConfigOverrides = {}): ToolkitConfig {
  const fromEnv: ConfigOverrides = {};
  if (env.TOOLKIT_ROOT) fromEnv.roots = env.TOOLKIT_ROOT.split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  if (env.URL_ALLOWLIST) fromEnv.allowedHosts = env.URL_ALLOWLIST.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (env.ALLOW_LOCAL !== undefined) fromEnv.allowLocal = truthy(env.ALLOW_LOCAL);
  if (env.WRITE_OUTPUTS !== undefined) fromEnv.writeOutputs = truthy(env.WRITE_OUTPUTS);
  if (env.TOOLKIT_OUTPUT_DIR) fromEnv.outputDir = env.TOOLKIT_OUTPUT_DIR;
  if (env.RESPECT_ROBOTS !== undefined) fromEnv.respectRobots = !/^(0|false|no|off)$/i.test(env.RESPECT_ROBOTS.trim());
  if (env.BLENDER_PATH) fromEnv.blenderPath = env.BLENDER_PATH;
  if (env.FFMPEG_PATH) fromEnv.ffmpegPath = env.FFMPEG_PATH;
  if (env.FFPROBE_PATH) fromEnv.ffprobePath = env.FFPROBE_PATH;
  if (env.CHROMIUM_PATH) fromEnv.chromiumPath = env.CHROMIUM_PATH;
  return createConfig({ ...fromEnv, ...overrides, limits: overrides.limits });
}
