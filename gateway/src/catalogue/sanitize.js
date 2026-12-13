// Sanitising of downstream tool metadata before it can reach a model. Downstream names,
// descriptions and schemas are untrusted text (tool poisoning), so they are cleaned here.
// See docs/mcp-gateway-plan.md section 3.
import { canonicalJson, sha256Hex } from './hash.js';

export const CAPABILITY_ID_RE = /^[a-z0-9_.-]{1,128}$/;
export const DESCRIPTION_MAX_CHARS = 1000;
export const TITLE_MAX_CHARS = 200;
export const SUMMARY_MAX_CHARS = 200;
export const SCHEMA_MAX_BYTES = 32 * 1024;

const HINT_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
/** Control, format (bidi overrides, zero-width joiners, BOM), private-use and lone-surrogate code points. */
const STRIP_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;
/** An extension the downstream manager's SEP-2243 check would normally reject; we refuse such tools outright. */
const MCP_HEADER_EXTENSION = 'x-mcp-header';

/** @param {unknown} v */
function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Removes characters that can hide or reorder text. Newlines are kept, tabs become spaces,
 * and U+2028/U+2029 become spaces. Does not trim.
 * @param {string} text
 * @returns {string}
 */
export function stripControl(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, ' ')
    .replace(STRIP_RE, (ch) => {
      if (ch === '\n') return '\n';
      if (ch === '\t') return ' ';
      return '';
    });
}

/**
 * Caps a string at `max` code points (never splitting a surrogate pair).
 * @param {string} text
 * @param {number} max
 */
export function capChars(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

/** Strings inside a schema are cleaned too; keys and structure are left as they are. @param {any} value @returns {any} */
function cleanSchema(value) {
  if (typeof value === 'string') return stripControl(value);
  if (Array.isArray(value)) return value.map(cleanSchema);
  if (isObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cleanSchema(value[key]);
    return out;
  }
  return value;
}

/** True when any object inside the value has the x-mcp-header key. @param {any} value */
function hasMcpHeaderExtension(value) {
  if (Array.isArray(value)) return value.some(hasMcpHeaderExtension);
  if (isObject(value)) {
    if (Object.hasOwn(value, MCP_HEADER_EXTENSION)) return true;
    return Object.values(value).some(hasMcpHeaderExtension);
  }
  return false;
}

/** @param {any} annotations */
function normalizeAnnotations(annotations) {
  const out = {};
  if (!isObject(annotations)) return out;
  for (const key of HINT_KEYS) {
    if (typeof annotations[key] === 'boolean') out[key] = annotations[key];
  }
  if (typeof annotations.title === 'string') {
    out.title = capChars(stripControl(annotations.title).replace(/\n/g, ' ').trim(), TITLE_MAX_CHARS);
  }
  return out;
}

/**
 * @typedef {{
 *   id: string, serverId: string, toolName: string, title: string, description: string,
 *   inputSchema: any, outputSchema: any, annotations: any,
 *   schemaHash: string, source: 'tool' | 'provider', requiresAccount?: string,
 * }} CapabilityFields
 */

/** @param {string} reason */
function rejected(reason) {
  return { capability: null, reason };
}

/**
 * Turns one raw downstream tool into a capability's fields, or says why it is dropped.
 * The schema hash is taken over the raw metadata, so any byte-level change is detected even when
 * the sanitised text would look the same.
 * @param {string} serverId
 * @param {any} raw
 * @returns {{ capability: CapabilityFields | null, reason: string | null }}
 */
export function sanitizeTool(serverId, raw) {
  if (!isObject(raw) || typeof raw.name !== 'string') return rejected('tool has no name');
  const id = `${serverId}.${raw.name}`;
  if (!CAPABILITY_ID_RE.test(id)) return rejected('capability id is outside [a-z0-9_.-] or too long');
  if (!isObject(raw.inputSchema)) return rejected('tool has no object inputSchema');
  if (Buffer.byteLength(JSON.stringify(raw.inputSchema), 'utf8') > SCHEMA_MAX_BYTES) {
    return rejected('inputSchema exceeds 32 KiB');
  }
  if (raw.outputSchema !== undefined) {
    if (!isObject(raw.outputSchema)) return rejected('outputSchema is not an object');
    if (Buffer.byteLength(JSON.stringify(raw.outputSchema), 'utf8') > SCHEMA_MAX_BYTES) {
      return rejected('outputSchema exceeds 32 KiB');
    }
  }
  if (hasMcpHeaderExtension(raw.inputSchema) || hasMcpHeaderExtension(raw.outputSchema)) {
    return rejected('x-mcp-header extension is not supported');
  }

  const annotations = normalizeAnnotations(raw.annotations);
  const rawTitle = typeof raw.title === 'string' ? raw.title : annotations.title ?? raw.name;
  const title = capChars(stripControl(rawTitle).replace(/\n/g, ' ').trim(), TITLE_MAX_CHARS) || raw.name;
  const description = capChars(
    stripControl(typeof raw.description === 'string' ? raw.description : '').trim(),
    DESCRIPTION_MAX_CHARS,
  );

  // `source` and `requiresAccount` are undefined for plain tools, and canonicalJson drops undefined,
  // so plain tools keep the hash they had before provider items existed.
  const isProvider = raw.source === 'provider';
  const schemaHash = sha256Hex(canonicalJson({
    name: raw.name,
    title: raw.title,
    description: raw.description,
    inputSchema: raw.inputSchema,
    outputSchema: raw.outputSchema,
    annotations: raw.annotations,
    source: isProvider ? 'provider' : undefined,
    requiresAccount: isProvider ? raw.requiresAccount : undefined,
  }));

  return {
    reason: null,
    capability: {
      id,
      serverId,
      toolName: raw.name,
      title,
      description,
      inputSchema: cleanSchema(raw.inputSchema),
      outputSchema: raw.outputSchema === undefined ? undefined : cleanSchema(raw.outputSchema),
      annotations,
      schemaHash,
      source: isProvider ? 'provider' : 'tool',
      ...(isProvider && raw.requiresAccount !== undefined ? { requiresAccount: raw.requiresAccount } : {}),
    },
  };
}

/**
 * First non-empty line of a description, capped for search results.
 * @param {string} description
 */
export function summaryOf(description) {
  const line = description.split('\n').find((l) => l.trim() !== '') ?? '';
  return capChars(line.trim(), SUMMARY_MAX_CHARS);
}
