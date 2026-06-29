// @ts-check

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const { registerSearchTools } = require('./tools/search.js');
const { registerIndexTools } = require('./tools/indices.js');
const { registerClusterTools } = require('./tools/cluster.js');
const { registerKibanaTools } = require('./tools/kibana.js');
const { registerWriteTools } = require('./tools/write.js');

/**
 * @typedef {import('@elastic/elasticsearch').Client} Client
 */

/**
 * @typedef {object} BuildServerOptions
 * @property {boolean} [enableWrites] - Register the write tools (document/index mutations). Off by default.
 */

/**
 * Build the MCP server with the read-only Elasticsearch tools registered, plus the
 * write tools when explicitly enabled.
 *
 * @param {Client} client
 * @param {string} version
 * @param {BuildServerOptions} [options]
 * @returns {McpServer}
 */
function buildServer(client, version, options = {}) {
    const server = new McpServer({ name: 'elastic-mcp', version });

    registerSearchTools(server, client);
    registerIndexTools(server, client);
    registerClusterTools(server, client);
    registerKibanaTools(server, client);

    if (options.enableWrites === true) {
        registerWriteTools(server, client);
    }

    return server;
}

module.exports = { buildServer };
