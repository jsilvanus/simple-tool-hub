import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson } from '../src/catalogue/hash.js';
import { sanitizeTool, stripControl, summaryOf, SCHEMA_MAX_BYTES, DESCRIPTION_MAX_CHARS } from '../src/catalogue/sanitize.js';
import { createCatalogue } from '../src/catalogue/index.js';
import { validateConfig } from '../src/config.js';

const schema = { type: 'object', properties: { text: { type: 'string' } } };
const tool = (name, extra = {}) => ({ name, description: `${name} tool`, inputSchema: schema, annotations: { readOnlyHint: true }, ...extra });

test('stripControl removes NULs, escapes, bidi overrides and zero-width characters, keeps newlines', () => {
  const dirty = 'a\u0000b\u001bc\u202Ed\u2066e\u200Bf\uFEFFg\u00ADh\nline two\tend';
  assert.equal(stripControl(dirty), 'abcdefgh\nline two end');
});

test('stripControl turns CRLF and U+2028/2029 into plain line breaks or spaces', () => {
  assert.equal(stripControl('one\r\ntwo\u2028three'), 'one\ntwo three');
});

test('sanitizeTool cleans the title and description and caps the description', () => {
  const long = 'x'.repeat(DESCRIPTION_MAX_CHARS + 500);
  const r = sanitizeTool('docs', tool('echo', { title: 'Ec\u202Eho', description: `\u200B${long}` }));
  assert.equal(r.reason, null);
  assert.equal(r.capability.title, 'Echo');
  assert.equal(r.capability.description.length, DESCRIPTION_MAX_CHARS);
});

test('sanitizeTool does not split a surrogate pair when capping', () => {
  const r = sanitizeTool('docs', tool('emoji', { description: '😀'.repeat(DESCRIPTION_MAX_CHARS + 1) }));
  assert.equal(Array.from(r.capability.description).length, DESCRIPTION_MAX_CHARS);
  assert.equal(r.capability.description.includes('�'), false);
});

test('a tool whose id would not match [a-z0-9_.-] is dropped', () => {
  assert.equal(sanitizeTool('docs', tool('Echo')).capability, null);
  assert.match(sanitizeTool('docs', tool('Echo')).reason, /capability id/);
  assert.equal(sanitizeTool('docs', tool('has space')).capability, null);
});

test('the id length limit is 128 characters', () => {
  const fits = sanitizeTool('docs', tool('a'.repeat(128 - 'docs.'.length)));
  assert.ok(fits.capability);
  assert.equal(fits.capability.id.length, 128);
  assert.equal(sanitizeTool('docs', tool('a'.repeat(129 - 'docs.'.length))).capability, null);
});

test('an inputSchema over 32 KiB drops the tool, and one just under passes', () => {
  const big = { type: 'object', description: 'y'.repeat(SCHEMA_MAX_BYTES) };
  assert.match(sanitizeTool('docs', tool('huge', { inputSchema: big })).reason, /32 KiB/);
  const small = { type: 'object', description: 'y'.repeat(SCHEMA_MAX_BYTES - 200) };
  assert.ok(sanitizeTool('docs', tool('fits', { inputSchema: small })).capability);
});

test('tools with the x-mcp-header extension are dropped, wherever it appears in the input schema', () => {
  const topLevel = { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } };
  const nested = { type: 'object', properties: { a: { type: 'object', properties: { b: { 'x-mcp-header': 'B' } } } } };
  assert.match(sanitizeTool('docs', tool('h1', { inputSchema: topLevel })).reason, /x-mcp-header/);
  assert.match(sanitizeTool('docs', tool('h2', { inputSchema: nested })).reason, /x-mcp-header/);
});

test('a tool without an object inputSchema is dropped', () => {
  assert.match(sanitizeTool('docs', tool('bare', { inputSchema: undefined })).reason, /inputSchema/);
});

test('annotations keep only boolean hints and a string title', () => {
  const r = sanitizeTool('docs', tool('ann', { annotations: { readOnlyHint: 'yes', destructiveHint: true, extra: 1 } }));
  assert.deepEqual(r.capability.annotations, { destructiveHint: true });
});

test('schema strings are cleaned but schema structure is kept', () => {
  const s = { type: 'object', properties: { q: { type: 'string', description: 'find\u202E me' } } };
  const r = sanitizeTool('docs', tool('schema', { inputSchema: s }));
  assert.equal(r.capability.inputSchema.properties.q.description, 'find me');
});

test('schemaHash is stable across key order and changes with any metadata change', () => {
  const base = sanitizeTool('docs', tool('stable')).capability.schemaHash;
  const reordered = {
    annotations: { readOnlyHint: true },
    inputSchema: { properties: { text: { type: 'string' } }, type: 'object' },
    description: 'stable tool',
    name: 'stable',
  };
  assert.equal(sanitizeTool('docs', reordered).capability.schemaHash, base);
  assert.notEqual(sanitizeTool('docs', tool('stable', { description: 'changed' })).capability.schemaHash, base);
  assert.notEqual(sanitizeTool('docs', tool('stable', { annotations: { readOnlyHint: false } })).capability.schemaHash, base);
  assert.notEqual(sanitizeTool('docs', tool('stable', { title: 'Other' })).capability.schemaHash, base);
  assert.notEqual(sanitizeTool('docs', tool('stable', { outputSchema: { type: 'object' } })).capability.schemaHash, base);
  assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }] }), '{"a":[{"d":1}],"b":1}');
});

test('summaryOf returns the first non-empty line, capped at 200 characters', () => {
  assert.equal(summaryOf('\n\nFirst line\nsecond'), 'First line');
  assert.equal(summaryOf('x'.repeat(300)).length, 200);
  assert.equal(summaryOf(''), '');
});

test('the catalogue logs a dropped tool with its reason', () => {
  const warnings = [];
  const logger = { info() {}, debug() {}, error() {}, warn: (obj, msg) => { warnings.push({ obj, msg }); } };
  const config = validateConfig({ servers: [{ id: 'docs', title: 'Docs', transport: { type: 'http', url: 'https://d.example/mcp' } }] }, { env: {} });
  const catalogue = createCatalogue({ config, logger });
  catalogue.ingest('docs', [tool('Bad'), tool('good')]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].obj.reason, 'capability id is outside [a-z0-9_.-] or too long');
  assert.equal(catalogue.visibleCapabilities(null).map((c) => c.id).join(','), 'docs.good');
});
