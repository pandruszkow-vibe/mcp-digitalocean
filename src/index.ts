#!/usr/bin/env node
import "./stdout-guard.js"; // must stay first: keeps stdout for JSON-RPC only
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, parseToken } from "./config.js";
import { DoApi } from "./do-api.js";
import { Ownership } from "./ownership.js";
import { dispatch, toolsFor } from "./tools/index.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const USAGE = `Usage: mcp-digitalocean [--read-only] [--namespace NAME]

  --read-only   Do not list or run any tool that changes anything (same as DO_MCP_READ_ONLY=true).
  --namespace   Isolation mode: what this server creates belongs to NAME and may be changed (same as DO_MCP_NAMESPACE=NAME).

Environment: DO_MCP_API_TOKEN, DO_MCP_MUTATION_TAGS and/or DO_MCP_MUTATION_NAME_PREFIXES (neither needed with --read-only or --namespace),
DO_MCP_DNS_DOMAINS, DO_MCP_SPACES_KEY, DO_MCP_SPACES_SECRET, DO_MCP_SPACES_REGION, DO_MCP_SPACES_BUCKETS,
DO_MCP_PROTECTED_TAGS, DO_MCP_ALLOWED_SIZES, DO_MCP_MAX_VOLUME_GB, DO_MCP_VPC_UUID, DO_MCP_ALLOW_USER_DATA, DO_MCP_READ_ONLY,
DO_MCP_NAMESPACE, DO_MCP_STATE_DIR.
`;

let args;
try {
  args = parseArgs({ options: { "read-only": { type: "boolean" }, namespace: { type: "string" }, help: { type: "boolean", short: "h" } }, strict: true }).values;
} catch (e) {
  console.error(`mcp-digitalocean: ${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`);
  process.exit(1);
}
if (args.help) {
  console.error(USAGE);
  process.exit(0);
}

let config, token, owned;
try {
  config = loadConfig({
    ...process.env,
    ...(args["read-only"] ? { DO_MCP_READ_ONLY: "true" } : {}),
    ...(args.namespace !== undefined ? { DO_MCP_NAMESPACE: args.namespace } : {}),
  });
  if (args.namespace?.trim() === "") throw new Error("--namespace needs a name");
  token = parseToken(process.env.DO_MCP_API_TOKEN);
  owned = new Ownership(config.namespace, config.stateDir);
  if (!config.readOnly) owned.assertWritable();
} catch (e) {
  console.error(`mcp-digitalocean: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
if (config.readOnly) {
  console.error("mcp-digitalocean: read-only mode: write tools are not exposed.");
} else if (!config.vpcUuid) {
  console.error("mcp-digitalocean: warning: DO_MCP_VPC_UUID is not set; new Droplets go into the region's default VPC, which may be shared with other workloads.");
}
if (config.namespace) console.error(`mcp-digitalocean: isolation mode: namespace ${config.namespace}, recorded in ${config.stateDir}`);
const ctx = { api: new DoApi(token), config, owned, readOnly: config.readOnly };

const server = new Server(
  { name: "mcp-digitalocean", version },
  { capabilities: { tools: {} } }
);

// Transport and protocol errors (unreadable stdin, malformed JSON) would otherwise vanish without a trace. A parse
// error's message can quote the input, so keep it to one short line.
server.onerror = error => console.error(`mcp-digitalocean: protocol error: ${error.message.replace(/\s+/g, " ").slice(0, 120)}`);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolsFor(ctx.readOnly) }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: toolArgs } = request.params;
  // Cast needed: SDK 1.12+ unions CallToolResult with a task-based variant that has
  // `task` as a required field; our result satisfies the CallToolResult branch at runtime.
  return dispatch(name, toolArgs ?? {}, ctx) as any;
});

await server.connect(new StdioServerTransport());
