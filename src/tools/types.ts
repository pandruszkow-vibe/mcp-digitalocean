import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { DoApi } from "../do-api.js";
import type { Config } from "../config.js";
import type { Ownership } from "../ownership.js";
import { ToolError } from "../errors.js";
import { paging } from "../schemas.js";

export interface ToolContext {
  api: DoApi;
  config: Config;
  /** What this server created in its namespace (isolation mode). Owns nothing without one. */
  owned: Ownership;
  /** Read-only mode: write tools are neither listed nor callable. */
  readOnly: boolean;
}

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  /** MCP `readOnlyHint`. Defaults to false: a tool nobody annotated is treated as a write tool and hidden in read-only mode. */
  readOnly: boolean;
  inputSchema: Tool["inputSchema"];
  call(rawArgs: unknown, ctx: ToolContext): Promise<ToolResult>;
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
export const ok = (data: unknown): ToolResult => text(JSON.stringify(data ?? { ok: true }, null, 2)); // an empty 2xx has no data
export const err = (message: string): ToolResult => text(message, true);

/**
 * One stderr line per attempted change, for the operator (MCP clients keep a server's stderr in their logs). Only
 * identifying fields of VALIDATED arguments are logged, JSON-quoted so a value can't forge a line; never user_data,
 * rules or anything else in the body.
 */
const AUDIT_KEYS = ["resource_type", "id", "droplet_id", "domain", "record_id", "bucket", "key", "to_bucket", "to_key", "region", "type", "name", "image", "snapshot_id", "size", "size_gigabytes", "droplet_ids", "tags"] as const;
function auditTarget(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const parts: string[] = [];
  for (const k of AUDIT_KEYS) {
    const v = (args as Record<string, unknown>)[k];
    if (typeof v === "number" || typeof v === "string" || Array.isArray(v)) // the arrays are short lists of IDs or tags
      parts.push(`${k}=${JSON.stringify(v)}`);
  }
  return parts.length > 0 ? " " + parts.join(" ") : "";
}
function audit(tool: string, target: string, outcome: string): void {
  console.error(`mcp-digitalocean: audit ${new Date().toISOString()} ${tool}${target} -> ${outcome.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").slice(0, 300)}`);
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map(i => `${i.path.join(".") || "(arguments)"}: ${i.message}`).join("; ");
}

/**
 * A paged list: GET apiPath, passing the validated arguments as the query. Filter names are DigitalOcean's own query
 * parameter names, so nothing needs translating.
 */
export function listTool(name: string, description: string, apiPath: string, filters: z.ZodRawShape = {}): ToolDef {
  return defineTool({ name, description, readOnly: true, schema: z.strictObject({ ...filters, ...paging }), run: (a, ctx) => ctx.api.get(apiPath, a) });
}

/** A single object: GET whatever path the validated arguments name. */
export function getTool<S extends z.ZodObject>(name: string, description: string, schema: S, apiPath: (a: z.output<S>) => string): ToolDef {
  return defineTool({ name, description, readOnly: true, schema, run: (a, ctx) => ctx.api.get(apiPath(a)) });
}

/**
 * The single place where tool arguments enter the program. The zod schema is the source of truth: it validates
 * (strictly: unknown keys are rejected) and it generates the JSON Schema advertised to clients.
 */
export function defineTool<S extends z.ZodObject>(spec: {
  name: string;
  description: string;
  readOnly?: boolean;
  schema: S;
  run: (args: z.output<S>, ctx: ToolContext) => Promise<unknown>;
}): ToolDef {
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(spec.schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  return {
    name: spec.name,
    description: spec.description,
    readOnly: spec.readOnly ?? false,
    inputSchema: inputSchema as Tool["inputSchema"],
    async call(rawArgs, ctx) {
      const write = !(spec.readOnly ?? false);
      // The one choke point: whatever route a call takes, a write tool never runs in read-only mode.
      if (ctx.readOnly && write) {
        audit(spec.name, "", "refused: read-only mode");
        return err(`Unknown tool: ${spec.name} (not available in read-only mode)`);
      }
      const parsed = spec.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        if (write) audit(spec.name, "", "rejected: invalid arguments");
        return err(`Invalid arguments: ${describeIssues(parsed.error)}`);
      }
      const target = write ? auditTarget(parsed.data) : "";
      try {
        const result = await spec.run(parsed.data, ctx);
        if (write) audit(spec.name, target, "ok");
        return ok(result);
      } catch (e) {
        if (e instanceof ToolError) {
          if (write) audit(spec.name, target, (e.message.startsWith("Mutation rejected") ? "refused: " : "failed: ") + e.message);
          return err(e.message);
        }
        if (write) audit(spec.name, target, "internal error");
        console.error(`[${spec.name}] internal error:`, e); // stderr only; never shown to the model
        return err("Internal error (details are in the server log)");
      }
    },
  };
}
