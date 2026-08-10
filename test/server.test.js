// @ts-check

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { Client: McpClient } = require('@modelcontextprotocol/sdk/client/index.js');

const { createClient, readConfig, resolveMajor } = require('../src/es-client.js');
const { buildServer } = require('../src/server.js');

/**
 * @typedef {import('@modelcontextprotocol/sdk/types.js').CallToolResult} CallToolResult
 */

/**
 * @typedef {object} FakeEs
 * @property {string} url - Base URL of the fake Elasticsearch server.
 * @property {string[]} paths - Request paths the fake server has received, in order.
 * @property {() => Promise<void>} close
 */

/**
 * Start an HTTP server that emulates the handful of Elasticsearch endpoints the
 * tools call, recording every request path so callers can assert on routing.
 *
 * @param {string} [version] - Version number reported at the root endpoint (default 9.0.0).
 * @param {{ forbidRoot?: boolean, forbidCat?: boolean, forbidCatAliases?: boolean, forbidCatShards?: boolean, forbidMapping?: boolean, hideShardMonitorColumns?: boolean, esqlUnknownIndex?: boolean, esqlWarning?: boolean }} [options] -
 *   When a `forbid*` flag is set, that endpoint returns 403, simulating a key without the cluster
 *   `monitor` / index `view_index_metadata` privilege. `hideShardMonitorColumns` instead returns
 *   _cat/shards rows with null `docs`/`store`, as the cluster does without cluster `monitor`.
 *   `esqlUnknownIndex` makes _query return the 400 `verification_exception` ES|QL emits both for a
 *   missing index and for one the caller lacks the `read` privilege on. `esqlWarning` attaches the
 *   `Warning` header ES|QL uses for non-fatal problems such as default-limit truncation.
 * @returns {Promise<FakeEs>}
 */
function startFakeEs(version = '9.0.0', options = {}) {
    /** @type {string[]} */
    const paths = [];

    const server = http.createServer((req, res) => {
        const url = req.url ?? '/';
        paths.push(url);
        res.setHeader('content-type', 'application/json');
        res.setHeader('x-elastic-product', 'Elasticsearch');

        /**
         * @param {number} status
         * @param {unknown} body
         */
        const send = (status, body) => {
            res.statusCode = status;
            res.end(JSON.stringify(body));
        };

        const path = url.split('?')[0];
        const method = req.method ?? 'GET';

        // Write endpoints (method-aware), checked before the read handlers below.
        if ((method === 'POST' || method === 'PUT') && (path.includes('/_doc') || path.includes('/_create/'))) {
            send(201, { _index: 'idx', _id: 'generated-1', result: 'created' });
            return;
        }
        if (method === 'POST' && path.includes('/_update/')) {
            send(200, { _index: 'idx', _id: '1', result: 'updated' });
            return;
        }
        if (method === 'DELETE' && path.includes('/_doc/')) {
            send(200, { _index: 'idx', _id: '1', result: 'deleted' });
            return;
        }
        if (method === 'PUT' && /^\/[^/]+$/.test(path)) {
            send(200, { acknowledged: true, shards_acknowledged: true, index: path.slice(1) });
            return;
        }
        if (method === 'DELETE' && /^\/[^/]+$/.test(path)) {
            send(200, { acknowledged: true });
            return;
        }

        if (path.endsWith('/_query')) {
            if (options.esqlUnknownIndex === true) {
                send(400, { error: { type: 'verification_exception', reason: 'Found 1 problem\nline 1:6: Unknown index [secret]' }, status: 400 });
                return;
            }
            if (options.esqlWarning === true) {
                res.setHeader('warning', '299 Elasticsearch-8.18.0 "No limit defined, adding default limit of [1000]"');
            }
            send(200, {
                columns: [{ name: 'host', type: 'keyword' }, { name: 'count', type: 'long' }],
                values: [['host-a', 3], ['host-b', 1]]
            });
            return;
        }
        if (path.endsWith('/_search')) {
            if (path.includes('/boom/')) {
                send(500, { error: { type: 'server_error', reason: 'kaboom' }, status: 500 });
                return;
            }
            send(200, { took: 1, hits: { total: { value: 1, relation: 'eq' }, hits: [{ _id: '1', _source: { title: 'hello' } }] } });
            return;
        }
        if (path.endsWith('/_count')) {
            send(200, { count: 42 });
            return;
        }
        if (path.endsWith('/_cluster/health')) {
            send(200, { cluster_name: 'test', status: 'green' });
            return;
        }
        if (path.includes('/_resolve/index')) {
            send(200, { indices: [{ name: 'idx', attributes: ['open'] }], aliases: [{ name: 'idx-alias', indices: ['idx'] }], data_streams: [] });
            return;
        }
        if (path.endsWith('/_field_caps')) {
            send(200, { indices: ['idx'], fields: { '@timestamp': { date: { type: 'date', searchable: true, aggregatable: true } }, message: { text: { type: 'text', searchable: true, aggregatable: false } } } });
            return;
        }
        if (path.endsWith('/_mapping')) {
            if (options.forbidMapping === true) {
                send(403, { error: { type: 'security_exception', reason: 'action [indices:admin/mappings/get] is unauthorized' }, status: 403 });
                return;
            }
            send(200, { idx: { mappings: { properties: { '@timestamp': { type: 'date' }, message: { type: 'text' } } } } });
            return;
        }
        if (path.endsWith('/_cat/indices')) {
            if (options.forbidCat === true) {
                send(403, { error: { type: 'security_exception', reason: 'action [cluster:monitor/...] is unauthorized' }, status: 403 });
                return;
            }
            send(200, [{ index: 'idx', health: 'green', 'docs.count': '5' }]);
            return;
        }
        if (path.includes('/_cat/aliases')) {
            if (options.forbidCatAliases === true) {
                send(403, { error: { type: 'security_exception', reason: 'action [cluster:monitor/...] is unauthorized' }, status: 403 });
                return;
            }
            send(200, [{ alias: 'idx-alias', index: 'idx' }]);
            return;
        }
        if (path.includes('/_cat/shards')) {
            if (options.forbidCatShards === true) {
                send(403, { error: { type: 'security_exception', reason: 'action [cluster:monitor/...] is unauthorized' }, status: 403 });
                return;
            }
            const docs = options.hideShardMonitorColumns === true ? null : '5';
            const store = options.hideShardMonitorColumns === true ? null : '3.1kb';
            send(200, [{ index: 'idx', shard: '0', prirep: 'p', state: 'STARTED', docs, store, node: 'node-1' }]);
            return;
        }
        if (path.includes('/_doc/')) {
            send(200, { _index: 'idx', _id: '1', found: true, _source: { title: 'hello' } });
            return;
        }
        if (path === '/' || path === '') {
            if (options.forbidRoot === true) {
                send(403, { error: { type: 'security_exception', reason: 'action [cluster:monitor/main] is unauthorized' }, status: 403 });
                return;
            }
            send(200, { name: 'node-1', cluster_name: 'test', version: { number: version } });
            return;
        }

        send(404, { error: 'not found' });
    });

    return new Promise((resolve) => {
        server.listen(0, () => {
            const address = server.address();
            const port = typeof address === 'object' && address !== null ? address.port : 0;
            resolve({
                url: `http://localhost:${port}`,
                paths,
                close: () => new Promise((done) => server.close(() => done()))
            });
        });
    });
}

/**
 * @typedef {object} ConnectedMcp
 * @property {McpClient} mcp
 * @property {() => Promise<void>} close
 */

/**
 * Build the MCP server around an Elasticsearch client pointed at `esUrl` and
 * connect an in-memory MCP client to it.
 *
 * @param {string} esUrl
 * @param {8 | 9} [major] - Elasticsearch client major to use (default 9).
 * @param {{ enableWrites?: boolean }} [options] - Forwarded to buildServer.
 * @returns {Promise<ConnectedMcp>}
 */
async function connectMcp(esUrl, major = 9, options = {}) {
    const esClient = createClient(readConfig({ ELASTICSEARCH_URL: esUrl }), major);
    const server = buildServer(esClient, '1.0.0', options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new McpClient({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    return {
        mcp,
        close: async () => {
            await mcp.close();
            await server.close();
        }
    };
}

/**
 * @param {CallToolResult} result
 * @returns {string}
 */
function firstText(result) {
    const [block] = result.content;
    assert.ok(block, 'expected at least one content block');
    assert.equal(block.type, 'text');
    return block.type === 'text' ? block.text : '';
}

test('lists every read-only tool', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const { tools } = await mcp.listTools();
        const names = tools.map((tool) => tool.name).sort();
        assert.deepEqual(names, [
            'cluster_health',
            'cluster_info',
            'cluster_stats',
            'count',
            'esql',
            'get_aliases',
            'get_document',
            'get_kibana_object',
            'get_mapping',
            'get_settings',
            'list_indices',
            'list_nodes',
            'list_shards',
            'search'
        ]);
        for (const tool of tools) {
            assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} should be read-only`);
        }
    } finally {
        await close();
        await fake.close();
    }
});

test('write tools are not registered by default', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const names = (await mcp.listTools()).tools.map((tool) => tool.name);
        for (const writeTool of ['index_document', 'update_document', 'delete_document', 'create_index', 'delete_index']) {
            assert.ok(!names.includes(writeTool), `${writeTool} should not be registered without enableWrites`);
        }
    } finally {
        await close();
        await fake.close();
    }
});

test('write tools are registered and route correctly when enabled', async () => {
    const fake = await startFakeEs('8.18.0');
    const { mcp, close } = await connectMcp(fake.url, 9, { enableWrites: true });
    try {
        const names = (await mcp.listTools()).tools.map((tool) => tool.name).sort();
        assert.deepEqual(names.filter((name) => name.includes('_index') || name.includes('_document')), [
            'create_index',
            'delete_document',
            'delete_index',
            'get_document',
            'index_document',
            'update_document'
        ]);

        const indexed = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'index_document',
            arguments: { index: 'idx', document: { title: 'hello' } }
        }));
        assert.equal(indexed.isError, undefined);
        assert.match(firstText(indexed), /"result": ?"created"/);

        const deletedIndex = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'delete_index',
            arguments: { index: 'tmp' }
        }));
        assert.equal(deletedIndex.isError, undefined);
        assert.match(firstText(deletedIndex), /"acknowledged": ?true/);

        assert.ok(fake.paths.some((path) => path.split('?')[0].endsWith('/idx/_doc')));
        assert.ok(fake.paths.some((path) => path.split('?')[0] === '/tmp'));
    } finally {
        await close();
        await fake.close();
    }
});

test('search returns matching hits', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'search',
            arguments: { index: 'idx', query: { match_all: {} } }
        }));
        assert.equal(result.isError, undefined);
        assert.match(firstText(result), /"title": ?"hello"/);
        assert.ok(fake.paths.some((path) => path === '/idx/_search'));
    } finally {
        await close();
        await fake.close();
    }
});

test('esql returns column metadata and keyed row objects', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'esql',
            arguments: { query: 'FROM idx | STATS count = COUNT(*) BY host' }
        }));
        assert.equal(result.isError, undefined);
        const text = firstText(result);
        assert.match(text, /"name": ?"host"/);
        assert.match(text, /"type": ?"long"/);
        assert.match(text, /"host": ?"host-a"/);
        assert.match(text, /"count": ?3/);
        assert.ok(fake.paths.some((path) => path.split('?')[0].endsWith('/_query')));
    } finally {
        await close();
        await fake.close();
    }
});

test('esql surfaces ES|QL warnings (e.g. default-limit truncation) alongside the rows', async () => {
    const fake = await startFakeEs('8.18.0', { esqlWarning: true });
    const { mcp, close } = await connectMcp(fake.url, 8);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'esql',
            arguments: { query: 'FROM idx' }
        }));
        assert.equal(result.isError, undefined);
        const text = firstText(result);
        assert.match(text, /"warnings"/);
        assert.match(text, /default limit/);
        assert.match(text, /"host": ?"host-a"/);
    } finally {
        await close();
        await fake.close();
    }
});

test('esql annotates an "unknown index" error as a possible missing read privilege', async () => {
    const fake = await startFakeEs('8.18.0', { esqlUnknownIndex: true });
    const { mcp, close } = await connectMcp(fake.url, 8);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'esql',
            arguments: { query: 'FROM secret | LIMIT 1' }
        }));
        assert.equal(result.isError, true);
        const text = firstText(result);
        assert.match(text, /Unknown index/);
        assert.match(text, /"read" privilege/);
        assert.match(text, /count|list_indices/);
    } finally {
        await close();
        await fake.close();
    }
});

test('get_kibana_object fetches and decodes a saved object', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'get_kibana_object',
            arguments: { ref: 'visualization:abc' }
        }));
        assert.equal(result.isError, undefined);
        const text = firstText(result);
        assert.match(text, /"title": ?"hello"/);
        assert.match(text, /"references": ?\[\]/);
        assert.ok(
            fake.paths.some((path) => path.includes('kibana') && path.split('?')[0].endsWith('/_search')),
            `expected a .kibana _search request, got ${JSON.stringify(fake.paths)}`
        );
    } finally {
        await close();
        await fake.close();
    }
});

test('get_kibana_object rejects a ref without a type prefix', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'get_kibana_object',
            arguments: { ref: 'no-colon-here' }
        }));
        assert.equal(result.isError, true);
        assert.match(firstText(result), /<type>:<id>/);
    } finally {
        await close();
        await fake.close();
    }
});

test('count, get_document, list_indices and cluster_health route correctly', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const count = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'count', arguments: { index: 'idx' } }));
        assert.match(firstText(count), /"count": ?42/);

        const doc = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'get_document', arguments: { index: 'idx', id: '1' } }));
        assert.match(firstText(doc), /"found": ?true/);

        const indices = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'list_indices', arguments: {} }));
        assert.match(firstText(indices), /"index": ?"idx"/);

        const health = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'cluster_health', arguments: {} }));
        assert.match(firstText(health), /"status": ?"green"/);

        assert.ok(fake.paths.includes('/idx/_count'));
        assert.ok(fake.paths.includes('/idx/_doc/1'));
        assert.ok(fake.paths.includes('/_cluster/health'));
    } finally {
        await close();
        await fake.close();
    }
});

test('Elasticsearch errors surface as tool errors instead of crashing', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'search',
            arguments: { index: 'boom' }
        }));
        assert.equal(result.isError, true);
        assert.match(firstText(result), /Error:/);
    } finally {
        await close();
        await fake.close();
    }
});

test('base path prefix is prepended to every request', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(`${fake.url}/myprefix`);
    try {
        await mcp.callTool({ name: 'cluster_health', arguments: {} });
        await mcp.callTool({ name: 'list_indices', arguments: {} });
        assert.ok(fake.paths.length > 0);
        assert.ok(
            fake.paths.every((path) => path.startsWith('/myprefix/')),
            `expected all paths prefixed, got ${JSON.stringify(fake.paths)}`
        );
    } finally {
        await close();
        await fake.close();
    }
});

test('resolveMajor probes the cluster version and clamps to a supported major', async () => {
    const cluster8 = await startFakeEs('8.18.2');
    const cluster9 = await startFakeEs('9.0.1');
    const cluster7 = await startFakeEs('7.17.0');
    try {
        assert.equal(await resolveMajor(readConfig({ ELASTICSEARCH_URL: cluster8.url })), 8);
        assert.equal(await resolveMajor(readConfig({ ELASTICSEARCH_URL: cluster9.url })), 9);
        assert.equal(await resolveMajor(readConfig({ ELASTICSEARCH_URL: cluster7.url })), 8);
    } finally {
        await cluster8.close();
        await cluster9.close();
        await cluster7.close();
    }
});

test('list_indices falls back to _resolve/index when _cat/indices is unauthorized', async () => {
    const fake = await startFakeEs('8.18.0', { forbidCat: true });
    const { mcp, close } = await connectMcp(fake.url, 8);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'list_indices', arguments: {} }));
        assert.equal(result.isError, undefined);
        const text = firstText(result);
        assert.match(text, /_resolve\/index/);
        assert.match(text, /"name": ?"idx"/);
        assert.ok(
            fake.paths.some((path) => path.includes('/_resolve/index')),
            `expected a _resolve/index request, got ${JSON.stringify(fake.paths)}`
        );
    } finally {
        await close();
        await fake.close();
    }
});

test('list_indices remembers the fallback and stops retrying _cat/indices', async () => {
    const fake = await startFakeEs('8.18.0', { forbidCat: true });
    const { mcp, close } = await connectMcp(fake.url, 8);
    try {
        await mcp.callTool({ name: 'list_indices', arguments: {} });
        await mcp.callTool({ name: 'list_indices', arguments: {} });
        await mcp.callTool({ name: 'list_indices', arguments: {} });

        const catAttempts = fake.paths.filter((path) => path.split('?')[0].endsWith('/_cat/indices'));
        const resolveAttempts = fake.paths.filter((path) => path.includes('/_resolve/index'));
        assert.equal(catAttempts.length, 1, 'should attempt _cat/indices only once');
        assert.equal(resolveAttempts.length, 3, 'should use _resolve/index on every call');
    } finally {
        await close();
        await fake.close();
    }
});

test('get_aliases returns _cat/aliases output when authorized', async () => {
    const fake = await startFakeEs('8.18.0');
    const { mcp, close } = await connectMcp(fake.url, 8);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'get_aliases', arguments: {} }));
        assert.equal(result.isError, undefined);
        assert.match(firstText(result), /"alias": ?"idx-alias"/);
        assert.ok(fake.paths.every((path) => !path.includes('/_resolve/index')), 'should not call _resolve/index when authorized');
    } finally {
        await close();
        await fake.close();
    }
});

test('get_aliases falls back to _resolve/index and remembers it across calls', async () => {
    const fake = await startFakeEs('8.18.0', { forbidCatAliases: true });
    const { mcp, close } = await connectMcp(fake.url, 8);
    try {
        const first = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'get_aliases', arguments: {} }));
        assert.equal(first.isError, undefined);
        const text = firstText(first);
        assert.match(text, /_resolve\/index/);
        assert.match(text, /"name": ?"idx-alias"/);

        await mcp.callTool({ name: 'get_aliases', arguments: {} });
        await mcp.callTool({ name: 'get_aliases', arguments: {} });

        const catAttempts = fake.paths.filter((path) => path.split('?')[0].includes('/_cat/aliases'));
        const resolveAttempts = fake.paths.filter((path) => path.includes('/_resolve/index'));
        assert.equal(catAttempts.length, 1, 'should attempt _cat/aliases only once');
        assert.equal(resolveAttempts.length, 3, 'should use _resolve/index on every call');
    } finally {
        await close();
        await fake.close();
    }
});

test('list_shards routes to _cat/shards with the expected columns and sort', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'list_shards', arguments: { index: 'idx' } }));
        assert.equal(result.isError, undefined);
        const text = firstText(result);
        assert.match(text, /"shard": ?"0"/);
        assert.match(text, /"node": ?"node-1"/);

        const shardsRequest = fake.paths.find((path) => path.split('?')[0].endsWith('/_cat/shards/idx'));
        assert.ok(shardsRequest, `expected a _cat/shards request, got ${JSON.stringify(fake.paths)}`);
        assert.match(shardsRequest, /h=index%2Cshard%2Cprirep%2Cstate%2Cdocs%2Cstore%2Cnode/);
        assert.match(shardsRequest, /s=index%2Cshard/);
    } finally {
        await close();
        await fake.close();
    }
});

test('list_shards defaults to the * pattern when no index is given', async () => {
    const fake = await startFakeEs();
    const { mcp, close } = await connectMcp(fake.url);
    try {
        await mcp.callTool({ name: 'list_shards', arguments: {} });
        assert.ok(
            fake.paths.some((path) => path.split('?')[0].endsWith('/_cat/shards/*')),
            `expected a _cat/shards/* request, got ${JSON.stringify(fake.paths)}`
        );
    } finally {
        await close();
        await fake.close();
    }
});

test('list_shards degrades gracefully when the monitor-hidden columns come back null', async () => {
    const fake = await startFakeEs('9.0.0', { hideShardMonitorColumns: true });
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'list_shards', arguments: {} }));
        assert.equal(result.isError, undefined);
        const text = firstText(result);
        assert.match(text, /"docs": ?null/);
        assert.match(text, /"store": ?null/);
        assert.match(text, /"state": ?"STARTED"/);
    } finally {
        await close();
        await fake.close();
    }
});

test('list_shards surfaces a 403 as a tool error with no fallback', async () => {
    const fake = await startFakeEs('9.0.0', { forbidCatShards: true });
    const { mcp, close } = await connectMcp(fake.url);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'list_shards', arguments: {} }));
        assert.equal(result.isError, true);
        assert.match(firstText(result), /Error:/);
        assert.ok(
            fake.paths.every((path) => !path.includes('/_resolve/index')),
            'list_shards must not attempt a _resolve/index fallback'
        );
    } finally {
        await close();
        await fake.close();
    }
});

test('get_mapping returns the real mapping when authorized', async () => {
    const fake = await startFakeEs('8.18.0');
    const { mcp, close } = await connectMcp(fake.url, 8);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'get_mapping', arguments: { index: 'idx' } }));
        assert.equal(result.isError, undefined);
        assert.match(firstText(result), /"mappings"/);
        assert.ok(fake.paths.every((path) => !path.includes('/_field_caps')), 'should not call _field_caps when authorized');
    } finally {
        await close();
        await fake.close();
    }
});

test('get_mapping falls back to _field_caps and remembers it across calls', async () => {
    const fake = await startFakeEs('8.18.0', { forbidMapping: true });
    const { mcp, close } = await connectMcp(fake.url, 8);
    try {
        const first = /** @type {CallToolResult} */ (await mcp.callTool({ name: 'get_mapping', arguments: { index: 'idx' } }));
        assert.equal(first.isError, undefined);
        const text = firstText(first);
        assert.match(text, /_field_caps/);
        assert.match(text, /"@timestamp"/);

        await mcp.callTool({ name: 'get_mapping', arguments: { index: 'idx' } });
        await mcp.callTool({ name: 'get_mapping', arguments: { index: 'idx' } });

        const mappingAttempts = fake.paths.filter((path) => path.split('?')[0].endsWith('/_mapping'));
        const fieldCapsAttempts = fake.paths.filter((path) => path.split('?')[0].endsWith('/_field_caps'));
        assert.equal(mappingAttempts.length, 1, 'should attempt _mapping only once');
        assert.equal(fieldCapsAttempts.length, 3, 'should use _field_caps on every call');
    } finally {
        await close();
        await fake.close();
    }
});

test('resolveMajor falls back to the v8 client when version detection is unauthorized', async () => {
    const fake = await startFakeEs('8.18.0', { forbidRoot: true });
    try {
        const major = await resolveMajor(readConfig({ ELASTICSEARCH_URL: fake.url }));
        assert.equal(major, 8);
    } finally {
        await fake.close();
    }
});

test('resolveMajor honors an explicit ELASTICSEARCH_API_VERSION without probing', async () => {
    const fake = await startFakeEs('9.0.0');
    try {
        const config = readConfig({ ELASTICSEARCH_URL: fake.url, ELASTICSEARCH_API_VERSION: '8' });
        assert.equal(await resolveMajor(config), 8);
        assert.equal(fake.paths.length, 0, 'an explicit version must not trigger a probe');
    } finally {
        await fake.close();
    }
});

test('the v8 client major works end-to-end, including the base path prefix', async () => {
    const fake = await startFakeEs('8.18.0');
    const { mcp, close } = await connectMcp(`${fake.url}/es`, 8);
    try {
        const result = /** @type {CallToolResult} */ (await mcp.callTool({
            name: 'search',
            arguments: { index: 'idx', query: { match_all: {} } }
        }));
        assert.equal(result.isError, undefined);
        assert.match(firstText(result), /"title": ?"hello"/);
        assert.ok(
            fake.paths.some((path) => path === '/es/idx/_search'),
            `expected a prefixed v8 search request, got ${JSON.stringify(fake.paths)}`
        );
    } finally {
        await close();
        await fake.close();
    }
});
