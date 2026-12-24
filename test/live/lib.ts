// Shared plumbing for the live tests: raw DigitalOcean calls, a ledger of everything created, result tracking,
// and a helper that starts the real server over stdio.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";

export type Json = any;

export type ItemType = "droplet" | "volume" | "snapshot" | "firewall" | "project" | "tag";
export interface Item {
  type: ItemType;
  id: string | number;
  role?: string;
}

const LEDGER_PATH = process.env.LIVE_LEDGER ?? ".live-ledger.json";
export const ledger: Item[] = fs.existsSync(LEDGER_PATH) ? (JSON.parse(fs.readFileSync(LEDGER_PATH, "utf8")) as Item[]) : [];

/** Record a resource the moment it exists, so cleanup and the manifest can find it even if the run dies. */
export function track(type: ItemType, id: string | number, role?: string): void {
  if (ledger.some(x => x.type === type && String(x.id) === String(id))) return;
  ledger.push({ type, id, ...(role ? { role } : {}) });
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 1));
}
/** Forget a resource that is gone, so that a later run doesn't try to reuse it. */
export function untrack(item: Item): void {
  ledger.splice(ledger.indexOf(item), 1);
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 1));
}
export const own = (type: ItemType, role: string) => ledger.find(x => x.type === type && x.role === role)?.id;

export function token(): string {
  const t = process.env.DO_MCP_API_TOKEN?.trim();
  if (!t) {
    console.error("DO_MCP_API_TOKEN is required");
    process.exit(2);
  }
  return t;
}

export async function raw(method: string, path: string, body?: unknown): Promise<{ status: number; json: Json; text: string }> {
  const r = await fetch("https://api.digitalocean.com/v2" + path, {
    method,
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  let json: Json;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, json, text };
}

// ---- results -------------------------------------------------------------------------------------------------
const results: Array<{ name: string; status: "pass" | "fail" | "skip"; detail: string }> = [];
export function check(name: string, cond: unknown, detail = ""): boolean {
  results.push({ name, status: cond ? "pass" : "fail", detail });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail.slice(0, 200) : ""}`);
  return !!cond;
}
/** Something that could not be exercised (missing scope, rate limit, read-only mode). Reported, never silently dropped. */
export function skip(name: string, reason: string): void {
  results.push({ name, status: "skip", detail: reason });
  console.log(`SKIP  ${name}  -- ${reason}`);
}
export function summary(): number {
  const n = (s: string) => results.filter(r => r.status === s).length;
  console.log(`\n==== ${n("pass")} passed, ${n("fail")} failed, ${n("skip")} skipped ====`);
  for (const r of results.filter(r => r.status === "fail")) console.log(`FAILED: ${r.name} -- ${r.detail}`);
  if (n("skip")) console.log("\nNot exercised:\n" + results.filter(r => r.status === "skip").map(r => `  - ${r.name}: ${r.detail}`).join("\n"));
  return n("fail") ? 1 : 0;
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export async function waitFor(desc: string, fn: () => Promise<unknown>, timeoutMs = 240_000, everyMs = 5_000): Promise<boolean> {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await fn()) return true;
    } catch {
      /* keep polling */
    }
    if (Date.now() - t0 > timeoutMs) {
      console.log(`      (timed out waiting for ${desc})`);
      return false;
    }
    await sleep(everyMs);
  }
}

// ---- the server under test -----------------------------------------------------------------------------------
export interface CallResult {
  isError: boolean;
  text: string;
  json: Json;
}
export async function startServer(env: Record<string, string>, args: string[] = []) {
  const transport = new StdioClientTransport({
    command: "node",
    args: ["--import", "tsx", "src/index.ts", ...args],
    env: { ...(process.env as Record<string, string>), DO_MCP_API_TOKEN: token(), ...env }, // keep proxy/CA variables
    stderr: "pipe",
  });
  const client = new Client({ name: "live-test", version: "0" });
  await client.connect(transport);
  const stderr: string[] = [];
  transport.stderr?.on("data", d => stderr.push(String(d)));
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallResult> => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }>; isError?: boolean };
    const text = r.content.map(c => c.text ?? "").join("");
    let json: Json;
    try {
      json = JSON.parse(text);
    } catch {
      /* plain-text result */
    }
    return { isError: !!r.isError, text, json };
  };
  const tools = async () => (await client.listTools()).tools.map(t => t.name);
  return { call, tools, stderr, close: () => client.close() };
}
