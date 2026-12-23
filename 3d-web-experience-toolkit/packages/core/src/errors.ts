export type ErrorCode =
  | 'INVALID_INPUT'
  | 'PATH_FORBIDDEN'
  | 'URL_FORBIDDEN'
  | 'WRITE_NOT_ENABLED'
  | 'DEPENDENCY_MISSING'
  | 'TIMEOUT'
  | 'LIMIT_EXCEEDED'
  | 'NOT_FOUND'
  | 'BLOCKED'
  | 'UNKNOWN_TOOL'
  | 'OUTPUT_INVALID'
  | 'CANCELLED'
  | 'TOOL_FAILED';

export interface ErrorInfo {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

/** Error with a stable machine-readable code. Tools throw this; the registry turns it into a structured error. */
export class ToolkitError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ToolkitError';
    this.code = code;
    this.details = details;
  }

  toJSON(): ErrorInfo {
    return { code: this.code, message: this.message, ...(this.details !== undefined ? { details: this.details } : {}) };
  }
}

export function toErrorInfo(e: unknown): ErrorInfo {
  if (e instanceof ToolkitError) return e.toJSON();
  if (e instanceof Error) {
    if (e.name === 'AbortError') return { code: 'CANCELLED', message: 'Operation cancelled' };
    return { code: 'TOOL_FAILED', message: e.message };
  }
  return { code: 'TOOL_FAILED', message: String(e) };
}
