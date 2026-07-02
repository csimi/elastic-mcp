// @ts-check

const { z } = require('zod');

const { toToolResult, isAuthorizationError } = require('../util.js');

/**
 * @typedef {import('@elastic/elasticsearch').Client} Client
 * @typedef {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} McpServer
 */

/**
 * Register the read-only index inspection tools.
 *
 * @param {McpServer} server
 * @param {Client} client
 * @returns {void}
 */
function registerIndexTools(server, client) {
    // Remember, for the lifetime of the process, that _cat/indices was rejected for lack of the
    // cluster "monitor" privilege, so later calls skip the doomed attempt and go straight to the
    // index-level fallback.
    let catIndicesUnauthorized = false;

    /**
     * List indices via the Resolve Index API, which is authorized by the index-level
     * "view_index_metadata" privilege (unlike _cat/indices, which needs cluster "monitor").
     *
     * @param {string} [index]
     * @returns {Promise<object>}
     */
    const resolveIndices = async (index) => {
        const resolved = await client.indices.resolveIndex({ name: index ?? '*' });
        return {
            note: '_cat/indices requires the cluster "monitor" privilege, which is unavailable; '
                + 'listed via _resolve/index instead. Health, document count, and store size are not included.',
            indices: resolved.indices,
            aliases: resolved.aliases,
            data_streams: resolved.data_streams
        };
    };

    server.registerTool(
        'list_indices',
        {
            title: 'List indices',
            description: 'List indices with their health, status, document count, and size (equivalent to _cat/indices). '
                + 'Falls back to the index-level _resolve/index API (names only) when the cluster "monitor" privilege is missing.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                index: z.string().optional().describe('Optional index name or pattern to filter the listing')
            }
        },
        (args) => toToolResult(async () => {
            if (catIndicesUnauthorized) {
                return resolveIndices(args.index);
            }

            try {
                return await client.cat.indices({ index: args.index, format: 'json' });
            } catch (error) {
                if (!isAuthorizationError(error)) {
                    throw error;
                }

                catIndicesUnauthorized = true;
                return resolveIndices(args.index);
            }
        })
    );

    // Remember, for the lifetime of the process, that getMapping was rejected for lack of the
    // index "view_index_metadata" privilege, so later calls go straight to the read-level fallback.
    let mappingUnauthorized = false;

    /**
     * Derive field names and types from the Field Capabilities API. Its action
     * (indices:data/read/field_caps) is granted by the "read" privilege, unlike getMapping,
     * which needs "view_index_metadata".
     *
     * @param {string} index
     * @returns {Promise<object>}
     */
    const fieldCapsMapping = async (index) => {
        const caps = await client.fieldCaps({ index, fields: '*' });

        /** @type {Record<string, string[]>} */
        const fields = {};
        for (const [name, byType] of Object.entries(caps.fields)) {
            fields[name] = Object.keys(byType);
        }

        return {
            note: 'getMapping requires the index "view_index_metadata" privilege, which is unavailable; '
                + 'field names and types were derived from _field_caps (which needs only "read"). '
                + 'This lists searchable fields and their types, not the full mapping definition.',
            fields
        };
    };

    server.registerTool(
        'get_mapping',
        {
            title: 'Get index mapping',
            description: 'Get the field mappings for one or more indices. '
                + 'Falls back to the read-level _field_caps API (field names and types) when the '
                + 'index "view_index_metadata" privilege is missing.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                index: z.string().describe('Index name, comma-separated list, or pattern')
            }
        },
        (args) => toToolResult(async () => {
            if (mappingUnauthorized) {
                return fieldCapsMapping(args.index);
            }

            try {
                return await client.indices.getMapping({ index: args.index });
            } catch (error) {
                if (!isAuthorizationError(error)) {
                    throw error;
                }

                mappingUnauthorized = true;
                return fieldCapsMapping(args.index);
            }
        })
    );

    server.registerTool(
        'get_settings',
        {
            title: 'Get index settings',
            description: 'Get the settings for one or more indices.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                index: z.string().describe('Index name, comma-separated list, or pattern')
            }
        },
        (args) => toToolResult(() => client.indices.getSettings({ index: args.index }))
    );

    // Remember, for the lifetime of the process, that _cat/aliases was rejected for lack of the
    // cluster "monitor" privilege, so later calls skip the doomed attempt and go straight to the
    // index-level fallback.
    let catAliasesUnauthorized = false;

    /**
     * List aliases via the Resolve Index API, which is authorized by the index-level
     * "view_index_metadata" privilege (unlike _cat/aliases, which needs cluster "monitor").
     *
     * @param {string} [name]
     * @returns {Promise<object>}
     */
    const resolveAliases = async (name) => {
        const resolved = await client.indices.resolveIndex({ name: name ?? '*' });
        return {
            note: '_cat/aliases requires the cluster "monitor" privilege, which is unavailable; '
                + 'listed via _resolve/index instead. Each alias is reported with the concrete indices it points to.',
            aliases: resolved.aliases
        };
    };

    server.registerTool(
        'get_aliases',
        {
            title: 'Get aliases',
            description: 'List index aliases, optionally filtered by name (equivalent to _cat/aliases). '
                + 'Falls back to the index-level _resolve/index API when the cluster "monitor" privilege is missing.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                name: z.string().optional().describe('Optional alias name or pattern to filter by')
            }
        },
        (args) => toToolResult(async () => {
            if (catAliasesUnauthorized) {
                return resolveAliases(args.name);
            }

            try {
                return await client.cat.aliases({ name: args.name, format: 'json' });
            } catch (error) {
                if (!isAuthorizationError(error)) {
                    throw error;
                }

                catAliasesUnauthorized = true;
                return resolveAliases(args.name);
            }
        })
    );

    server.registerTool(
        'list_shards',
        {
            title: 'List shards',
            description: 'List the cluster\'s shards with their primary/replica role, state, document count, '
                + 'store size, and hosting node (equivalent to _cat/shards). '
                + 'The docs and store columns come back null without the cluster "monitor" privilege; '
                + 'there is no lower-privilege source for per-shard rows, so a missing privilege surfaces as an error.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                index: z.string().optional().describe('Optional index name or pattern to filter the shards')
            }
        },
        (args) => toToolResult(() => client.cat.shards({
            index: args.index ?? '*',
            format: 'json',
            h: 'index,shard,prirep,state,docs,store,node',
            s: 'index,shard'
        }))
    );
}

module.exports = { registerIndexTools };
