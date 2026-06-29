// @ts-check

const { z } = require('zod');

const { toToolResult } = require('../util.js');

/**
 * @typedef {import('@elastic/elasticsearch').Client} Client
 * @typedef {import('@elastic/elasticsearch').estypes.HealthStatus} HealthStatus
 * @typedef {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} McpServer
 */

/**
 * Register the read-only cluster information tools.
 *
 * @param {McpServer} server
 * @param {Client} client
 * @returns {void}
 */
function registerClusterTools(server, client) {
    server.registerTool(
        'cluster_health',
        {
            title: 'Cluster health',
            description: 'Get the health of the cluster, optionally scoped to specific indices.',
            annotations: { readOnlyHint: true },
            inputSchema: {
                index: z.string().optional().describe('Optional index name or pattern to scope the health report'),
                waitForStatus: z.enum(['green', 'yellow', 'red']).optional().describe('Wait until the cluster reaches at least this status')
            }
        },
        (args) => toToolResult(() => client.cluster.health({
            index: args.index,
            wait_for_status: /** @type {HealthStatus | undefined} */ (args.waitForStatus)
        }))
    );

    server.registerTool(
        'cluster_stats',
        {
            title: 'Cluster stats',
            description: 'Get cluster-wide statistics covering indices, nodes, shards, and resource usage.',
            annotations: { readOnlyHint: true },
            inputSchema: {}
        },
        () => toToolResult(() => client.cluster.stats())
    );

    server.registerTool(
        'cluster_info',
        {
            title: 'Cluster info',
            description: 'Get basic cluster information: name, UUID, and Elasticsearch version (the root endpoint).',
            annotations: { readOnlyHint: true },
            inputSchema: {}
        },
        () => toToolResult(() => client.info())
    );

    server.registerTool(
        'list_nodes',
        {
            title: 'List nodes',
            description: 'List the nodes in the cluster with role, heap, CPU, and load information (equivalent to _cat/nodes).',
            annotations: { readOnlyHint: true },
            inputSchema: {}
        },
        () => toToolResult(() => client.cat.nodes({ format: 'json' }))
    );
}

module.exports = { registerClusterTools };
