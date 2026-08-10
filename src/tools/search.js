// @ts-check

const { z } = require('zod');

const { toToolResult } = require('../util.js');

/**
 * @typedef {import('@elastic/elasticsearch').Client} Client
 * @typedef {import('@elastic/elasticsearch').estypes.SearchRequest} SearchRequest
 * @typedef {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} McpServer
 */

/**
 * @typedef {object} EsqlColumn
 * @property {string} name
 * @property {string} type
 */

/**
 * Reshape a columnar ES|QL response into row objects keyed by column name, keeping
 * the column type metadata alongside. The `_query` endpoint returns `columns`
 * (name/type pairs) and `values` (an array of rows, each a positional array); LLMs
 * consume the keyed form far more reliably than aligning positions by hand.
 *
 * ES|QL reports non-fatal problems — default-limit/result truncation, failed type
 * conversions that leave `null` cells, unsupported field types — only in the HTTP
 * `Warning` header, never in the body, so they are threaded through here to keep a
 * partial or lossy result from reading as complete.
 *
 * @param {unknown} response
 * @param {string[] | null} [warnings]
 * @returns {{ columns: EsqlColumn[], rows: Record<string, unknown>[], warnings?: string[] }}
 */
function formatEsqlResponse(response, warnings) {
    const body = typeof response === 'object' && response !== null ? response : {};
    const rawColumns = /** @type {{ columns?: unknown }} */ (body).columns;
    const rawValues = /** @type {{ values?: unknown }} */ (body).values;

    /** @type {EsqlColumn[]} */
    const columns = Array.isArray(rawColumns)
        ? rawColumns.map((column) => {
            const entry = typeof column === 'object' && column !== null ? column : {};
            return {
                name: String(/** @type {{ name?: unknown }} */ (entry).name ?? ''),
                type: String(/** @type {{ type?: unknown }} */ (entry).type ?? '')
            };
        })
        : [];

    const rows = Array.isArray(rawValues)
        ? rawValues.map((value) => {
            const cells = Array.isArray(value) ? value : [];
            /** @type {Record<string, unknown>} */
            const row = {};
            columns.forEach((column, index) => {
                row[column.name] = cells[index];
            });
            return row;
        })
        : [];

    /** @type {{ columns: EsqlColumn[], rows: Record<string, unknown>[], warnings?: string[] }} */
    const formatted = { columns, rows };
    if (Array.isArray(warnings) && warnings.length > 0) {
        formatted.warnings = warnings;
    }

    return formatted;
}

/**
 * ES|QL reports an index the caller cannot read with the same "Unknown index"
 * verification error it uses for one that genuinely does not exist. Annotate that
 * case so a missing `read` privilege is not chased as a missing index.
 *
 * @param {unknown} error
 * @returns {unknown}
 */
function annotateEsqlIndexError(error) {
    if (typeof error !== 'object' || error === null) {
        return error;
    }

    const body = /** @type {{ body?: unknown }} */ (error).body;
    const esError = typeof body === 'object' && body !== null
        ? /** @type {{ error?: unknown }} */ (body).error
        : undefined;
    const reason = typeof esError === 'object' && esError !== null
        ? /** @type {{ reason?: unknown }} */ (esError).reason
        : undefined;
    if (typeof reason !== 'string' || !/unknown index/i.test(reason)) {
        return error;
    }

    return new Error(`${reason} Note: ES|QL reports an index you lack the "read" privilege on identically to one that does `
        + 'not exist. If you expect it to exist, confirm access with the count tool (a clean 403 means missing privilege) '
        + 'or list_indices before concluding the index is absent.');
}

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
        'esql',
        {
            title: 'Run an ES|QL query',
            description: 'Run an ES|QL (Elasticsearch Query Language) query and return the result as column metadata plus '
                + 'row objects. Good for filtering, STATS aggregations, and sorting expressed as a piped query string, '
                + 'e.g. `FROM idx | WHERE status == "open" | STATS count = COUNT(*) BY host | SORT count DESC`. '
                + 'Requires Elasticsearch 8.11+. An "Unknown index" error can also mean the index exists but you lack '
                + 'the read privilege on it, not that it is absent; an "Unknown column" error can likewise mean '
                + 'field-level security is hiding the field, not that it is misspelled. Results expose only what your '
                + 'privileges allow — document-level security drops matching rows and wildcard `FROM` patterns skip '
                + 'unauthorized indices, both without error — so treat counts as a lower bound and query a concrete index '
                + 'when completeness matters. A `warnings` field, when present, flags a partial or lossy result '
                + '(e.g. rows truncated to the default limit, or null cells from failed type conversions).',
            annotations: { readOnlyHint: true },
            inputSchema: {
                query: z.string().describe('The complete ES|QL query string, e.g. `FROM my-index | LIMIT 10`')
            }
        },
        (args) => toToolResult(async () => {
            try {
                const result = await client.esql.query({ query: args.query }, { meta: true });
                return formatEsqlResponse(result.body, result.warnings);
            } catch (error) {
                throw annotateEsqlIndexError(error);
            }
        })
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
