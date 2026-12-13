import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogue, globMatches, isVisibleTo } from '../src/catalogue/index.js';
import { validateConfig } from '../src/config.js';

const schema = { type: 'object', properties: {} };
/**
 * @param {string} name
 * @param {any} [annotations]
 */
const tool = (name, annotations = { readOnlyHint: true }) => ({ name, description: `${name}`, inputSchema: schema, annotations });

/** Builds a catalogue with one server and the given tool entries, all pinned. */
function build(serverExtra, tools) {
  const config = validateConfig({
    servers: [{ id: 'svc', title: 'Svc', transport: { type: 'http', url: 'https://svc.example/mcp' }, ...serverExtra }],
  }, { env: {} });
  const catalogue = createCatalogue({ config });
  catalogue.ingest('svc', tools);
  return catalogue;
}

const names = (list) => list.map((c) => c.toolName).sort();
const admin = { sub: 'u1', email: null, groups: ['admins'] };
const member = { sub: 'u2', email: null, groups: ['staff'] };

test('glob supports * and ? only and escapes other characters', () => {
  assert.equal(globMatches('read_*', 'read_file'), true);
  assert.equal(globMatches('read_*', 'write_file'), false);
  assert.equal(globMatches('f?le', 'file'), true);
  assert.equal(globMatches('f?le', 'fiile'), false);
  assert.equal(globMatches('a.b', 'axb'), false, 'dot is literal');
  assert.equal(globMatches('a+b(c)', 'a+b(c)'), true, 'regex metacharacters are literal');
});

test('server groups: empty means every user, otherwise the user must share a group', () => {
  const open = build({}, [tool('t')]);
  assert.equal(open.visibleCapabilities(null).length, 1);
  const gated = build({ groups: ['admins'] }, [tool('t')]);
  assert.equal(gated.visibleCapabilities(admin).length, 1);
  assert.equal(gated.visibleCapabilities(member).length, 0);
  assert.equal(gated.visibleCapabilities(null).length, 0, 'unauthenticated users have no groups');
});

test('a disabled server is never visible', () => {
  const server = /** @type {any} */ ({ id: 'svc', enabled: false, groups: [], tools: { allow: [], deny: [], groups: {} }, policy: { readOnly: false, allowDestructive: false } });
  assert.equal(isVisibleTo({ toolName: 't', annotations: {} }, server, admin), false);
});

test('tools.allow with globs limits the tools; tools.deny always hides, even when allowed', () => {
  const c = build({ tools: { allow: ['read_*', 'list_*'], deny: ['*_secret'] } },
    [tool('read_file'), tool('list_items'), tool('write_file'), tool('read_secret')]);
  assert.deepEqual(names(c.visibleCapabilities(null)), ['list_items', 'read_file']);
  const denied = build({ tools: { allow: ['read_*'], deny: ['read_secret'] } }, [tool('read_secret'), tool('read_ok')]);
  assert.deepEqual(names(denied.visibleCapabilities(null)), ['read_ok']);
});

test('tools.groups limits a tool to listed groups; tools without an entry are open', () => {
  const c = build({ tools: { groups: { reset: ['admins'] } } }, [tool('reset'), tool('look')]);
  assert.deepEqual(names(c.visibleCapabilities(admin)), ['look', 'reset']);
  assert.deepEqual(names(c.visibleCapabilities(member)), ['look']);
  assert.deepEqual(names(c.visibleCapabilities(null)), ['look']);
});

test('a tool named like an Object.prototype property is not treated as having groups', () => {
  const c = build({}, [tool('constructor'), tool('__proto__')]);
  assert.deepEqual(names(c.visibleCapabilities(null)), ['__proto__', 'constructor']);
});

test('policy.readOnly hides tools without readOnlyHint true', () => {
  const c = build({ policy: { readOnly: true } }, [
    tool('reads', { readOnlyHint: true }),
    tool('unmarked', {}),
    tool('hinted_false', { readOnlyHint: false }),
  ]);
  assert.deepEqual(names(c.visibleCapabilities(null)), ['reads']);
});

test('destructive tools are hidden by default and visible when allowDestructive is true', () => {
  const tools = [tool('nuke', { destructiveHint: true }), tool('look', { readOnlyHint: true })];
  assert.deepEqual(names(build({}, tools).visibleCapabilities(null)), ['look']);
  assert.deepEqual(names(build({ policy: { allowDestructive: true } }, tools).visibleCapabilities(null)), ['look', 'nuke']);
});

test('a destructive tool is visible only when listed by exact name in tools.allow, not through a glob', () => {
  const tools = [tool('nuke', { destructiveHint: true }), tool('wipe', { destructiveHint: true })];
  const exact = build({ tools: { allow: ['nuke'] } }, tools);
  assert.deepEqual(names(exact.visibleCapabilities(null)), ['nuke']);
  const glob = build({ tools: { allow: ['*'] } }, tools);
  assert.deepEqual(names(glob.visibleCapabilities(null)), []);
});

test('an explicit allow does not override deny', () => {
  const c = build({ tools: { allow: ['nuke'], deny: ['nuke'] } }, [tool('nuke', { destructiveHint: true })]);
  assert.deepEqual(c.visibleCapabilities(null), []);
});

test('canUse mirrors visibility and is false for unknown ids', () => {
  const c = build({ groups: ['admins'], policy: { readOnly: true } }, [tool('reads'), tool('writes', {})]);
  assert.equal(c.canUse(admin, 'svc.reads'), true);
  assert.equal(c.canUse(member, 'svc.reads'), false);
  assert.equal(c.canUse(admin, 'svc.writes'), false);
  assert.equal(c.canUse(admin, 'svc.missing'), false);
});

test('a pending capability is not usable, even for a user who could see it', () => {
  const config = validateConfig({ servers: [{ id: 'svc', title: 'Svc', transport: { type: 'http', url: 'https://svc.example/mcp' } }] }, { env: {} });
  const c = createCatalogue({ config });
  c.ingest('svc', [tool('one')]);
  c.ingest('svc', [tool('one'), tool('two')]);
  assert.equal(c.canUse(null, 'svc.two'), false);
  assert.equal(c.describe(null, 'svc.two'), null);
});
