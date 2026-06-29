// @ts-check

const http = require('node:http');
const https = require('node:https');

const { Client, UndiciConnection } = require('@elastic/elasticsearch');

const { createPrefixedConnection } = require('./connection.js');

/**
 * @typedef {import('@elastic/elasticsearch').ClientOptions} ClientOptions
 * @typedef {import('elasticsearch8').ClientOptions} ClientOptionsV8
 */

/**
 * @typedef {object} EsConfig
 * @property {string} url - Full Elasticsearch URL, optionally including a base path.
 * @property {8 | 9 | 'auto'} apiVersion - Which client major to use, or `'auto'` to probe the cluster.
 * @property {boolean} enableWrites - Whether to register the write tools (off by default).
 * @property {string} [apiKey] - Base64 API key (`id:api_key` encoded), takes precedence over basic auth.
 * @property {string} [username] - Basic-auth username.
 * @property {string} [password] - Basic-auth password.
 * @property {string} [caFingerprint] - SHA-256 fingerprint of the CA certificate.
 * @property {boolean} [rejectUnauthorized] - Whether to reject self-signed/invalid TLS certs (default: true).
 */

/**
 * Read the Elasticsearch configuration from the process environment.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {EsConfig}
 */
function readConfig(env) {
    const url = env.ELASTICSEARCH_URL;
    if (url == null || url.trim() === '') {
        throw new Error('ELASTICSEARCH_URL environment variable is required');
    }

    const verifyEnv = env.ELASTICSEARCH_TLS_VERIFY;
    return {
        url: url.trim(),
        apiVersion: parseApiVersion(env.ELASTICSEARCH_API_VERSION),
        enableWrites: (env.ELASTICSEARCH_ENABLE_WRITES ?? '').trim().toLowerCase() === 'true',
        apiKey: emptyToUndefined(env.ELASTICSEARCH_API_KEY),
        username: emptyToUndefined(env.ELASTICSEARCH_USERNAME),
        password: emptyToUndefined(env.ELASTICSEARCH_PASSWORD),
        caFingerprint: emptyToUndefined(env.ELASTICSEARCH_CA_FINGERPRINT),
        rejectUnauthorized: verifyEnv == null ? true : verifyEnv.toLowerCase() !== 'false'
    };
}

/**
 * @param {string | undefined} value
 * @returns {8 | 9 | 'auto'}
 */
function parseApiVersion(value) {
    const normalized = value == null ? '' : value.trim().toLowerCase();
    if (normalized === '' || normalized === 'auto') {
        return 'auto';
    }
    if (normalized === '8') {
        return 8;
    }
    if (normalized === '9') {
        return 9;
    }

    throw new Error(`Invalid ELASTICSEARCH_API_VERSION: "${value}" (expected 8, 9, or auto)`);
}

/**
 * @param {string | undefined} value
 * @returns {string | undefined}
 */
function emptyToUndefined(value) {
    if (value == null || value.trim() === '') {
        return undefined;
    }

    return value.trim();
}

/**
 * Split a URL into its origin and a normalized base path prefix.
 *
 * @param {string} rawUrl
 * @returns {{ origin: string, pathPrefix: string }} `pathPrefix` is `''` when the URL has no sub-path,
 *   otherwise it starts with `/` and carries no trailing slash.
 */
function splitOriginAndPrefix(rawUrl) {
    const parsed = new URL(rawUrl);
    const trimmed = parsed.pathname.replace(/\/+$/, '');
    const pathPrefix = trimmed === '' || trimmed === '/' ? '' : trimmed;
    return { origin: parsed.origin, pathPrefix };
}

/**
 * Extract `version.number` from a parsed Elasticsearch root response.
 *
 * @param {unknown} value
 * @returns {string | undefined}
 */
function readVersionNumber(value) {
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }

    const version = /** @type {Record<string, unknown>} */ (value).version;
    if (typeof version !== 'object' || version === null) {
        return undefined;
    }

    const number = /** @type {Record<string, unknown>} */ (version).number;
    return typeof number === 'string' ? number : undefined;
}

/**
 * Probe the cluster's root endpoint for its major version.
 *
 * The probe deliberately uses a plain `application/json` request rather than the
 * Elasticsearch client: the client always sends a `compatible-with=<major>` media
 * type that a mismatched cluster rejects, which is exactly the situation this probe
 * exists to resolve.
 *
 * @param {EsConfig} config
 * @returns {Promise<number>} The cluster's major version number.
 */
function probeMajorVersion(config) {
    const { origin, pathPrefix } = splitOriginAndPrefix(config.url);
    const target = new URL(`${origin}${pathPrefix}/`);
    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;

    /** @type {Record<string, string>} */
    const headers = { accept: 'application/json', 'user-agent': 'elastic-mcp' };
    if (config.apiKey != null) {
        headers.authorization = `ApiKey ${config.apiKey}`;
    } else if (config.username != null && config.password != null) {
        headers.authorization = `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`;
    }

    /** @type {https.RequestOptions} */
    const options = { method: 'GET', headers };
    if (isHttps && config.rejectUnauthorized === false) {
        options.rejectUnauthorized = false;
    }

    return new Promise((resolve, reject) => {
        const request = transport.request(target, options, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                body += chunk;
            });
            response.on('end', () => {
                const number = readVersionNumber(safeJsonParse(body));
                if (number == null) {
                    const status = response.statusCode ?? 'unknown';
                    const snippet = body.trim().slice(0, 200);
                    reject(new Error(
                        `Could not determine Elasticsearch version from ${target.href} (status ${status})` +
                        (snippet === '' ? '' : `: ${snippet}`) +
                        '. Set ELASTICSEARCH_API_VERSION=8 or 9 to skip auto-detection.'
                    ));
                    return;
                }

                const major = Number.parseInt(number.split('.')[0], 10);
                if (Number.isNaN(major)) {
                    reject(new Error(`Unexpected Elasticsearch version string: "${number}"`));
                    return;
                }

                resolve(major);
            });
        });
        request.on('error', reject);
        request.end();
    });
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function safeJsonParse(text) {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

/**
 * Resolve which Elasticsearch client major to use: an explicit `apiVersion`, or the
 * cluster's own major (probed and clamped so that anything up to 8 uses the v8 client).
 *
 * Auto-detection probes the root endpoint, which requires the `cluster:monitor/main`
 * privilege. Many API keys are scoped to index reads only and lack it, so a failed probe
 * falls back to the v8 client rather than aborting startup: the v8 client speaks
 * `compatible-with=8`, which both 8.x and 9.x clusters accept (9.x keeps one major of REST
 * compatibility). Set `ELASTICSEARCH_API_VERSION` to bypass the probe entirely.
 *
 * @param {EsConfig} config
 * @returns {Promise<8 | 9>}
 */
async function resolveMajor(config) {
    if (config.apiVersion === 8 || config.apiVersion === 9) {
        return config.apiVersion;
    }

    try {
        const major = await probeMajorVersion(config);
        return major <= 8 ? 8 : 9;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(
            `elastic-mcp: could not auto-detect the Elasticsearch version (${message}); ` +
            'falling back to the v8 client, which is compatible with 8.x and 9.x clusters. ' +
            'Set ELASTICSEARCH_API_VERSION=8 or 9 to silence this.\n'
        );
        return 8;
    }
}

/**
 * Assemble the shared client options (node, auth, TLS, base-path connection).
 *
 * @param {EsConfig} config
 * @param {typeof UndiciConnection} undiciConnection - The `UndiciConnection` of the selected client major.
 * @returns {ClientOptions}
 */
function buildClientOptions(config, undiciConnection) {
    const { origin, pathPrefix } = splitOriginAndPrefix(config.url);

    /** @type {ClientOptions} */
    const options = { node: origin };

    if (pathPrefix !== '') {
        options.Connection = createPrefixedConnection(undiciConnection, pathPrefix);
    }

    if (config.apiKey != null) {
        options.auth = { apiKey: config.apiKey };
    } else if (config.username != null && config.password != null) {
        options.auth = { username: config.username, password: config.password };
    }

    if (config.caFingerprint != null) {
        options.caFingerprint = config.caFingerprint;
    }

    if (config.rejectUnauthorized === false) {
        options.tls = { rejectUnauthorized: false };
    }

    return options;
}

/**
 * Create an Elasticsearch client of the requested major version, transparently
 * supporting deployments served under a base path (see {@link createPrefixedConnection}).
 *
 * The v8 client is API-compatible with the v9 `Client` type used throughout this
 * project; the cross-major boundary is narrowed to the single cast below.
 *
 * @param {EsConfig} config
 * @param {8 | 9} major
 * @returns {Client}
 */
function createClient(config, major) {
    if (major === 8) {
        const v8 = require('elasticsearch8');
        // The v8 and v9 transport types are nominally distinct (e.g. Diagnostic, requestTimeout
        // nullability) but API-compatible for the read-only operations used here, so the cross-major
        // boundary is bridged with explicit casts confined to this branch.
        const undiciConnection = /** @type {typeof UndiciConnection} */ (/** @type {unknown} */ (v8.UndiciConnection));
        const options = buildClientOptions(config, undiciConnection);
        const v8Client = new v8.Client(/** @type {ClientOptionsV8} */ (/** @type {unknown} */ (options)));
        return /** @type {Client} */ (/** @type {unknown} */ (v8Client));
    }

    const options = buildClientOptions(config, UndiciConnection);
    return new Client(options);
}

module.exports = {
    readConfig,
    createClient,
    resolveMajor,
    probeMajorVersion,
    splitOriginAndPrefix
};
