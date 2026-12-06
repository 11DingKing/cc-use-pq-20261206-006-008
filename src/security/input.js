import { createHash } from 'node:crypto';

export class Rejection extends Error {
  constructor(status, code, detail, fields = {}) {
    super(detail);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }

  response() {
    return { error: this.code, detail: this.message, ...this.fields };
  }
}

export function invalid(detail) {
  throw new Rejection(400, 'invalid_input', detail);
}

export function reject(status, code, detail, fields) {
  throw new Rejection(status, code, detail, fields);
}

export function object(value, keys, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    invalid(name + ' must contain exactly ' + keys.join(', '));
  }
  return value;
}

export function text(value, pattern, name) {
  if (typeof value !== 'string' || !pattern.test(value)) invalid(name + ' is invalid');
  return value;
}

export function id(value, name) {
  return text(value, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, name);
}

export function digest(value, name) {
  return text(value, /^[0-9a-f]{64}$/, name);
}

export function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) {
    invalid(name + ' must be an integer between ' + min + ' and ' + max);
  }
  return value;
}

export function choose(value, allowed, name) {
  if (!allowed.includes(value)) invalid(name + ' is not supported');
  return value;
}

export function array(value, min, max, name) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    invalid(name + ' requires between ' + min + ' and ' + max + ' entries');
  }
  return value;
}

export function unique(items, getKey, name) {
  const entries = new Map();
  for (const item of items) {
    const key = getKey(item);
    if (entries.has(key)) invalid(name + ' contains a duplicate: ' + key);
    entries.set(key, item);
  }
  return entries;
}

export function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function decodeBytes(value, count, name) {
  text(value, /^[A-Za-z0-9_-]+$/, name);
  if (value.length !== Math.ceil(count * 4 / 3)) invalid(name + ' has invalid length');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== count || bytes.toString('base64url') !== value) invalid(name + ' must be canonical base64url');
  return bytes;
}

function checkJsonKeys(source) {
  const containers = [];
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],]/gu)) {
    const parent = containers.at(-1);
    if (token === '{' || token === '[') {
      if (containers.length >= 24) invalid('JSON nesting exceeds the supported limit');
      containers.push(token === '{' ? { keys: new Set(), expecting: true } : null);
    } else if (token === '}' || token === ']') {
      containers.pop();
    } else if (token === ',' && parent) {
      parent.expecting = true;
    } else if (parent?.expecting) {
      const key = JSON.parse(token);
      if (parent.keys.has(key)) invalid('duplicate JSON object field');
      parent.keys.add(key);
      parent.expecting = false;
    }
  }
}

export function parseJson(buffer) {
  let value;
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    value = JSON.parse(source);
  } catch {
    invalid('invalid UTF-8 JSON');
  }
  checkJsonKeys(source);
  return value;
}

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
