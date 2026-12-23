import { ToolkitError } from '@3dx/core';

export const str = (extra: Record<string, unknown> = {}) => ({ type: 'string', ...extra });
export const num = (extra: Record<string, unknown> = {}) => ({ type: 'number', ...extra });
export const bool = (extra: Record<string, unknown> = {}) => ({ type: 'boolean', ...extra });
export const arr = (items: object, extra: Record<string, unknown> = {}) => ({ type: 'array', items, ...extra });

export const SAFE_IDENT = /^[A-Za-z_$][\w$]*$/;
export const SAFE_PATH = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;

export function toPascal(s: string, fallback = 'Scene'): string {
  const out = s.replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');
  return /^[A-Za-z]/.test(out) ? out : fallback;
}

export function toCamel(s: string, fallback = 'item'): string {
  const p = toPascal(s, '');
  return p ? p[0]!.toLowerCase() + p.slice(1) : fallback;
}

/** CSS selectors from agents are untrusted: restrict length and character set, and refuse non-CSS engines. */
export function assertSafeSelector(sel: string): string {
  if (sel.length === 0 || sel.length > 200) throw new ToolkitError('INVALID_INPUT', 'Selector must be 1-200 characters');
  // eslint-disable-next-line no-control-regex
  if (/^\s*(xpath=|\/\/|js=|internal:|css=.*>>)/i.test(sel) || /[\u0000-\u001f<`\\{};]/.test(sel)) {
    throw new ToolkitError('INVALID_INPUT', `Selector contains disallowed characters or engines: ${sel.slice(0, 40)}`);
  }
  return sel;
}

export const round = (n: number, d = 2): number => Math.round(n * 10 ** d) / 10 ** d;
