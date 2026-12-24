import { DoApi } from "../src/do-api.js";
import { loadConfig, type Config } from "../src/config.js";
import { Ownership } from "../src/ownership.js";
import { dispatch, allTools } from "../src/tools/index.js";
import type { ToolResult } from "../src/tools/types.js";

export interface Recorded {
  method: string;
  host: string;
  path: string; // pathname + search as sent
  body?: unknown;
  init: RequestInit;
}
export type Reply = { status?: number; json?: unknown; text?: string; bytes?: Uint8Array<ArrayBuffer>; headers?: Record<string, string> };
export type Router = (method: string, path: string) => Reply | undefined;

export const TAGGED = ["ai-managed"];
export const PROD = ["prod"];

export function setup(router: Router, env: Record<string, string | undefined> = {}) {
  const calls: Recorded[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    let body: unknown = init.body ?? undefined;
    try {
      if (typeof body === "string") body = JSON.parse(body);
    } catch {
      /* not JSON (e.g. a Spaces object): keep the text */
    }
    calls.push({ method: init.method ?? "GET", host: u.host, path: u.pathname + u.search, body, init });
    const r = router(init.method ?? "GET", u.pathname + u.search) ?? { status: 404, json: { id: "not_found", message: "no route in test" } };
    if (r.status === 204) return new Response(null, { status: 204 });
    return new Response(r.bytes ?? r.text ?? JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
  const config: Config = loadConfig({ DO_MCP_MUTATION_TAGS: "ai-managed,sandbox", ...env });
  const ctx = { api: new DoApi("tok"), config, owned: new Ownership(config.namespace, config.stateDir), readOnly: config.readOnly };
  return {
    calls,
    config,
    restore: () => void (globalThis.fetch = realFetch),
    call: (name: string, args: unknown): Promise<ToolResult> => dispatch(name, args, ctx),
    mutations: () => calls.filter(c => c.method !== "GET"),
  };
}

export const text = (r: ToolResult) => r.content.map(c => c.text).join("");
export { allTools };
