export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY = /(token|secret|passw(or)?d|passwd|authorization|cookie|api[-_]?key|access[-_]?key|private[-_]?key|credential|bearer|session)/i;
const SECRET_ENV_KEY = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH)/i;

export interface Redactor {
  redactString(s: string): string;
  redactValue<T>(v: T): T;
}

/** Builds a redactor that scrubs credential-looking strings, secret-named keys, and the values of secret-looking env vars. */
export function createRedactor(opts: { env?: NodeJS.ProcessEnv; extraSecrets?: string[] } = {}): Redactor {
  const env = opts.env ?? process.env;
  const literals = new Set<string>(opts.extraSecrets?.filter((s) => s.length >= 6));
  for (const [k, v] of Object.entries(env)) {
    if (v && v.length >= 8 && SECRET_ENV_KEY.test(k)) literals.add(v);
  }
  const literalList = [...literals].sort((a, b) => b.length - a.length);

  const redactString = (input: string): string => {
    let s = input;
    for (const lit of literalList) s = s.split(lit).join('[REDACTED]');
    s = s.replace(/\b(cookie|set-cookie|authorization|proxy-authorization|x-api-key)\s*[:=]\s*[^\r\n]+/gi, '$1: [REDACTED]');
    s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
    s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
    s = s.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');
    s = s.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
    s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
    s = s.replace(
      /((?:token|secret|passw(?:or)?d|passwd|api[_-]?key|access[_-]?key|auth|session|signature|sig)[A-Za-z0-9_-]*\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&;,"']+)/gi,
      '$1[REDACTED]',
    );
    return s;
  };

  const redactValue = <T>(value: T): T => {
    const seen = new WeakSet<object>();
    const walk = (v: unknown, depth: number): unknown => {
      if (typeof v === 'string') {
        const r = redactString(v);
        return r.length > 2000 ? `${r.slice(0, 2000)}…[truncated ${r.length - 2000} chars]` : r;
      }
      if (v === null || typeof v !== 'object') return v;
      if (seen.has(v as object)) return '[Circular]';
      if (depth > 8) return '[MaxDepth]';
      seen.add(v as object);
      if (Array.isArray(v)) return v.slice(0, 200).map((x) => walk(x, depth + 1));
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : walk(val, depth + 1);
      }
      return out;
    };
    return walk(value, 0) as T;
  };

  return { redactString, redactValue };
}

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Where lines go. Defaults to stderr: stdout is reserved for the MCP protocol / CLI results. */
  sink?: (line: string) => void;
  redactor?: Redactor;
  base?: Record<string, unknown>;
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? ((process.env.TOOLKIT_LOG_LEVEL as LogLevel | undefined) ?? 'info');
  const sink = opts.sink ?? ((line: string) => void process.stderr.write(line + '\n'));
  const redactor = opts.redactor ?? createRedactor();
  const base = opts.base ?? {};

  const emit = (lvl: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    if (ORDER[lvl] < ORDER[level]) return;
    const rec = redactor.redactValue({ ts: new Date().toISOString(), level: lvl, event, ...base, ...(fields ?? {}) });
    sink(JSON.stringify(rec));
  };
  return {
    debug: (e, f) => emit('debug', e, f),
    info: (e, f) => emit('info', e, f),
    warn: (e, f) => emit('warn', e, f),
    error: (e, f) => emit('error', e, f),
    child: (fields) => createLogger({ level, sink, redactor, base: { ...base, ...fields } }),
  };
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  },
};
