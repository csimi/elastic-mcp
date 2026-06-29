#!/usr/bin/env node
// @ts-check

const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');

const { readConfig, createClient, resolveMajor } = require('./es-client.js');
const { buildServer } = require('./server.js');
const packageJson = require('../package.json');

/**
 * Start the Elasticsearch MCP server over the stdio transport.
 *
 * @returns {Promise<void>}
 */
async function main() {
    const config = readConfig(process.env);
    const major = await resolveMajor(config);
    const client = createClient(config, major);
    const server = buildServer(client, packageJson.version, { enableWrites: config.enableWrites });
    const transport = new StdioServerTransport();
    // stdout is the MCP protocol channel, so all diagnostics must go to stderr.
    await server.connect(transport);
    const mode = config.enableWrites ? 'read-write' : 'read-only';
    process.stderr.write(`elastic-mcp running on stdio (Elasticsearch API v${major}, ${mode})\n`);
}

main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`elastic-mcp failed to start: ${message}\n`);
    process.exit(1);
});
