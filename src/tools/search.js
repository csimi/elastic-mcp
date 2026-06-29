// @ts-check

const { z } = require('zod');

const { toToolResult } = require('../util.js');

/**
 * @typedef {import('@elastic/elasticsearch').Client} Client
 * @typedef {import('@elastic/elasticsearch').estypes.SearchRequest} SearchRequest
 * @typedef {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} McpServer
 */

/**
 * Register the read-only search/query tools.
 *
 * @param {McpServer} server
 * @param {Client} client
 * @returns {void}
 */
function registerSearchTools(server, client) {
    server.registerTool(
        'search',
        {
            title: 'Search documents',
            description: 'Run an Elasticsearch search using Query DSL and return the matching hits and aggregations.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                index: z.string().describe('Index name, comma-separated list, or pattern to search'),
                query: z.record(z.string(), z.unknown()).optional().describe('Query DSL query object, e.g. { "match": { "field": "value" } }'),
                aggs: z.record(z.string(), z.unknown()).optional().describe('Aggregations object'),
                sort: z.unknown().optional().describe('Sort specification (string, object, or array)'),
                size: z.number().int().min(0).optional().describe('Number of hits to return (default 10)'),
                from: z.number().int().min(0).optional().describe('Offset of the first hit to return'),
                source: z.unknown().optional().describe('_source filtering: boolean, field, or array of fields')
            }
        },
        (args) => toToolResult(() => {
            /** @type {Record<string, unknown>} */
            const params = { index: args.index };
            if (args.query !== undefined) {
                params.query = args.query;
            }
            if (args.aggs !== undefined) {
                params.aggregations = args.aggs;
            }
            if (args.sort !== undefined) {
                params.sort = args.sort;
            }
            if (args.size !== undefined) {
                params.size = args.size;
            }
            if (args.from !== undefined) {
                params.from = args.from;
            }
            if (args.source !== undefined) {
                params._source = args.source;
            }

            // Single boundary cast: arbitrary user-supplied JSON into the strongly typed request.
            return client.search(/** @type {SearchRequest} */ (params));
        })
    );

    server.registerTool(
        'count',
        {
            title: 'Count documents',
            description: 'Count the documents in an index that match an optional Query DSL query.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                index: z.string().describe('Index name, comma-separated list, or pattern'),
                query: z.record(z.string(), z.unknown()).optional().describe('Query DSL query object; omit to count every document')
            }
        },
        (args) => toToolResult(() => client.count({
            index: args.index,
            query: /** @type {SearchRequest['query']} */ (args.query)
        }))
    );

    server.registerTool(
        'get_document',
        {
            title: 'Get document by id',
            description: 'Fetch a single document from an index by its id.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                index: z.string().describe('Index name'),
                id: z.string().describe('Document id')
            }
        },
        (args) => toToolResult(() => client.get({ index: args.index, id: args.id }))
    );
}

module.exports = { registerSearchTools };
