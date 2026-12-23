import { ToolkitError } from './errors.js';

/** The JSON Schema subset the toolkit uses for tool inputs/outputs (also what MCP `tools/list` advertises). */
export interface JsonSchema {
  type?: string | string[];
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  format?: string;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  examples?: unknown[];
  [key: string]: unknown;
}

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  switch (t) {
    case 'object':
      return typeOf(v) === 'object';
    case 'array':
      return Array.isArray(v);
    case 'string':
      return typeof v === 'string';
    case 'boolean':
      return typeof v === 'boolean';
    case 'null':
      return v === null;
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v);
    default:
      return false;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isUri(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol.length > 1;
  } catch {
    return false;
  }
}

function check(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
  if (errors.length >= 25) return;
  const at = path === '' ? '(root)' : path;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${at}: expected ${types.join(' | ')}, got ${typeOf(value)}`);
      return;
    }
  }
  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    errors.push(`${at}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, value))) {
    errors.push(`${at}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength} characters`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: does not match pattern ${schema.pattern}`);
    if (schema.format === 'uri' && !isUri(value)) errors.push(`${at}: not a valid URI`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: must be <= ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at}: needs at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at}: allows at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, i) => check(schema.items as JsonSchema, item, `${path}/${i}`, errors));
  }
  if (typeOf(value) === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!has(obj, key)) errors.push(`${at}: missing required property "${key}"`);
    }
    const props = schema.properties ?? {};
    for (const key of Object.keys(obj)) {
      if (has(props, key)) {
        check(props[key] as JsonSchema, obj[key], `${path}/${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${at}: unknown property "${key}"`);
      } else if (typeof schema.additionalProperties === 'object') {
        check(schema.additionalProperties, obj[key], `${path}/${key}`, errors);
      }
    }
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((s) => {
      const e: string[] = [];
      check(s, value, path, e);
      return e.length === 0;
    });
    if (matches.length !== 1) errors.push(`${at}: must match exactly one of the allowed shapes (matched ${matches.length})`);
  }
  if (schema.anyOf) {
    const ok = schema.anyOf.some((s) => {
      const e: string[] = [];
      check(s, value, path, e);
      return e.length === 0;
    });
    if (!ok) errors.push(`${at}: must match at least one of the allowed shapes`);
  }
}

/** Returns a list of human-readable problems (empty when valid). */
export function validateAgainstSchema(schema: JsonSchema, value: unknown): string[] {
  const errors: string[] = [];
  check(schema, value, '', errors);
  return errors;
}

export function assertValid(schema: JsonSchema, value: unknown, label = 'input'): void {
  const errors = validateAgainstSchema(schema, value);
  if (errors.length > 0) {
    throw new ToolkitError('INVALID_INPUT', `Invalid ${label}: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1} more)` : ''}`, { errors });
  }
}
