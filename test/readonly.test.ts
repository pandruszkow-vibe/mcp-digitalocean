import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setup, text, allTools } from "./helpers.js";
import { toolsFor } from "../src/tools/index.js";
import { loadConfig, relaxedBool } from "../src/config.js";

let t: ReturnType<typeof setup> | undefined;
afterEach(() => t?.restore());

const READS = allTools.filter(x => /^(list|get)_/.test(x.name)).map(x => x.name);
const WRITES = allTools.filter(x => !/^(list|get)_/.test(x.name)).map(x => x.name);

describe("tool annotations and filtering", () => {
  test("32 reads and 41 writes, and readOnlyHint matches the name", () => {
    assert.equal(READS.length, 32);
    assert.equal(WRITES.length, 41);
    for (const tool of allTools) assert.equal(tool.annotations?.readOnlyHint, READS.includes(tool.name), tool.name);
  });
  test("read-only lists exactly the reads; normal mode lists everything", () => {
    assert.deepEqual(toolsFor(true).map(x => x.name).sort(), [...READS].sort());
    assert.equal(toolsFor(false).length, 73);
  });
});

describe("read-only mode refuses every write tool before anything happens", () => {
  const goodRouter = (m: string, p: string) => {
    if (m === "GET" && /^\/v2\/(droplets|volumes|firewalls|snapshots)\//.test(p)) return { json: { droplet: { tags: ["ai-managed"] }, volume: { tags: ["ai-managed"] }, firewall: { tags: ["ai-managed"], droplet_ids: [] }, snapshot: { tags: ["ai-managed"] } } };
    return { status: 204 };
  };
  const UUID = "11111111-2222-3333-4444-555555555555";
  const validArgs: Record<string, unknown> = {
    create_droplet: { name: "x", region: "nyc3", size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64", tags: ["ai-managed"] },
    delete_droplet: { id: 1 }, reboot_droplet: { id: 1 }, power_on_droplet: { id: 1 }, power_off_droplet: { id: 1 }, shutdown_droplet: { id: 1 },
    create_volume: { name: "v", region: "nyc3", size_gigabytes: 1, tags: ["ai-managed"] },
    delete_volume: { id: UUID }, attach_volume: { id: UUID, droplet_id: 1 }, detach_volume: { id: UUID, droplet_id: 1 },
    delete_snapshot: { id: UUID },
    create_firewall: { name: "fw", inbound_rules: [{ protocol: "tcp", ports: "22", sources: { addresses: ["1.2.3.4"] } }], tags: ["ai-managed"] },
    delete_firewall: { id: UUID },
    add_firewall_rules: { id: UUID, inbound_rules: [{ protocol: "tcp", ports: "443", sources: { addresses: ["0.0.0.0/0"] } }] },
    remove_firewall_rules: { id: UUID, inbound_rules: [{ protocol: "tcp", ports: "443", sources: { addresses: ["0.0.0.0/0"] } }] },
    add_firewall_targets: { id: UUID, tags: ["ai-managed"] },
    remove_firewall_targets: { id: UUID, tags: ["ai-managed"] },
    snapshot_volume: { id: UUID, name: "snap", tags: ["ai-managed"] },
    snapshot_droplet: { id: 1, name: "snap" }, // no prefixes configured here, so this one is refused by policy, not by read-only mode
    rebuild_droplet: { id: 1, image: "ubuntu-24-04-x64" },
    resize_droplet: { id: 1, size: "s-1vcpu-1gb" }, // the mock Droplet isn't powered off, so this is refused by the tool, not by read-only mode
    resize_volume: { id: UUID, size_gigabytes: 10 },
    add_tags: { resource_type: "snapshot", id: UUID, tags: ["ai-managed"] },
    remove_tags: { resource_type: "droplet", id: 1, tags: ["ai-managed"] }, // its only permitted tag: refused by policy
    power_cycle_droplet: { id: 1 }, enable_droplet_ipv6: { id: 1 }, set_droplet_backups: { id: 1, enabled: true }, rename_droplet: { id: 1, name: "y" },
    rename_snapshot: { id: UUID, name: "y" }, copy_snapshot_to_region: { id: UUID, region: "ams3" }, rename_firewall: { id: UUID, name: "y" },
    presign_download: { bucket: "data", key: "a.txt" }, copy_object: { bucket: "data", key: "a.txt", to_key: "b.txt" },
    create_domain_record: { domain: "example.com", type: "A", name: "www", data: "203.0.113.1" }, // no DNS domains configured here: refused by policy
    update_domain_record: { domain: "example.com", record_id: 1, ttl: 300 },
    delete_domain_record: { domain: "example.com", record_id: 1 },
    put_object: { bucket: "data", key: "a.txt", content: "hi" }, // no Spaces configured here: refused by the tool
    delete_object: { bucket: "data", key: "a.txt" },
    presign_upload: { bucket: "data", key: "a.txt", content_length: 2 },
    create_bucket: { bucket: "data" },
    delete_bucket: { bucket: "data" },
  };
  test("every write tool has arguments in this table, so the next test really exercises it", () => {
    assert.deepEqual(Object.keys(validArgs).sort(), [...WRITES].sort());
  });
  for (const tool of WRITES) {
    test(`${tool}`, async () => {
      t = setup(goodRouter, { DO_MCP_READ_ONLY: "true" });
      for (const args of [validArgs[tool], {}, { bogus: 1 }]) {
        const r = await t.call(tool, args);
        assert.equal(r.isError, true);
        assert.match(text(r), /not available in read-only mode/);
      }
      assert.equal(t.calls.length, 0, "no request of any kind may be sent");
    });
  }
  test("the same calls DO run when read-only is off (so the refusals above are the mode, not bad arguments)", async () => {
    t = setup(goodRouter);
    for (const tool of WRITES) assert.doesNotMatch(text(await t.call(tool, validArgs[tool])), /read-only mode/, tool);
    assert.ok(t.mutations().length >= 10);
  });
  test("reads still work", async () => {
    t = setup(() => ({ json: { droplets: [] } }), { DO_MCP_READ_ONLY: "1" });
    assert.equal((await t.call("list_droplets", {})).isError, undefined);
    assert.equal(t.calls.length, 1);
  });
});

describe("config", () => {
  test("DO_MCP_READ_ONLY: anything except empty/false/0/no/off/n/f is on, so typos fail towards read-only", () => {
    for (const on of ["true", "TRUE", "1", "yes", "on", "y", "t", "enabled", "tru", "2", " x "]) assert.equal(relaxedBool(on), true, on);
    for (const off of ["", " ", "false", "FALSE", " False ", "0", "no", "off", "n", "f"]) assert.equal(relaxedBool(off), false, JSON.stringify(off));
    assert.equal(relaxedBool(undefined), false);
  });
  test("DO_MCP_MUTATION_TAGS is only optional in read-only mode", () => {
    assert.throws(() => loadConfig({}), /DO_MCP_MUTATION_TAGS/);
    assert.deepEqual(loadConfig({ DO_MCP_READ_ONLY: "true" }).mutationAllowedTags, []);
    assert.equal(loadConfig({ DO_MCP_READ_ONLY: "true" }).readOnly, true);
    assert.equal(loadConfig({ DO_MCP_MUTATION_TAGS: "a" }).readOnly, false);
    assert.throws(() => loadConfig({ DO_MCP_READ_ONLY: "true", DO_MCP_MUTATION_TAGS: "bad tag" }), /invalid tag/);
  });
});

// The real thing: spawn the CLI exactly as an MCP client would, over stdio.
describe("CLI over stdio", () => {
  const env = (extra: Record<string, string> = {}) => ({ ...(process.env as Record<string, string>), DO_MCP_API_TOKEN: "tok", DO_MCP_MUTATION_TAGS: "ai-managed", ...extra });
  async function listTools(args: string[], extra: Record<string, string> = {}) {
    const transport = new StdioClientTransport({ command: "node", args: ["--import", "tsx", "src/index.ts", ...args], env: env(extra), stderr: "pipe" });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    const call = await client.callTool({ name: "create_droplet", arguments: { name: "x" } });
    await client.close();
    return { tools, call: call as { isError?: boolean; content: Array<{ text: string }> } };
  }
  test("default is read/write", async () => {
    const { tools, call } = await listTools([]);
    assert.equal(tools.length, 73);
    assert.match(call.content[0]!.text, /Invalid arguments/); // reached validation, i.e. the tool exists
  });
  test("--read-only hides the write tools and refuses calls to them", async () => {
    const { tools, call } = await listTools(["--read-only"]);
    assert.deepEqual(tools.map(x => x.name).sort(), [...READS].sort());
    assert.ok(tools.every(x => x.annotations?.readOnlyHint === true));
    assert.equal(call.isError, true);
    assert.match(call.content[0]!.text, /not available in read-only mode/);
  });
  test("DO_MCP_READ_ONLY=true is the same as --read-only, and needs no DO_MCP_MUTATION_TAGS", async () => {
    const { tools } = await listTools([], { DO_MCP_READ_ONLY: "true", DO_MCP_MUTATION_TAGS: "" });
    assert.equal(tools.length, 32);
  });
  test("--read-only wins over DO_MCP_READ_ONLY=false", async () => {
    assert.equal((await listTools(["--read-only"], { DO_MCP_READ_ONLY: "false" })).tools.length, 32);
  });
  const run = (args: string[], extra: Record<string, string> = {}) =>
    new Promise<{ code: number | null; stderr: string }>(resolve => {
      const p = spawn("node", ["--import", "tsx", "src/index.ts", ...args], { env: env(extra), stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      p.stderr.on("data", d => (stderr += d));
      p.on("close", code => resolve({ code, stderr }));
      setTimeout(() => p.kill(), 15_000);
    });
  test("unknown arguments are an error, not silently ignored", async () => {
    const r = await run(["--readonly"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Usage: mcp-digitalocean/);
  });
  test("--help prints usage and exits 0", async () => {
    const r = await run(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /--read-only/);
  });
  test("missing token fails fast with a clear message", async () => {
    const r = await run([], { DO_MCP_API_TOKEN: "" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /DO_MCP_API_TOKEN is required/);
  });
});
