// @ts-check

const { z } = require('zod');

const { toToolResult } = require('../util.js');

/**
 * @typedef {import('@elastic/elasticsearch').Client} Client
 * @typedef {import('@elastic/elasticsearch').estypes.IndexRequest} IndexRequest
 * @typedef {import('@elastic/elasticsearch').estypes.UpdateRequest} UpdateRequest
 * @typedef {import('@elastic/elasticsearch').estypes.IndicesCreateRequest} IndicesCreateRequest
 * @typedef {import('@elastic/elasticsearch').estypes.Refresh} Refresh
 * @typedef {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} McpServer
 */

const refreshSchema = z.enum(['true', 'false', 'wait_for']).optional()
    .describe('Refresh policy: "true" refreshes immediately, "wait_for" waits for a refresh, "false" (default) does neither');

/**
 * Register the write tools (document and index mutations).
 *
 * @param {McpServer} server
 * @param {Client} client
 * @returns {void}
 */
function registerWriteTools(server, client) {
    server.registerTool(
        'index_document',
        {
            title: 'Index a document',
            description: 'Create or replace a document. With an id it indexes at that id (replacing any existing document, '
                + 'unless createOnly is set); without an id Elasticsearch generates one.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
            inputSchema: {
                index: z.string().describe('Target index name'),
                document: z.record(z.string(), z.unknown()).describe('The document body as a JSON object'),
                id: z.string().optional().describe('Document id; omit to auto-generate'),
                createOnly: z.boolean().optional().describe('Fail if a document with this id already exists (op_type=create)'),
                refresh: refreshSchema
            }
        },
        (args) => toToolResult(() => client.index({
            index: args.index,
            id: args.id,
            document: args.document,
            op_type: args.createOnly === true ? 'create' : undefined,
            refresh: args.refresh
        }))
    );

    server.registerTool(
        'update_document',
        {
            title: 'Update a document',
            description: 'Partially update a document by id (merges the provided fields), with optional upsert.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
            inputSchema: {
                index: z.string().describe('Target index name'),
                id: z.string().describe('Document id to update'),
                doc: z.record(z.string(), z.unknown()).describe('Partial document with the fields to merge'),
                upsert: z.record(z.string(), z.unknown()).optional().describe('Document to insert if the id does not exist'),
                docAsUpsert: z.boolean().optional().describe('Insert `doc` itself when the id does not exist'),
                refresh: refreshSchema
            }
        },
        (args) => toToolResult(() => client.update(/** @type {UpdateRequest} */ ({
            index: args.index,
            id: args.id,
            doc: args.doc,
            upsert: args.upsert,
            doc_as_upsert: args.docAsUpsert,
            refresh: args.refresh
        })))
    );

    server.registerTool(
        'delete_document',
        {
            title: 'Delete a document',
            description: 'Delete a single document by id.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
            inputSchema: {
                index: z.string().describe('Index name'),
                id: z.string().describe('Document id to delete'),
                refresh: refreshSchema
            }
        },
        (args) => toToolResult(() => client.delete({ index: args.index, id: args.id, refresh: args.refresh }))
    );

    server.registerTool(
        'create_index',
        {
            title: 'Create an index',
            description: 'Create an index, optionally with mappings, settings, and aliases. Fails if the index already exists.',
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
            inputSchema: {
                index: z.string().describe('Name of the index to create'),
                mappings: z.record(z.string(), z.unknown()).optional().describe('Mapping definition (e.g. { "properties": { ... } })'),
                settings: z.record(z.string(), z.unknown()).optional().describe('Index settings (e.g. { "number_of_shards": 1 })'),
                aliases: z.record(z.string(), z.unknown()).optional().describe('Aliases keyed by alias name')
            }
        },
        (args) => toToolResult(() => {
            /** @type {Record<string, unknown>} */
            const params = { index: args.index };
            if (args.mappings !== undefined) {
                params.mappings = args.mappings;
            }
            if (args.settings !== undefined) {
                params.settings = args.settings;
            }
            if (args.aliases !== undefined) {
                params.aliases = args.aliases;
            }

            // Boundary cast: arbitrary user-supplied JSON into the strongly typed request
            // (via unknown, since IndicesCreateRequest requires fields a plain record lacks).
            return client.indices.create(/** @type {IndicesCreateRequest} */ (/** @type {unknown} */ (params)));
        })
    );

    server.registerTool(
        'delete_index',
        {
            title: 'Delete an index',
            description: 'Permanently delete one or more indices and all their documents. This cannot be undone.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
            inputSchema: {
                index: z.string().describe('Index name or comma-separated list of names to delete')
            }
        },
        (args) => toToolResult(() => client.indices.delete({ index: args.index }))
    );
}

module.exports = { registerWriteTools };
