// Exercise the real proxy handlers with isolated SDK, pool and middleware boundaries.
// node --test --test-concurrency=1 apps/backend/src/lib/metamcp/dynamic-tool-discovery.behavior.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

function load(file, deps, exports) {
  let source = stripTypeScriptTypes(readFileSync(new URL(file, import.meta.url), 'utf8'));
  const names = new Set();
  source = source.replace(/import\s+([\s\S]*?)\s+from\s+["'][^"']+["'];/g, (_, bindings) => {
    if (bindings.startsWith('{')) {
      for (const name of bindings.slice(1, -1).split(',')) if (name.trim()) names.add(name.trim());
    } else names.add(bindings.trim());
    return '';
  }).replace(/export /g, '');
  return new Function(...names, `${source}\nreturn {${exports.join(',')}}`)(...[...names].map(name => deps[name] ?? name));
}

const logger = { error() {}, warn() {}, info() {}, debug() {} };
const identity = () => handler => handler;
const recovery = load('./list-handler-recovery.ts', {
  logger, isRecoverableBackendError: () => false, isBackendSessionLostError: () => false,
}, ['requestWithSessionRecovery']);

async function fixture({ dynamic = true, collision = false, failure, extra = false, inactiveCollision = false, realMiddleware = false } = {}) {
  const handlers = {};
  const calls = [];
  let allowed = true;
  const audit = [];
  const servers = {
    'server-1': { uuid: 'server-1', name: 'backend' },
    ...(collision ? { 'server-2': { uuid: 'server-2', name: 'backend' } } : {}),
  };
  const upstream = [
    { name: 'read', description: 'Read a document', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'secret', description: 'Secret', inputSchema: { type: 'object' } },
    ...(extra ? [{ name: 'write', description: 'Write a document', inputSchema: { type: 'object' } }] : []),
  ];
  const session = { client: {
    getServerVersion: () => ({ name: 'upstream' }),
    getServerCapabilities: () => ({ tools: {} }),
    async request(request) {
      calls.push(request);
      if (request.method === 'tools/list') return { tools: upstream };
      if (failure) throw failure;
      return { content: [{ type: 'text', text: 'called' }] };
    },
  } };
  const pool = {
    getPoolStatus: () => ({ idle: 1, active: 1 }),
    touchSession: () => true,
    getSession: async () => session,
  };
  class Server { setRequestHandler(schema, handler) { handlers[schema] = handler; } }
  const deps = {
    Server, logger, ...recovery, mcpServerPool: pool,
    namespacesRepository: { findByUuid: async () => ({ dynamicToolDiscovery: dynamic }) },
    getMcpServers: async (_namespace, includeInactive) => includeInactive && inactiveCollision
      ? { ...servers, 'server-2': { uuid: 'server-2', name: 'backend' } } : servers,
    GoogleWorkspaceClient: class {}, googleConnectionsRepository: {},
    configService: { getMcpResetTimeoutOnProgress: async () => false, getMcpTimeout: async () => 100, getMcpMaxTotalTimeout: async () => 100 },
    extractForwardedHeaders: () => ({}), mergeHeaders: (a, b) => ({ ...a, ...b }),
    sanitizeName: name => name,
    resolveNamespaceServer: async () => collision || inactiveCollision ? null : { uuid: 'server-1', name: 'backend' },
    resolveToolIdentity: async () => ({ mcpServerUuid: 'server-1', mcpServerName: 'backend' }),
    parseToolName: name => { const i = name.indexOf('__'); return i < 0 ? null : { serverName: name.slice(0, i), originalToolName: name.slice(i + 2) }; },
    toolsSyncCache: { hasChanged: () => false },
    isExposedAdminToolName: () => false, getAdminToolsContext: () => undefined,
    assertToolInputElements: () => {},
    compose: (...middlewares) => handler => middlewares.reduceRight((next, middleware) => middleware(next), handler),
    createAuditCallToolMiddleware: identity,
    createFilterListToolsMiddleware: () => handler => async (...args) => {
      const result = await handler(...args);
      return { ...result, tools: result.tools.filter(tool => allowed && !tool.name.endsWith('__secret')) };
    },
    createToolOverridesListToolsMiddleware: () => handler => async (...args) => {
      const result = await handler(...args);
      return { ...result, tools: result.tools.map(tool => tool.name === 'backend__read' ? { ...tool, name: 'backend__renamed', description: 'Override' } : tool) };
    },
    createFilterCallToolMiddleware: () => handler => async (request, context) => {
      if (!allowed || request.params.name.endsWith('__secret')) throw new Error('Access denied');
      return handler(request, context);
    },
    createToolOverridesCallToolMiddleware: () => handler => (request, context) => handler({ ...request, params: { ...request.params, name: request.params.name === 'backend__renamed' ? 'backend__read' : request.params.name } }, context),
    mapOverrideNameToOriginal: async name => name,
    isRecoverableBackendError: () => false,
  };
  if (realMiddleware) {
    const namespaceToolMappingsTable = {
      status: 'status', namespace_uuid: 'namespace', tool_uuid: 'toolUuid',
      mcp_server_uuid: 'serverUuid', override_name: 'overrideName',
      override_title: 'overrideTitle', override_description: 'overrideDescription',
      override_annotations: 'overrideAnnotations',
    };
    const toolsTable = { uuid: 'uuid', name: 'name' };
    const mcpServersTable = { uuid: 'serverUuid', name: 'serverName' };
    const namespaceServerMappingsTable = { namespace_uuid: 'namespace', mcp_server_uuid: 'serverUuid', status: 'mappingStatus' };
    const eq = (column, value) => ({ column, value });
    const and = (...conditions) => conditions;
    const db = { select(fields) {
      let from;
      const query = {
        from(table) { from = table; return query; },
        innerJoin() { return query; },
        async where(condition) {
          const conditions = Array.isArray(condition) ? condition : [condition];
          if (from === mcpServersTable) {
            const rows = [
              { uuid: 'server-1', name: 'backend', status: 'ACTIVE' },
              ...(inactiveCollision || collision ? [{ uuid: 'server-2', name: 'backend', status: inactiveCollision ? 'INACTIVE' : 'ACTIVE' }] : []),
            ];
            const statusCondition = conditions.find(item => item.column === 'mappingStatus');
            return statusCondition ? rows.filter(row => row.status === statusCondition.value) : rows;
          }
          const value = column => conditions.find(item => item.column === column)?.value;
          if ('status' in fields) return [{ status: value('name') === 'secret' || !allowed ? 'INACTIVE' : 'ACTIVE' }];
          if ('originalName' in fields) return value('overrideName') === 'renamed' ? [{ originalName: 'read', serverName: 'backend' }] : [];
          return value('name') === 'read' ? [{ overrideName: 'renamed', overrideDescription: 'Override', overrideTitle: null, overrideAnnotations: null }] : [];
        },
      };
      return query;
    } };
    const shared = { db, logger, eq, and, namespaceToolMappingsTable, namespaceServerMappingsTable, toolsTable, mcpServersTable, parseToolName: deps.parseToolName, sanitizeName: deps.sanitizeName };
    const identityTools = load('./metamcp-middleware/tool-identity.ts', shared, ['resolveNamespaceServer', 'resolveToolIdentity']);
    const filter = load('./metamcp-middleware/filter-tools.functional.ts', { ...shared, ...identityTools }, ['createFilterListToolsMiddleware', 'createFilterCallToolMiddleware', 'clearFilterCache']);
    const overrides = load('./metamcp-middleware/tool-overrides.functional.ts', { ...shared, ...identityTools }, ['createToolOverridesListToolsMiddleware', 'createToolOverridesCallToolMiddleware', 'mapOverrideNameToOriginal']);
    const auditMiddleware = load('./metamcp-middleware/audit-requests.functional.ts', {
      ...shared, GOOGLE_WORKSPACE_SERVER_NAME: 'GoogleWorkspace', GoogleWorkspaceError: class extends Error {},
      isGoogleWorkspaceToolName: () => false,
      mcpRequestAuditLogsRepository: { create: async entry => { audit.push(entry); } },
    }, ['createAuditCallToolMiddleware']);
    Object.assign(deps, identityTools, filter, overrides, auditMiddleware);
  }
  const { createServer } = load('./metamcp-proxy.ts', deps, ['createServer']);
  await createServer('namespace-1', 'session', false);
  const run = (schema, params = {}) => handlers[schema]({ method: schema === 'ListToolsRequestSchema' ? 'tools/list' : 'tools/call', params });
  const call = (name, args = {}) => run('CallToolRequestSchema', { name, arguments: args });
  const discover = args => call('metamcp_discover', { server: 'backend', ...args });
  const json = result => JSON.parse(result.content[0].text);
  return { run, call, discover, json, calls, audit, revoke: () => { allowed = false; deps.clearFilterCache?.(); }, setDynamic: value => { dynamic = value; } };
}

test('normal mode retains individually advertised tools and calls', async () => {
  const f = await fixture({ dynamic: false });
  const list = await f.run('ListToolsRequestSchema');
  assert.deepEqual(list.tools.map(tool => tool.name), ['backend__renamed']);
  await f.call('backend__renamed', { path: '/a' });
  assert.deepEqual(f.calls.at(-1).params.arguments, { path: '/a' });
  assert.equal(f.calls.at(-1).params.name, 'read');
});

test('discovery exposes only authorized overridden names and fetches a single schema', async () => {
  const f = await fixture();
  const list = await f.run('ListToolsRequestSchema');
  assert.deepEqual(list.tools.map(tool => tool.name).sort(), ['metamcp_call_tool', 'metamcp_discover']);
  const found = f.json(await f.discover({ query: 'override', limit: 1 }));
  assert.deepEqual(found.tools, [{ name: 'backend__renamed', description: 'Override' }]);
  assert.equal('inputSchema' in found.tools[0], false);
  const selected = f.json(await f.discover({ toolName: 'backend__renamed' }));
  assert.deepEqual(selected.inputSchema.properties.path, { type: 'string' });
  await assert.rejects(f.discover({ toolName: 'backend__secret' }));
  await assert.rejects(f.discover({ toolName: 'backend__read' }));
});

test('discovery paginates matching tools without returning their schemas', async () => {
  const f = await fixture({ extra: true });
  const first = f.json(await f.discover({ query: 'backend', limit: 1 }));
  assert.equal(first.tools.length, 1);
  assert.equal(first.nextCursor, '1');
  const second = f.json(await f.discover({ query: 'backend', limit: 1, cursor: first.nextCursor }));
  assert.equal(second.tools.length, 1);
  assert.notEqual(first.tools[0].name, second.tools[0].name);
  assert.equal(second.nextCursor, undefined);
  assert.equal('inputSchema' in second.tools[0], false);
});

test('shared call routes overrides and rechecks authorization on every call', async () => {
  const f = await fixture();
  await f.call('metamcp_call_tool', { name: 'backend__renamed', arguments: { path: '/a' } });
  assert.equal(f.calls.at(-1).params.name, 'read');
  assert.deepEqual(f.calls.at(-1).params.arguments, { path: '/a' });
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__secret' }));
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__read' }));
  f.revoke();
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__renamed' }));
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 1);
});

test('colliding server names cannot be discovered or called', async () => {
  const f = await fixture({ collision: true });
  assert.deepEqual((await f.run('ListToolsRequestSchema')).tools.map(t => t.name).sort(), ['metamcp_call_tool', 'metamcp_discover']);
  await assert.rejects(f.discover({}));
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__renamed' }));
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 0);
});

test('invalid discovery arguments and upstream call failures are not swallowed', async () => {
  const failure = new Error('upstream failed');
  const f = await fixture({ failure });
  await assert.rejects(f.discover({ limit: 0 }));
  await assert.rejects(f.discover({ cursor: 'not-an-offset' }));
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__renamed' }), /upstream failed/);
});

test('real middleware filters and applies overrides, routes calls and audits outcomes', async () => {
  const f = await fixture({ realMiddleware: true });
  const found = f.json(await f.discover({}));
  assert.deepEqual(found.tools, [{ name: 'backend__renamed', description: 'Override' }]);
  const result = await f.call('metamcp_call_tool', { name: 'backend__renamed', arguments: { path: '/a' } });
  assert.equal(result.isError, undefined);
  assert.equal(f.calls.at(-1).params.name, 'read');
  assert.ok(f.audit.some(entry => entry.toolName === 'backend__renamed' && entry.status === 'SUCCESS'));
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__secret' }));
  assert.ok(f.audit.some(entry => entry.toolName === 'backend__secret' && entry.status === 'ERROR'));
  f.revoke();
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__renamed' }));
  assert.ok(f.audit.some(entry => entry.toolName === 'backend__renamed' && entry.status === 'ERROR'));
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 1);
});

test('same session observes discovery setting changes in both directions', async () => {
  const f = await fixture({ dynamic: false, realMiddleware: true });
  assert.deepEqual((await f.run('ListToolsRequestSchema')).tools.map(t => t.name), ['backend__renamed']);
  f.setDynamic(true);
  assert.deepEqual((await f.run('ListToolsRequestSchema')).tools.map(t => t.name).sort(), ['metamcp_call_tool', 'metamcp_discover']);
  await f.call('metamcp_call_tool', { name: 'backend__renamed' });
  f.setDynamic(false);
  assert.deepEqual((await f.run('ListToolsRequestSchema')).tools.map(t => t.name), ['backend__renamed']);
  await f.call('backend__renamed');
});

test('inactive same-name server fails closed rather than routing ambiguously', async () => {
  const f = await fixture({ inactiveCollision: true, realMiddleware: true });
  assert.deepEqual((await f.run('ListToolsRequestSchema')).tools.map(t => t.name).sort(), ['metamcp_call_tool', 'metamcp_discover']);
  await assert.rejects(f.discover({}), /ambiguous|collision/i);
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__renamed' }), /ambiguous|collision/i);
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 0);
});

test('active same-name collision is rejected with real identity and audit middleware', async () => {
  const f = await fixture({ collision: true, realMiddleware: true });
  await assert.rejects(f.discover({}), /collision|ambiguous|unknown/i);
  await assert.rejects(f.call('metamcp_call_tool', { name: 'backend__renamed' }));
  assert.ok(f.audit.some(entry => entry.toolName === 'backend__renamed' && entry.status === 'ERROR'));
  assert.equal(f.calls.filter(call => call.method === 'tools/call').length, 0);
});

test('discover without arguments lists current servers', async () => {
  const f = await fixture();
  const listed = f.json(await f.call('metamcp_discover', {}));
  assert.deepEqual(listed.servers.map(server => [server.name, server.toolCount]), [['backend', 1]]);
  const inferred = f.json(await f.call('metamcp_discover', { toolName: 'backend__renamed' }));
  assert.equal(inferred.name, 'backend__renamed');
  await assert.rejects(f.call('metamcp_discover', { server: 'missing' }), /Unknown server/);
});
