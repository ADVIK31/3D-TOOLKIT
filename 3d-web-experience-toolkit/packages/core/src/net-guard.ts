import * as dns from 'node:dns';
import * as net from 'node:net';
import { ToolkitError } from './errors.js';
import type { ToolkitConfig } from './config.js';

export type Resolver = (host: string) => Promise<string[]>;

export const defaultResolver: Resolver = async (host) => {
  const res = await dns.promises.lookup(host, { all: true, verbatim: true });
  return res.map((r) => r.address);
};

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}
const inV4 = (ip: string, base: string, bits: number): boolean => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
};

function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  // Embedded IPv4 tail (::ffff:1.2.3.4)
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const v4 = tail[1]!.split('.').map(Number);
    s = s.slice(0, s.length - tail[1]!.length) + ((v4[0]! << 8) | v4[1]!).toString(16) + ':' + ((v4[2]! << 8) | v4[3]!).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
  const groups = halves.length === 1 ? head : [...head, ...Array(missing).fill('0'), ...rest];
  const nums = groups.map((g) => parseInt(g || '0', 16));
  return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
}

/** Cloud metadata endpoints are never reachable, even with allowLocal. */
export function isMetadataAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return inV4(ip, '169.254.0.0', 16) || ip === '100.100.100.200';
  const g = net.isIPv6(ip) ? expandV6(ip) : null;
  if (!g) return false;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isMetadataAddress(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  return (g[0]! & 0xffc0) === 0xfe80 || (g[0] === 0xfd00 && g[1] === 0x0ec2);
}

/** True for loopback, private, link-local, CGNAT, unspecified, multicast and other non-public ranges (v4 and v6). */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    return (
      inV4(ip, '0.0.0.0', 8) ||
      inV4(ip, '10.0.0.0', 8) ||
      inV4(ip, '100.64.0.0', 10) ||
      inV4(ip, '127.0.0.0', 8) ||
      inV4(ip, '169.254.0.0', 16) ||
      inV4(ip, '172.16.0.0', 12) ||
      inV4(ip, '192.0.0.0', 24) ||
      inV4(ip, '192.168.0.0', 16) ||
      inV4(ip, '198.18.0.0', 15) ||
      inV4(ip, '224.0.0.0', 4) ||
      inV4(ip, '240.0.0.0', 4)
    );
  }
  if (net.isIPv6(ip)) {
    const g = expandV6(ip);
    if (!g) return true; // unparseable: fail closed
    if (g.every((x) => x === 0)) return true; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
      return isPrivateAddress(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`); // v4-mapped / compatible
    }
    if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
    if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64
    if (g[0] === 0x2002) return isPrivateAddress(`${g[1]! >> 8}.${g[1]! & 255}.${g[2]! >> 8}.${g[2]! & 255}`); // 6to4
    return false;
  }
  return true;
}

const normHost = (h: string): string => h.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

/** `example.com` matches itself; `*.example.com` matches any subdomain (not the apex). */
export function hostMatches(host: string, pattern: string): boolean {
  const h = normHost(host);
  const p = normHost(pattern.trim());
  if (!p) return false;
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

export const isHostAllowlisted = (host: string, config: ToolkitConfig): boolean =>
  config.allowedHosts.some((p) => hostMatches(host, p));

const LOCAL_NAME = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i;

async function addressesFor(host: string, resolver: Resolver): Promise<string[]> {
  if (net.isIP(host)) return [host];
  try {
    return await resolver(host);
  } catch {
    throw new ToolkitError('URL_FORBIDDEN', `Could not resolve host: ${host}`);
  }
}

function checkAddresses(host: string, addrs: string[], config: ToolkitConfig, allowlisted: boolean): void {
  if (addrs.length === 0) throw new ToolkitError('URL_FORBIDDEN', `Host resolved to no addresses: ${host}`);
  for (const a of addrs) {
    if (isMetadataAddress(a)) throw new ToolkitError('URL_FORBIDDEN', `Host resolves to a link-local/metadata address (${a}); never allowed`);
    if (isPrivateAddress(a) && !(config.allowLocal && allowlisted)) {
      throw new ToolkitError('URL_FORBIDDEN', `Host ${host} resolves to a private/loopback address (${a})`, {
        hint: 'Private targets need both an allowlist entry and --allow-local (ALLOW_LOCAL=1).',
      });
    }
  }
}

/**
 * Strict check for top-level URLs a tool is asked to visit (deny-all by default):
 * http(s) only, no credentials, host on the allowlist, and every resolved IP public (unless allowLocal + allowlisted).
 */
export async function assertUrlAllowed(raw: string, config: ToolkitConfig, resolver: Resolver = defaultResolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolkitError('INVALID_INPUT', `Not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolkitError('URL_FORBIDDEN', `Protocol not allowed: ${url.protocol}`, { hint: 'Only http(s) is permitted.' });
  }
  if (url.username || url.password) throw new ToolkitError('URL_FORBIDDEN', 'URLs with embedded credentials are not allowed');
  const host = normHost(url.hostname);
  if (config.allowedHosts.length === 0) {
    throw new ToolkitError('URL_FORBIDDEN', 'No hosts are allowlisted (default deny-all).', {
      hint: 'Start the server/CLI with --allow-host <host> (or URL_ALLOWLIST=host1,host2).',
    });
  }
  if (!isHostAllowlisted(host, config)) throw new ToolkitError('URL_FORBIDDEN', `Host is not on the allowlist: ${host}`);
  checkAddresses(host, await addressesFor(host, resolver), config, true);
  return url;
}

/**
 * Looser check for sub-resources a page requests: public hosts are fine, internal addresses are not.
 * Returns the vetted IP address (so a caller can connect to exactly what was checked), or null for data:/blob:/about:.
 */
export async function assertNotInternal(raw: string, config: ToolkitConfig, resolver: Resolver = defaultResolver): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolkitError('INVALID_INPUT', `Not a valid URL: ${raw}`);
  }
  if (url.protocol === 'data:' || url.protocol === 'blob:' || url.protocol === 'about:') return null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new ToolkitError('URL_FORBIDDEN', `Protocol not allowed: ${url.protocol}`);
  }
  const host = normHost(url.hostname);
  const allowlisted = isHostAllowlisted(host, config);
  if (LOCAL_NAME.test(host) && !(config.allowLocal && allowlisted)) {
    throw new ToolkitError('URL_FORBIDDEN', `Internal hostname blocked: ${host}`);
  }
  const addresses = await addressesFor(host, resolver);
  checkAddresses(host, addresses, config, allowlisted);
  return addresses[0]!;
}

/* ------------------------------------------------------------------ robots.txt */

interface RobotsGroup {
  agents: string[];
  rules: Array<{ allow: boolean; pattern: string }>;
}

export function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if (field === 'allow' || field === 'disallow') {
      lastWasAgent = false;
      if (current && value !== '') current.rules.push({ allow: field === 'allow', pattern: value });
    } else {
      lastWasAgent = false;
    }
  }
  return groups;
}

function patternToRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + body + (anchored ? '$' : ''));
}

/** RFC 9309 matching: most specific agent group wins; the longest matching rule wins; Allow beats Disallow on ties. */
export function robotsAllows(groups: RobotsGroup[], userAgent: string, pathWithQuery: string): boolean {
  const ua = userAgent.toLowerCase();
  let matched = groups.filter((g) => g.agents.some((a) => a !== '*' && ua.includes(a)));
  if (matched.length === 0) matched = groups.filter((g) => g.agents.includes('*'));
  let best: { allow: boolean; len: number } | null = null;
  for (const g of matched) {
    for (const r of g.rules) {
      if (patternToRegex(r.pattern).test(pathWithQuery)) {
        const len = r.pattern.length;
        if (!best || len > best.len || (len === best.len && r.allow)) best = { allow: r.allow, len };
      }
    }
  }
  return best ? best.allow : true;
}

export interface RobotsResult {
  allowed: boolean;
  checked: boolean;
  warning?: string;
}

export async function checkRobots(url: URL, config: ToolkitConfig, fetchImpl: typeof fetch = fetch): Promise<RobotsResult> {
  if (!config.respectRobots) return { allowed: true, checked: false };
  const robotsUrl = new URL('/robots.txt', url.origin);
  try {
    const res = await fetchImpl(robotsUrl, {
      redirect: 'manual',
      headers: { 'user-agent': config.userAgent },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status >= 500) return { allowed: false, checked: true, warning: `robots.txt returned ${res.status}; treated as disallow-all (RFC 9309)` };
    if (res.status >= 300) return { allowed: true, checked: true };
    const text = (await res.text()).slice(0, 500_000);
    const groups = parseRobots(text);
    return { allowed: robotsAllows(groups, config.userAgent, url.pathname + url.search), checked: true };
  } catch (e) {
    return { allowed: true, checked: false, warning: `robots.txt could not be fetched (${(e as Error).message}); continuing` };
  }
}
