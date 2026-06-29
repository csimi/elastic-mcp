// @ts-check

const { z } = require('zod');

const { toToolResult } = require('../util.js');

/**
 * @typedef {import('@elastic/elasticsearch').Client} Client
 * @typedef {import('@elastic/elasticsearch').estypes.SearchRequest} SearchRequest
 * @typedef {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} McpServer
 */

/**
 * @typedef {object} SavedObjectReference
 * @property {string} name
 * @property {string} type
 * @property {string} id
 */

/**
 * @typedef {object} ResolvedReference
 * @property {string} name
 * @property {string} ref
 * @property {string} title
 */

// User content (visualization, lens, dashboard, index-pattern, search, map) lives in
// .kibana_analytics; system content (tag, space, config) lives in .kibana. Querying both
// at once resolves a reference of either kind without a second round-trip.
const SAVED_OBJECT_INDICES = '.kibana_analytics,.kibana';

/**
 * Recursively decode the JSON-as-string fields Kibana stores inside saved objects
 * (visState, kibanaSavedObjectMeta.searchSourceJSON, fieldAttrs, runtimeFieldMap,
 * sourceFilters, fieldFormatMap, fields, ...). A string that parses as a JSON object
 * or array is replaced with its decoded value; every other value is returned untouched.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
function decodeInlineJson(value) {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(decodeInlineJson);
    }

    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
        if (typeof entry === 'string' && /^\s*[{[]/.test(entry)) {
            try {
                out[key] = decodeInlineJson(JSON.parse(entry));
                continue;
            } catch {
                // the string only looked like JSON; keep the original
            }
        }
        out[key] = decodeInlineJson(entry);
    }

    return out;
}

/**
 * Read a displayable title from a referenced saved object's inner attributes, preferring
 * `title` then `name`, falling back to a placeholder when the reference is dangling.
 *
 * @param {unknown} inner
 * @returns {string}
 */
function readReferenceTitle(inner) {
    if (inner === null || typeof inner !== 'object') {
        return '(orphaned)';
    }

    const candidate = /** @type {{ title?: unknown, name?: unknown }} */ (inner);
    if (typeof candidate.title === 'string') {
        return candidate.title;
    }

    if (typeof candidate.name === 'string') {
        return candidate.name;
    }

    return '(orphaned)';
}

/**
 * Resolve every entry of a saved object's references[] to the referenced object's title,
 * so a dashboard or visualization reveals what it embeds in a single response.
 *
 * @param {Client} client
 * @param {unknown} references
 * @returns {Promise<ResolvedReference[]>}
 */
async function resolveReferences(client, references) {
    if (!Array.isArray(references) || references.length === 0) {
        return [];
    }

    const refs = /** @type {SavedObjectReference[]} */ (references);
    const refDocIds = refs.map((reference) => `${reference.type}:${reference.id}`);
    const response = await client.search(/** @type {SearchRequest} */ ({
        index: SAVED_OBJECT_INDICES,
        size: refDocIds.length,
        query: { ids: { values: refDocIds } }
    }));

    /** @type {Map<string, Record<string, unknown>>} */
    const sourcesById = new Map();
    for (const hit of response.hits?.hits ?? []) {
        if (hit._id != null) {
            sourcesById.set(hit._id, /** @type {Record<string, unknown>} */ (hit._source ?? {}));
        }
    }

    return refs.map((reference) => {
        const refDocId = `${reference.type}:${reference.id}`;
        const refSource = sourcesById.get(refDocId);
        const inner = refSource == null ? undefined : refSource[reference.type];
        return { name: reference.name, ref: refDocId, title: readReferenceTitle(inner) };
    });
}

/**
 * Fetch one Kibana saved object by "<type>:<id>" reference, decode its inline JSON-string
 * fields, and resolve its references[] to titles.
 *
 * @param {Client} client
 * @param {string} ref
 * @returns {Promise<object>}
 */
async function getKibanaObject(client, ref) {
    if (!ref.includes(':')) {
        throw new Error('ref must be in "<type>:<id>" form, e.g. "visualization:my-viz-001"');
    }

    const response = await client.search(/** @type {SearchRequest} */ ({
        index: SAVED_OBJECT_INDICES,
        size: 1,
        query: { ids: { values: [ref] } }
    }));

    const hit = response.hits?.hits?.[0];
    if (hit == null) {
        throw new Error(`saved object ${ref} not found in ${SAVED_OBJECT_INDICES}`);
    }

    const source = /** @type {Record<string, unknown>} */ (hit._source ?? {});
    const references = await resolveReferences(client, source.references);

    return {
        ref,
        doc: decodeInlineJson(source),
        references
    };
}

/**
 * Register the read-only Kibana saved-object inspection tool.
 *
 * @param {McpServer} server
 * @param {Client} client
 * @returns {void}
 */
function registerKibanaTools(server, client) {
    server.registerTool(
        'get_kibana_object',
        {
            title: 'Get Kibana saved object',
            description: 'Fetch a Kibana saved object (visualization, lens, dashboard, index-pattern, search, map, tag, ...) '
                + 'by "<type>:<id>" reference. Decodes the JSON-as-string fields Kibana stores inline (visState, '
                + 'searchSourceJSON, ...) and resolves references[] to the titles of the objects they point at. '
                + 'Reads .kibana_analytics and .kibana directly, so the API key needs read access to those indices.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                ref: z.string().describe('Saved-object reference in "<type>:<id>" form, e.g. "visualization:my-viz-001"')
            }
        },
        (args) => toToolResult(() => getKibanaObject(client, args.ref))
    );
}

module.exports = { registerKibanaTools };
