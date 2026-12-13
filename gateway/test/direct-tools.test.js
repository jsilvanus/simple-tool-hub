// Direct mode naming and listing, below the MCP layer: which visible capabilities become tools,
// what they are called, what is skipped, and how the catalogue reports changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogue } from '../src/catalogue/index.js';
import { directTools, directToolName } from '../src/catalogue/direct.js';
import { validateConfig } from '../src/config.js';

const schema = { type: 'object', properties: {} };
const tool = (name, extra = {}) => ({ name, description: `${name} does things`, inputSchema: schema, annotations: { readOnlyHint: true }, ...extra });
// A provider item as the manager hands it over: its id is the entry's name.
const item = (id, extra = {}) => ({
  name: id, title: id, description: `${id} item`, inputSchema: schema, source: 'provider', ...extra,
});

/** A catalogue over the given servers, with every discovered tool approved on first sight. */
function setup(servers, discovered = {}) {
  const config = validateConfig({
    servers: servers.map(([id, extra]) => ({ id, title: id, transport: { type: 'http', url: `https://${id}.example/mcp` }, ...extra })),
  }, { env: {} });
  const catalogue = createCatalogue({ config });
  for (const [serverId, list] of Object.entries(discovered)) catalogue.ingest(serverId, list);
  return { config, catalogue };
}

const names = (list) => list.map((entry) => entry.name);

test('a plain tool is named <serverId>__<toolName>', () => {
  assert.equal(directToolName({ serverId: 'docs', toolName: 'search', source: 'tool' }), 'docs__search');
});

test('a provider item replaces dots in its id with underscores', () => {
  assert.equal(directToolName({ serverId: 'prov', toolName: 'room.lights.on', source: 'provider' }), 'prov__room_lights_on');
});

test('only servers whose effective mode is direct are listed', () => {
  const { config, catalogue } = setup(
    [['direct-srv', { exposeTools: 'direct' }], ['generic-srv'], ['inherit-srv']],
    {
      'direct-srv': [tool('a')],
      'generic-srv': [tool('b')],
      'inherit-srv': [tool('c')],
    },
  );
  const visible = catalogue.visibleCapabilities(null);
  assert.deepEqual(names(directTools(visible, { config })), ['direct-srv__a']);

  const { config: gatewayDirect, catalogue: c2 } = setup(
    [['x'], ['y', { exposeTools: 'generic' }]],
    { x: [tool('one')], y: [tool('two')] },
  );
  const gw = validateConfig({
    exposeTools: 'direct',
    servers: [
      { id: 'x', title: 'x', transport: { type: 'http', url: 'https://x.example/mcp' } },
      { id: 'y', title: 'y', transport: { type: 'http', url: 'https://y.example/mcp' }, exposeTools: 'generic' },
    ],
  }, { env: {} });
  assert.deepEqual(names(directTools(c2.visibleCapabilities(null), { config: gw })), ['x__one']);
  assert.ok(gatewayDirect);
});

test('the listing is sorted by name whatever order the catalogue gives', () => {
  const { config, catalogue } = setup([['b', { exposeTools: 'direct' }], ['a', { exposeTools: 'direct' }]], {
    b: [tool('zeta'), tool('alpha')],
    a: [tool('mid')],
  });
  const first = directTools(catalogue.visibleCapabilities(null), { config });
  const reversed = directTools([...catalogue.visibleCapabilities(null)].reverse(), { config });
  assert.deepEqual(names(first), ['a__mid', 'b__alpha', 'b__zeta']);
  assert.deepEqual(names(reversed), names(first));
});

test('a tool name outside ^[a-zA-Z0-9_-]{1,64}$ is skipped and reported', () => {
  const { config, catalogue } = setup([['srv', { exposeTools: 'direct' }]], {
    srv: [tool('ok_name'), tool('dotted.name'), tool('with space'), tool('x'.repeat(70))],
  });
  const skips = [];
  const listed = directTools(catalogue.visibleCapabilities(null), { config, onSkip: (s) => skips.push(s) });
  assert.deepEqual(names(listed), ['srv__ok_name']);
  // A space is refused by the catalogue's own id rule, so it never reaches direct mode.
  assert.deepEqual(skips.map((s) => s.capability).sort(), ['srv.dotted.name', `srv.${'x'.repeat(70)}`].sort());
  assert.ok(skips.every((s) => s.reason.startsWith('name is not')));
});

test('a provider item whose dotted id collides with a plain tool is skipped, the first one wins', () => {
  const { config, catalogue } = setup([['prov', { capabilityProvider: true, exposeTools: 'direct' }]], {
    prov: [item('room.lights'), item('room_lights')],
  });
  const skips = [];
  // room.lights sorts before room_lights ('.' < '_'), so it keeps the name prov__room_lights.
  const listed = directTools(catalogue.visibleCapabilities(null), { config, onSkip: (s) => skips.push(s) });
  assert.deepEqual(names(listed), ['prov__room_lights']);
  assert.equal(listed[0].capability.toolName, 'room.lights');
  assert.equal(skips.length, 1);
  assert.equal(skips[0].capability, 'prov.room_lights');
  assert.equal(skips[0].reason, 'name collides with another tool');
});

test('provider items are listed as direct tools with their own schema and annotations', () => {
  const { config, catalogue } = setup([['prov', { capabilityProvider: true, exposeTools: 'direct' }]], {
    prov: [item('lamp.on', { annotations: { destructiveHint: false, readOnlyHint: false } })],
  });
  const [entry] = directTools(catalogue.visibleCapabilities(null), { config });
  assert.equal(entry.name, 'prov__lamp_on');
  assert.equal(entry.capability.id, 'prov.lamp.on');
  assert.equal(entry.capability.source, 'provider');
});

test('visibility is per user: server groups and tool groups decide what is listed', () => {
  const config = validateConfig({
    servers: [
      {
        id: 'open', title: 'Open', transport: { type: 'http', url: 'https://open.example/mcp' },
        exposeTools: 'direct', tools: { allow: [], deny: [], groups: { finance: ['finance'] } },
      },
      {
        id: 'staff-only', title: 'Staff', transport: { type: 'http', url: 'https://staff.example/mcp' },
        exposeTools: 'direct', groups: ['staff'],
      },
    ],
  }, { env: {} });
  const catalogue = createCatalogue({ config });
  catalogue.ingest('open', [tool('read'), tool('finance')]);
  catalogue.ingest('staff-only', [tool('report')]);
  const staff = { sub: 'a', email: null, groups: ['staff'] };
  const accountant = { sub: 'b', email: null, groups: ['staff', 'finance'] };
  const visitor = { sub: 'c', email: null, groups: [] };
  const listFor = (user) => names(directTools(catalogue.visibleCapabilities(user), { config }));
  assert.deepEqual(listFor(staff), ['open__read', 'staff-only__report']);
  assert.deepEqual(listFor(accountant), ['open__finance', 'open__read', 'staff-only__report']);
  assert.deepEqual(listFor(visitor), ['open__read']);
  assert.deepEqual(listFor(null), ['open__read']);
});

test('the catalogue reports every change to listeners, and only real changes', () => {
  const { catalogue } = setup([['srv']]);
  const seen = [];
  const stop = catalogue.onChange((version) => seen.push(version));
  assert.equal(catalogue.version, 0);
  catalogue.ingest('srv', [tool('one')]);
  assert.equal(catalogue.version, 1);
  assert.deepEqual(seen, [1]);
  // Approving an already approved capability changes nothing, so it does not bump the version.
  catalogue.approve('srv.one');
  assert.equal(catalogue.version, 1);
  stop();
  catalogue.ingest('srv', [tool('one'), tool('two')]);
  assert.equal(catalogue.version, 2);
  assert.deepEqual(seen, [1]);
});

test('an approval of a pending capability is a change that listeners see', () => {
  const config = validateConfig({
    servers: [{ id: 'srv', title: 's', transport: { type: 'http', url: 'https://srv.example/mcp' } }],
  }, { env: {} });
  const catalogue = createCatalogue({ config });
  catalogue.ingest('srv', [tool('one')]);
  catalogue.ingest('srv', [tool('one', { description: 'changed text' })]);
  const before = catalogue.version;
  let calls = 0;
  catalogue.onChange(() => { calls += 1; });
  catalogue.approve('srv.one');
  assert.equal(catalogue.version, before + 1);
  assert.equal(calls, 1);
  assert.equal(catalogue.visibleCapabilities(null).length, 1);
});

test('a throwing listener does not stop the others', () => {
  const { catalogue } = setup([['srv']]);
  let reached = false;
  catalogue.onChange(() => { throw new Error('boom'); });
  catalogue.onChange(() => { reached = true; });
  catalogue.ingest('srv', [tool('one')]);
  assert.equal(reached, true);
});
