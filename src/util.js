// @ts-check

/**
 * @typedef {import('@modelcontextprotocol/sdk/types.js').CallToolResult} CallToolResult
 */

/**
 * Wrap an arbitrary value as a successful tool result containing compact JSON.
 *
 * @param {unknown} value
 * @returns {CallToolResult}
 */
function jsonResult(value) {
    return { content: [{ type: 'text', text: stringifyValue(value) }] };
}

/**
 * Serialize a value to compact (unindented) text, never producing `"[object Object]"`
 * or an empty/undefined string. Indentation is omitted deliberately: the result feeds an
 * LLM that parses minified JSON identically, and dropping the whitespace cuts the token
 * cost of large responses by roughly a third.
 *
 * @param {unknown} value
 * @returns {string}
 */
function stringifyValue(value) {
    if (value === undefined) {
        return '(no content)';
    }

    try {
        const text = JSON.stringify(value, (_key, entry) => (typeof entry === 'bigint' ? entry.toString() : entry));
        return text === undefined ? String(value) : text;
    } catch (error) {
        return `(unserializable result: ${error instanceof Error ? error.message : String(error)})`;
    }
}

/**
 * Wrap an error as a failed tool result. Authorization failures (403 /
 * `security_exception`) get an appended hint pointing at the usual workaround:
 * the queried name may be an alias or restricted index, so the concrete backing
 * index pattern (or `list_indices` / `get_aliases`) often succeeds where it didn't.
 *
 * @param {unknown} error
 * @returns {CallToolResult}
 */
function errorResult(error) {
    const hint = isAuthorizationError(error)
        ? ' Hint: the queried name may be an alias or a restricted index requiring privileges you lack. '
            + 'Try the concrete backing index pattern (e.g. "name-*"), or run list_indices / get_aliases to see resolvable names.'
        : '';
    return { content: [{ type: 'text', text: `Error: ${describeError(error)}${hint}` }], isError: true };
}

/**
 * Produce a human-readable description of a thrown value, surfacing Elasticsearch
 * `ResponseError` status/reason and JSON-serializing plain objects rather than
 * coercing them to `"[object Object]"`.
 *
 * @param {unknown} error
 * @returns {string}
 */
function describeError(error) {
    if (typeof error !== 'object' || error === null) {
        return String(error);
    }

    const candidate = /** @type {{ statusCode?: unknown, body?: unknown, message?: unknown }} */ (error);
    const reason = readEsReason(candidate.body);
    if (reason !== undefined) {
        const status = typeof candidate.statusCode === 'number' ? `[${candidate.statusCode}] ` : '';
        return `${status}${reason}`;
    }

    if (error instanceof Error) {
        return error.message;
    }

    try {
        return JSON.stringify(error);
    } catch {
        return Object.prototype.toString.call(error);
    }
}

/**
 * Extract `error.reason` (falling back to `error.type`) from an Elasticsearch response body.
 *
 * @param {unknown} body
 * @returns {string | undefined}
 */
function readEsReason(body) {
    if (typeof body !== 'object' || body === null) {
        return undefined;
    }

    const esError = /** @type {{ error?: unknown }} */ (body).error;
    if (typeof esError !== 'object' || esError === null) {
        return typeof esError === 'string' ? esError : undefined;
    }

    const details = /** @type {{ reason?: unknown, type?: unknown }} */ (esError);
    if (typeof details.reason === 'string') {
        return details.reason;
    }

    return typeof details.type === 'string' ? details.type : undefined;
}

/**
 * Detect an Elasticsearch authorization failure (HTTP 403 / `security_exception`),
 * such as a missing cluster `monitor` privilege.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isAuthorizationError(error) {
    if (typeof error !== 'object' || error === null) {
        return false;
    }

    if (/** @type {{ statusCode?: unknown }} */ (error).statusCode === 403) {
        return true;
    }

    const body = /** @type {{ body?: unknown }} */ (error).body;
    if (typeof body !== 'object' || body === null) {
        return false;
    }

    const esError = /** @type {{ error?: unknown }} */ (body).error;
    if (typeof esError !== 'object' || esError === null) {
        return false;
    }

    return /** @type {{ type?: unknown }} */ (esError).type === 'security_exception';
}

/**
 * Run an Elasticsearch call and adapt its outcome to a tool result, turning any
 * thrown error into an `isError` result instead of crashing the server.
 *
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<CallToolResult>}
 */
async function toToolResult(run) {
    try {
        return jsonResult(await run());
    } catch (error) {
        return errorResult(error);
    }
}

module.exports = { jsonResult, errorResult, toToolResult, isAuthorizationError };
