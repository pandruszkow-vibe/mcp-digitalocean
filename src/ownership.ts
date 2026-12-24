import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ToolError } from "./errors.js";

// Isolation mode (--namespace or DO_MCP_NAMESPACE). Whatever this server creates is recorded here by ID and stays
// writable until it is deleted, across restarts. The record is an append-only file of JSON lines, one per namespace,
// read afresh on every check: MCP clients often start several copies of a server, and all of them must agree.

export type Kind = "droplet" | "volume" | "snapshot" | "firewall" | "bucket";
type Entry = { kind: Kind; id: string; name?: string; since: string };
type Line = { op: "own" | "gone"; kind: Kind; id: string; name?: string; at: string };

/** A bucket's name says nothing without its region. */
export const bucketId = (region: string, bucket: string) => `${region}/${bucket}`;

export class Ownership {
  private readonly file?: string;

  /** Without a namespace nothing is owned and nothing is recorded. */
  constructor(readonly namespace: string | undefined, stateDir: string) {
    if (namespace !== undefined) this.file = join(stateDir, `${namespace}.jsonl`);
  }

  /** Fail at startup, not after creating something that then can't be recorded. */
  assertWritable(): void {
    if (this.file) this.append("");
  }

  list(): Entry[] {
    return [...this.read().values()];
  }

  has(kind: Kind, id: unknown): boolean {
    return this.file !== undefined && this.read().has(`${kind} ${String(id)}`);
  }

  /** Record something this server just created. */
  add(kind: Kind, id: unknown, name?: unknown): void {
    if (!this.file) return;
    if (typeof id !== "string" && typeof id !== "number") throw new ToolError(`The ${kind} was created, but the response had no ID, so namespace ${this.namespace} can't own it. Tell the operator.`);
    try {
      this.write({ op: "own", kind, id: String(id), ...(typeof name === "string" ? { name } : {}), at: new Date().toISOString() });
    } catch (e) {
      console.error("mcp-digitalocean: can't record ownership:", e);
      throw new ToolError(`The ${kind} ${id} was created, but recording that namespace ${this.namespace} owns it failed. Don't create it again; tell the operator.`);
    }
  }

  /** It no longer exists. Failing to note that is harmless: IDs aren't reused. */
  release(kind: Kind, id: unknown): void {
    if (!this.has(kind, id)) return;
    try {
      this.write({ op: "gone", kind, id: String(id), at: new Date().toISOString() });
    } catch (e) {
      console.error("mcp-digitalocean: can't record a deletion:", e);
    }
  }

  private write(line: Line): void {
    // The newline in front ends a line that a crash cut short, so it can't swallow this one.
    this.append(`\n${JSON.stringify(line)}\n`);
  }

  private append(text: string): void {
    mkdirSync(dirname(this.file!), { recursive: true, mode: 0o700 });
    appendFileSync(this.file!, text, { mode: 0o600 });
  }

  private read(): Map<string, Entry> {
    const owned = new Map<string, Entry>();
    if (!this.file) return owned;
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return owned; // nothing created yet
      throw e;
    }
    for (const raw of text.split("\n")) {
      let l: Line;
      try {
        l = JSON.parse(raw) as Line;
      } catch {
        continue; // blank or cut short: grants nothing
      }
      const key = `${l?.kind} ${l?.id}`;
      if (l?.op === "own") owned.set(key, { kind: l.kind, id: l.id, ...(l.name !== undefined ? { name: l.name } : {}), since: l.at });
      else if (l?.op === "gone") owned.delete(key);
    }
    return owned;
  }
}
