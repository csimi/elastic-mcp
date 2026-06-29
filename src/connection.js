// @ts-check

const { UndiciConnection } = require('@elastic/elasticsearch');

/**
 * @typedef {import('@elastic/elasticsearch').ConnectionRequestParams} ConnectionRequestParams
 * @typedef {import('@elastic/elasticsearch').ConnectionRequestOptions} ConnectionRequestOptions
 * @typedef {import('@elastic/elasticsearch').ConnectionRequestOptionsAsStream} ConnectionRequestOptionsAsStream
 * @typedef {import('@elastic/elasticsearch').ConnectionRequestResponse} ConnectionRequestResponse
 * @typedef {import('@elastic/elasticsearch').ConnectionRequestResponseAsStream} ConnectionRequestResponseAsStream
 */

/**
 * Build an UndiciConnection subclass that prepends a base path prefix to every
 * outgoing request path.
 *
 * The official Elasticsearch client discards the path component of the node URL:
 * undici's connection pool is keyed on the origin only, so a cluster served behind
 * a reverse proxy under a sub-path (for example `https://host/elasticsearch`) is
 * unreachable with the stock connection. Re-prefixing here restores it.
 *
 * The base class is supplied by the caller so that each Elasticsearch client major
 * (v8, v9) subclasses the exact `UndiciConnection` bundled with its own transport.
 *
 * @param {typeof UndiciConnection} UndiciConnectionBase
 * @param {string} pathPrefix - Prefix that starts with `/` and has no trailing slash.
 * @returns {typeof UndiciConnection}
 */
function createPrefixedConnection(UndiciConnectionBase, pathPrefix) {
    return class PrefixedConnection extends UndiciConnectionBase {
        /**
         * @overload
         * @param {ConnectionRequestParams} params
         * @param {ConnectionRequestOptions} options
         * @returns {Promise<ConnectionRequestResponse>}
         */
        /**
         * @overload
         * @param {ConnectionRequestParams} params
         * @param {ConnectionRequestOptionsAsStream} options
         * @returns {Promise<ConnectionRequestResponseAsStream>}
         */
        /**
         * @param {ConnectionRequestParams} params
         * @param {ConnectionRequestOptions} options
         * @returns {Promise<ConnectionRequestResponse | ConnectionRequestResponseAsStream>}
         */
        request(params, options) {
            const path = params.path.startsWith('/') ? params.path : `/${params.path}`;
            return super.request({ ...params, path: `${pathPrefix}${path}` }, options);
        }
    };
}

module.exports = { createPrefixedConnection };
