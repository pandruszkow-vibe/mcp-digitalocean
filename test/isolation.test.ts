// Isolation mode: a namespace owns what the server creates in it, across restarts, and nothing else.
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Ownership } from "../src/ownership.js";
import { setup, text, type Reply } from "./helpers.js";

const V = "11111111-1111-4111-8111-111111111111", S = "22222222-2222-4222-8222-222222222222", F = "33333333-3333-4333-8333-333333333333";
const PROD_V = "99999999-9999-4999-8999-999999999999";
const RULE = [{ protocol: "tcp", ports: "22", sources: { addresses: ["203.0.113.0/24"] } }];
const DROPLET = { name: "anything", region: "nyc3", size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64" };

/** An account in which Droplet 5 and volume PROD_V are someone else's. Everything has a neutral name and no tags. */
let overrides: Record<string, Reply> = {};
function router(m: string, p: string): Reply | undefined {
  const o = overrides[`${m} ${p.split("?")[0]}`];
  if (o) return o;
  if (m === "DELETE") return { status: 204 };
  if (m === "POST" && p === "/v2/droplets") return { status: 202, json: { droplet: { id: 1 } } };
  if (m === "POST" && p === "/v2/volumes") return { status: 201, json: { volume: { id: V } } };
  if (m === "POST" && p === "/v2/firewalls") return { status: 202, json: { firewall: { id: F } } };
  if (m === "POST" && p.endsWith("/snapshots")) return { status: 201, json: { snapshot: { id: S } } };
  if (m === "POST") return { status: 201, json: { action: { id: 1 } } };
  if (m === "PUT") return { status: 200, text: "" };
  if (/\/(droplets|volumes)\/[^/]+\/snapshots/.test(p)) return { json: { snapshots: [{ id: 700, name: "snap" }] } };
  const [, , kind, id] = p.split("?")[0]!.split("/");
  const plain = { id, name: "plain", tags: [], status: "off", region: { slug: "nyc3" } };
  if (kind === "droplets") return { json: { droplet: plain } };
  if (kind === "volumes") return { json: { volume: plain } };
  if (kind === "images") return { json: { image: { ...plain, type: "snapshot" } } };
  if (kind === "snapshots") return { json: { snapshot: { ...plain, resource_type: "droplet", resource_id: "5" } } };
  if (kind === "firewalls") return { json: { firewall: { ...plain, droplet_ids: [] } } };
  return undefined;
}

let dir: string;
let t: ReturnType<typeof setup>;
/** Start the server, as if by a new process: nothing but the state directory carries over. */
const start = (env: Record<string, string> = {}) => {
  t?.restore();
  t = setup(router, { DO_MCP_MUTATION_TAGS: "", DO_MCP_NAMESPACE: "blue", DO_MCP_STATE_DIR: dir, DO_MCP_SPACES_KEY: "k", DO_MCP_SPACES_SECRET: "s", DO_MCP_SPACES_REGION: "nyc3", ...env });
};
const allowed = async (tool: string, args: unknown) => {
  const r = await t.call(tool, args);
  assert.equal(r.isError, undefined, `${tool}: ${text(r)}`);
  return JSON.parse(text(r));
};
const refused = async (tool: string, args: unknown, why = /Mutation rejected/) => {
  const before = t.mutations().length;
  assert.match(text(await t.call(tool, args)), why, tool);
  assert.equal(t.mutations().length, before, `${tool} must send nothing`);
};
const owned = async () => ((await allowed("list_owned_resources", {})).resources as Array<{ kind: string; id: string }>).map(r => `${r.kind} ${r.id}`);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mcpdo-"));
  overrides = {};
  start();
});
afterEach(() => {
  t.restore();
  rmSync(dir, { recursive: true });
});

describe("isolation mode", () => {
  test("what it creates it may change, after a restart too; what it didn't create it may not", async () => {
    await allowed("create_droplet", DROPLET);
    await allowed("create_volume", { name: "data", region: "nyc3", size_gigabytes: 1 });
    start();
    await allowed("reboot_droplet", { id: 1 });
    await allowed("attach_volume", { id: V, droplet_id: 1 });
    await allowed("resize_volume", { id: V, size_gigabytes: 2 });
    await refused("reboot_droplet", { id: 5 }, /wasn't created in namespace blue/);
    await refused("delete_volume", { id: PROD_V });
    await refused("attach_volume", { id: V, droplet_id: 5 });
    await refused("attach_volume", { id: PROD_V, droplet_id: 1 });
    await refused("create_droplet", { ...DROPLET, image: 900 }); // someone else's snapshot
    await refused("delete_snapshot", { id: "900" });
    assert.deepEqual(await owned(), ["droplet 1", `volume ${V}`]);
  });

  test("namespaces are separate", async () => {
    await allowed("create_droplet", DROPLET);
    start({ DO_MCP_NAMESPACE: "green" });
    await refused("delete_droplet", { id: 1 });
    assert.deepEqual(await owned(), []);
    start({ DO_MCP_NAMESPACE: "", DO_MCP_MUTATION_TAGS: "ai-managed" });
    await refused("delete_droplet", { id: 1 });
    await refused("create_droplet", DROPLET);
    assert.match(text(await t.call("list_owned_resources", {})), /no namespace/);
    start();
    await allowed("delete_droplet", { id: 1 });
  });

  test("ownership ends with deletion, and not when the deletion fails", async () => {
    await allowed("create_volume", { name: "data", region: "nyc3", size_gigabytes: 1 });
    overrides[`DELETE /v2/volumes/${V}`] = { status: 409, json: { id: "conflict", message: "attached" } };
    assert.equal((await t.call("delete_volume", { id: V })).isError, true);
    assert.ok((await owned()).includes(`volume ${V}`));
    overrides = {};
    await allowed("delete_volume", { id: V });
    assert.ok(!(await owned()).includes(`volume ${V}`));
    await refused("delete_volume", { id: V });
  });

  test("a 404 doesn't end ownership: it can be a wrong token, or a Droplet too new to be found", async () => {
    await allowed("create_droplet", DROPLET);
    overrides["GET /v2/droplets/1"] = { status: 404, json: { id: "not_found" } };
    assert.match(text(await t.call("reboot_droplet", { id: 1 })), /404/);
    overrides = {};
    await allowed("reboot_droplet", { id: 1 });
  });

  test("deleting a Droplet takes over its snapshots first, so they don't become untouchable", async () => {
    await allowed("create_droplet", DROPLET);
    await refused("delete_snapshot", { id: "700" });
    await allowed("delete_droplet", { id: 1 });
    assert.deepEqual(await owned(), ["snapshot 700"]);
    await allowed("create_droplet", { ...DROPLET, image: 700 });
    await allowed("delete_snapshot", { id: "700" });
  });
  test("failing to list the snapshots doesn't block the deletion", async () => {
    await allowed("create_droplet", DROPLET);
    overrides["GET /v2/droplets/1/snapshots"] = { status: 403, json: { id: "forbidden" } };
    await allowed("delete_droplet", { id: 1 });
  });

  test("volume snapshots are owned in their own right", async () => {
    await allowed("create_volume", { name: "data", region: "nyc3", size_gigabytes: 1 });
    await allowed("snapshot_volume", { id: V, name: "backup" });
    await allowed("delete_snapshot", { id: S });
  });

  test("an owned firewall is writable, but owning it gives no say over someone else's Droplet", async () => {
    await allowed("create_firewall", { name: "web", inbound_rules: RULE, block_outbound: true });
    await allowed("add_firewall_rules", { id: F, inbound_rules: RULE });
    await refused("add_firewall_targets", { id: F, droplet_ids: [5] });
    overrides[`GET /v2/firewalls/${F}`] = { json: { firewall: { name: "web", tags: [], droplet_ids: [5] } } };
    await refused("add_firewall_rules", { id: F, inbound_rules: RULE });
    overrides = {};
    await refused("delete_firewall", { id: S }); // empty, and not ours
    await allowed("delete_firewall", { id: F });
  });

  test("protected tags, foreign tags and ceilings still apply to owned resources", async () => {
    start({ DO_MCP_PROTECTED_TAGS: "keep", DO_MCP_MAX_VOLUME_GB: "10", DO_MCP_ALLOWED_SIZES: "s-1vcpu-1gb" });
    await refused("create_droplet", { ...DROPLET, tags: ["prod"] });
    await refused("create_droplet", { ...DROPLET, size: "gpu-h100x8-640gb" });
    await allowed("create_droplet", DROPLET);
    overrides["GET /v2/droplets/1"] = { json: { droplet: { id: 1, name: "x", tags: ["keep"] } } };
    await refused("delete_droplet", { id: 1 }, /protected by the tag/);
  });

  describe("buckets", () => {
    test("a new bucket is owned, in its own region only", async () => {
      overrides["GET /fresh"] = { status: 404, text: "<Error><Code>NoSuchBucket</Code></Error>" };
      await allowed("create_bucket", { bucket: "fresh" });
      start();
      await allowed("put_object", { bucket: "fresh", key: "a", content: "x" });
      await refused("put_object", { bucket: "fresh", key: "a", content: "x", region: "ams3" });
      await refused("put_object", { bucket: "other", key: "a", content: "x" });
      await allowed("delete_bucket", { bucket: "fresh" });
      await refused("put_object", { bucket: "fresh", key: "a", content: "x" });
    });
    test("\"creating\" a bucket that exists can't take it over, though S3 would answer 200", async () => {
      overrides["GET /production"] = { text: "<ListBucketResult></ListBucketResult>" };
      await refused("create_bucket", { bucket: "production" }, /already exists/);
      overrides["GET /production"] = { status: 403, text: "<Error><Code>AccessDenied</Code></Error>" };
      await refused("create_bucket", { bucket: "production" }, /403/);
      await refused("delete_object", { bucket: "production", key: "a" });
    });
  });

  test("tags and prefixes still work alongside a namespace", async () => {
    start({ DO_MCP_MUTATION_TAGS: "ai-managed" });
    overrides["GET /v2/droplets/5"] = { json: { droplet: { id: 5, name: "x", tags: ["ai-managed"] } } };
    await allowed("reboot_droplet", { id: 5 });
  });

  test("read-only mode still wins", async () => {
    await allowed("create_droplet", DROPLET);
    start({ DO_MCP_READ_ONLY: "true" });
    await refused("delete_droplet", { id: 1 }, /read-only mode/);
    assert.deepEqual(await owned(), ["droplet 1"]);
  });

  test("a creation that can't be recorded says so, instead of inviting a second one", async () => {
    overrides["POST /v2/droplets"] = { status: 202, json: {} };
    assert.match(text(await t.call("create_droplet", DROPLET)), /was created, but the response had no ID/);
    t.restore();
    writeFileSync(join(dir, "file"), "");
    t = setup(router, { DO_MCP_NAMESPACE: "blue", DO_MCP_STATE_DIR: join(dir, "file") }); // can't be a directory
    overrides = {};
    assert.match(text(await t.call("create_volume", { name: "v", region: "nyc3", size_gigabytes: 1 })), /was created, but recording.*Don't create it again/);
  });
});

describe("the record", () => {
  test("is private, and a line cut short by a crash neither grants anything nor swallows the next one", () => {
    const file = join(dir, "blue.jsonl");
    new Ownership("blue", dir).add("droplet", 1);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    appendFileSync(file, '\n{"op":"own","kind":"droplet","id":"2"');
    const o = new Ownership("blue", dir);
    assert.equal(o.has("droplet", 2), false);
    o.add("droplet", 3);
    assert.deepEqual(o.list().map(e => e.id), ["1", "3"]);
    for (const junk of ["null", "7", "[]", "{}"]) appendFileSync(file, `\n${junk}\n`);
    assert.equal(o.list().length, 2);
  });

  test("several processes can write to one namespace at once, and each sees the others' entries", async () => {
    const script = `import("./src/ownership.ts").then(({ Ownership }) => { const o = new Ownership("blue", ${JSON.stringify(dir)}); for (let i = 0; i < 100; i++) o.add("droplet", process.argv[1] + i); });`;
    const seen = new Ownership("blue", dir);
    await Promise.all(["1", "2", "3", "4"].map(n => new Promise(done => spawn("node", ["--import", "tsx", "-e", script, n], { stdio: "inherit" }).on("close", done))));
    assert.equal(readFileSync(join(dir, "blue.jsonl"), "utf8").split("\n").filter(Boolean).length, 400);
    assert.ok(seen.has("droplet", "499"));
  });

  test("namespace and state directory are checked at startup", () => {
    for (const bad of ["../x", "a/b", "Blue", ".hidden", "a".repeat(64), "a b"]) assert.throws(() => loadConfig({ DO_MCP_NAMESPACE: bad }), /DO_MCP_NAMESPACE/, bad);
    assert.throws(() => loadConfig({ DO_MCP_NAMESPACE: "a", DO_MCP_STATE_DIR: "~/x" }), /absolute path/);
    assert.equal(loadConfig({ DO_MCP_NAMESPACE: "a", XDG_STATE_HOME: "/state" }).stateDir, "/state/mcp-digitalocean");
    assert.throws(() => loadConfig({}), /DO_MCP_NAMESPACE/);
  });

  const cli = (args: string[], env: Record<string, string>) =>
    new Promise<{ code: number | null; stderr: string }>(resolve => {
      const p = spawn("node", ["--import", "tsx", "src/index.ts", ...args], { env: { ...(process.env as Record<string, string>), DO_MCP_API_TOKEN: "tok", DO_MCP_STATE_DIR: dir, ...env } });
      let stderr = "";
      p.stderr.on("data", d => (stderr += d));
      p.on("close", code => resolve({ code, stderr }));
      p.stdin.end();
    });
  test("--namespace selects one, wins over the variable, and is enough on its own", async () => {
    const [picked, empty, unwritable] = await Promise.all([
      cli(["--namespace", "green"], { DO_MCP_NAMESPACE: "blue" }),
      cli(["--namespace", ""], { DO_MCP_NAMESPACE: "blue" }),
      cli(["--namespace", "green"], { DO_MCP_STATE_DIR: "/dev/null/x" }),
    ]);
    assert.equal(picked.code, 0, picked.stderr);
    assert.match(picked.stderr, /namespace green/);
    assert.equal(empty.code, 1);
    assert.equal(unwritable.code, 1);
  });
});
