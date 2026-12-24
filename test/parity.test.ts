// Things DigitalOcean's web console does or warns about, which an agent should get from the tools as well.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { AwsV4Signer } from "aws4fetch";
import { setup, text, type Reply } from "./helpers.js";

const U = "11111111-1111-4111-8111-111111111111", FW = "33333333-3333-4333-8333-333333333333";
const ANY = ["0.0.0.0/0", "::/0"];
const SSH = { protocol: "tcp", ports: "22", sources: { addresses: ANY } };
const OUT = { protocol: "udp", ports: "53", destinations: { addresses: ANY } };

/** Droplet 1 is tagged, 2 is only mcp- by name, 3 is someone else's. Snapshot 10 is of Droplet 3 but tagged; U is a tagged volume or volume snapshot. */
let over: Record<string, Reply> = {};
let t: ReturnType<typeof setup>;
const start = (env: Record<string, string> = {}) =>
  (t = setup(
    (m, p) => {
      const q = p.split("?")[0]!;
      const o = over[`${m} ${q}`];
      if (o) return o;
      if (m === "DELETE") return { status: 204 };
      if (m !== "GET") return { status: 201, json: { done: true } };
      const [, , kind, id, more] = q.split("/");
      if (more) return undefined;
      const tagged = { name: "x", tags: ["ai-managed"], status: "off", features: [], region: { slug: "nyc3" } };
      if (kind === "droplets") return { json: { droplet: { 1: tagged, 2: { ...tagged, name: "mcp-two", tags: ["ai-managed"] }, 3: { ...tagged, tags: ["prod"] } }[id!] } };
      if (kind === "volumes") return { json: { volume: tagged } };
      if (kind === "snapshots") return { json: { snapshot: { ...tagged, resource_type: id === "10" ? "droplet" : "volume", resource_id: id === "10" ? "3" : U.replace("1", "2") } } };
      return undefined;
    },
    { DO_MCP_MUTATION_NAME_PREFIXES: "mcp-", DO_MCP_SPACES_KEY: "k", DO_MCP_SPACES_SECRET: "s", DO_MCP_SPACES_REGION: "nyc3", ...env },
  ));
afterEach(() => {
  t.restore();
  over = {};
});
const ok = async (tool: string, args: unknown) => {
  const r = await t.call(tool, args);
  assert.equal(r.isError, undefined, `${tool}: ${text(r)}`);
  return JSON.parse(text(r));
};
const refused = async (tool: string, args: unknown, why: RegExp) => {
  const n = t.mutations().length;
  assert.match(text(await t.call(tool, args)), why, tool);
  assert.equal(t.mutations().length, n, `${tool} must send nothing`);
};
const last = () => {
  const c = t.mutations().at(-1)!;
  return [`${c.method} ${c.path}`, c.body];
};

describe("firewalls", () => {
  test("creating one that would cut off all outbound traffic has to be deliberate", async () => {
    start();
    await refused("create_firewall", { name: "mcp-f", inbound_rules: [SSH] }, /couldn't reach anything/);
    await refused("create_firewall", { name: "mcp-f", inbound_rules: [SSH], outbound_rules: [{ ...OUT, action: "deny" }] }, /couldn't reach anything/);
    await ok("create_firewall", { name: "mcp-f", inbound_rules: [SSH], outbound_rules: [OUT] });
    await ok("create_firewall", { name: "mcp-f", inbound_rules: [SSH], block_outbound: true });
    assert.deepEqual(last(), ["POST /v2/firewalls", { name: "mcp-f", inbound_rules: [SSH] }]); // our own flag isn't sent
  });

  test("renaming sends everything else back unchanged, including what our own schema doesn't know", async () => {
    start();
    const lb = { protocol: "tcp", ports: "80", sources: { load_balancer_uids: ["lb"] } };
    const fw = { id: FW, name: "web", inbound_rules: [lb], outbound_rules: [OUT], droplet_ids: [1], tags: ["ai-managed"], status: "succeeded" };
    over[`GET /v2/firewalls/${FW}`] = { json: { firewall: fw } };
    await ok("rename_firewall", { id: FW, name: "web2" });
    assert.deepEqual(last(), [`PUT /v2/firewalls/${FW}`, { name: "web2", inbound_rules: [lb], outbound_rules: [OUT], droplet_ids: [1], tags: ["ai-managed"] }]);
    over[`GET /v2/firewalls/${FW}`] = { json: { firewall: { ...fw, droplet_ids: [3] } } };
    await refused("rename_firewall", { id: FW, name: "web2" }, /Droplet 3 has no permitted tags/);
    over[`GET /v2/firewalls/${FW}`] = { json: { firewall: { ...fw, name: "mcp-f", droplet_ids: [], tags: [] } } };
    await refused("rename_firewall", { id: FW, name: "web2" }, /after this change selects no Droplets/);
    over[`GET /v2/firewalls/${FW}`] = { json: { firewall: { ...fw, inbound_rules: "?" } } };
    await refused("rename_firewall", { id: FW, name: "web2" }, /Unexpected API response/);
  });
});

describe("Droplets", () => {
  test("deleting one lists what stays behind and is still billed", async () => {
    start();
    const volumes = [{ id: U, name: "data", cost: "10.00" }];
    over["GET /v2/droplets/1/destroy_with_associated_resources"] = { json: { volumes, snapshots: [], volume_snapshots: [], reserved_ips: [], floating_ips: [] } };
    const r = await ok("delete_droplet", { id: 1 });
    assert.deepEqual(r.left_behind, { volumes });
    assert.match(r.note, /still billed/);
    over["GET /v2/droplets/1/destroy_with_associated_resources"] = { json: { volumes: [], snapshots: [] } };
    assert.deepEqual(await ok("delete_droplet", { id: 1 }), { deleted: true, id: 1, left_behind: {} });
    over["GET /v2/droplets/1/destroy_with_associated_resources"] = { status: 403, json: {} };
    assert.match((await ok("delete_droplet", { id: 1 })).note, /Couldn't determine/);
  });

  test("a rename must leave the Droplet permitted", async () => {
    start({ DO_MCP_MUTATION_TAGS: "" });
    await refused("rename_droplet", { id: 2, name: "two" }, /after this change has no permitted tags/);
    await ok("rename_droplet", { id: 2, name: "mcp-deux" });
    assert.deepEqual(last(), ["POST /v2/droplets/2/actions", { type: "rename", name: "mcp-deux" }]);
    await refused("rename_droplet", { id: 3, name: "mcp-mine" }, /Droplet 3 has no permitted tags/); // can't name its way in
  });

  test("power cycle and IPv6", async () => {
    start();
    await ok("power_cycle_droplet", { id: 1 });
    assert.deepEqual(last()[1], { type: "power_cycle" });
    await ok("enable_droplet_ipv6", { id: 1 });
    assert.deepEqual(last()[1], { type: "enable_ipv6" });
    over["GET /v2/droplets/1"] = { json: { droplet: { tags: ["ai-managed"], status: "active" } } };
    await refused("enable_droplet_ipv6", { id: 1 }, /must be off/);
    await refused("power_cycle_droplet", { id: 3 }, /Mutation rejected/);
  });

  test("backups: on, off, and a new schedule when already on", async () => {
    start();
    const plan = { plan: "weekly", weekday: "SUN", hour: 4 };
    await ok("set_droplet_backups", { id: 1, enabled: true });
    assert.deepEqual(last()[1], { type: "enable_backups" });
    await ok("set_droplet_backups", { id: 1, enabled: true, ...plan });
    assert.deepEqual(last()[1], { type: "enable_backups", backup_policy: plan });
    await ok("set_droplet_backups", { id: 1, enabled: false });
    assert.deepEqual(last()[1], { type: "disable_backups" });
    over["GET /v2/droplets/1"] = { json: { droplet: { tags: ["ai-managed"], features: ["backups"] } } };
    await ok("set_droplet_backups", { id: 1, enabled: true, plan: "daily", hour: 0 });
    assert.deepEqual(last()[1], { type: "change_backup_policy", backup_policy: { plan: "daily", hour: 0 } });
    const n = t.mutations().length;
    assert.match((await ok("set_droplet_backups", { id: 1, enabled: true })).note, /already on/);
    assert.equal(t.mutations().length, n);
    for (const bad of [{ enabled: false, plan: "daily" }, { enabled: false, hour: 0 }, { enabled: true, hour: 0 }, { enabled: true, plan: "daily", weekday: "SUN" }]) await refused("set_droplet_backups", { id: 1, ...bad }, /Invalid arguments/);
  });

  test("the lists that belong to one Droplet are plain reads", async () => {
    start();
    for (const what of ["actions", "backups", "firewalls"]) {
      over[`GET /v2/droplets/3/${what}`] = { json: { [what]: [] } };
      await ok(`list_droplet_${what}`, { id: 3, page: 2 });
      assert.equal(t.calls.at(-1)!.path, `/v2/droplets/3/${what}?page=2&per_page=50`);
    }
  });
});

describe("tags", () => {
  const TWO = { DO_MCP_MUTATION_TAGS: "ai-managed,sandbox", DO_MCP_MUTATION_NAME_PREFIXES: "", DO_MCP_PROTECTED_TAGS: "keep" };
  test("each kind of resource is named as the tags API wants it", async () => {
    start(TWO);
    for (const [resource_type, id, api] of [["droplet", 1, "droplet"], ["droplet", "1", "droplet"], ["volume", U, "volume"], ["snapshot", "10", "image"], ["snapshot", U, "volume_snapshot"]] as const) {
      await ok("add_tags", { resource_type, id, tags: ["sandbox"] });
      assert.deepEqual(last(), ["POST /v2/tags/sandbox/resources", { resources: [{ resource_id: String(id), resource_type: api }] }]);
    }
    await refused("add_tags", { resource_type: "volume", id: 1, tags: ["sandbox"] }, /UUID/);
    await refused("add_tags", { resource_type: "droplet", id: U, tags: ["sandbox"] }, /number/);
  });
  test("only permitted tags, only on permitted resources, and never the last thing that permits it", async () => {
    start(TWO);
    await refused("add_tags", { resource_type: "droplet", id: 1, tags: ["prod"] }, /not permitted: \[prod\]/);
    await refused("add_tags", { resource_type: "droplet", id: 3, tags: ["sandbox"] }, /Droplet 3 has no permitted tags/);
    await refused("remove_tags", { resource_type: "droplet", id: 1, tags: ["keep"] }, /not permitted: \[keep\]/);
    for (const [resource_type, id] of [["droplet", 1], ["volume", U], ["snapshot", "10"]]) await refused("remove_tags", { resource_type, id, tags: ["ai-managed"] }, /after this change|Droplet 3/);
    over["GET /v2/droplets/1"] = { json: { droplet: { tags: ["ai-managed", "sandbox"] } } };
    await ok("remove_tags", { resource_type: "droplet", id: 1, tags: ["ai-managed"] });
    assert.deepEqual(last(), ["DELETE /v2/tags/ai-managed/resources", { resources: [{ resource_id: "1", resource_type: "droplet" }] }]);
    over["GET /v2/droplets/1"] = { json: { droplet: { tags: ["ai-managed", "sandbox", "keep"] } } };
    await refused("remove_tags", { resource_type: "droplet", id: 1, tags: ["ai-managed"] }, /protected/);
  });
});

test("snapshots: rename and copy to a region, for Droplet snapshots only", async () => {
  start();
  await ok("rename_snapshot", { id: "10", name: "golden" });
  assert.deepEqual(last(), ["PUT /v2/images/10", { name: "golden" }]);
  await ok("copy_snapshot_to_region", { id: "10", region: "ams3" });
  assert.deepEqual(last(), ["POST /v2/images/10/actions", { type: "transfer", region: "ams3" }]);
  await refused("rename_snapshot", { id: U, name: "golden" }, /isn't a Droplet snapshot/);
  await refused("copy_snapshot_to_region", { id: U, region: "ams3" }, /isn't a Droplet snapshot/);
  over["GET /v2/snapshots/10"] = { json: { snapshot: { name: "mcp-s", tags: [], resource_type: "droplet", resource_id: "3" } } };
  await refused("rename_snapshot", { id: "10", name: "golden" }, /after this change/);
});

describe("Spaces", () => {
  test("a download link needs a permitted bucket, because it hands the object to others", async () => {
    start();
    await refused("presign_download", { bucket: "prod", key: "db.sql" }, /not permitted/);
    await refused("presign_download", { bucket: "mcp-b", key: "a", expires_in: 604_801 }, /Invalid arguments/);
    const r = await ok("presign_download", { bucket: "mcp-b", key: "a b.txt", expires_in: 60 });
    const u = new URL(r.url);
    assert.equal(u.origin + u.pathname, "https://nyc3.digitaloceanspaces.com/mcp-b/a%20b.txt");
    assert.equal(u.searchParams.get("X-Amz-Expires"), "60");
    assert.equal(u.searchParams.get("X-Amz-SignedHeaders"), "host"); // a browser must be able to open it
    assert.equal(t.calls.length, 0);
  });
  test("the signer reproduces AWS's published presigned GET example", async () => {
    const { url } = await new AwsV4Signer({ method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Expires=86400", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", service: "s3", region: "us-east-1", datetime: "20130524T000000Z", signQuery: true }).sign();
    assert.equal(url.searchParams.get("X-Amz-Signature"), "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  const COPIED = { text: '<CopyObjectResult><ETag>"abc"</ETag></CopyObjectResult>' };
  test("copy and move: both buckets permitted, and the copy stays private", async () => {
    start();
    over["PUT /mcp-b/new.txt"] = COPIED;
    await ok("copy_object", { bucket: "mcp-a", key: "old é.txt", to_bucket: "mcp-b", to_key: "new.txt" });
    const h = new Headers(t.mutations()[0]!.init.headers);
    assert.equal(h.get("x-amz-copy-source"), "/mcp-a/old%20%C3%A9.txt");
    assert.equal(h.get("x-amz-acl"), "private");
    assert.equal(t.mutations().length, 1);
    await ok("copy_object", { bucket: "mcp-b", key: "old.txt", to_key: "new.txt", move: true });
    assert.equal(last()[0], "DELETE /mcp-b/old.txt");
    await refused("copy_object", { bucket: "prod", key: "a", to_bucket: "mcp-b", to_key: "a" }, /bucket prod is not permitted/);
    await refused("copy_object", { bucket: "mcp-b", key: "a", to_bucket: "prod", to_key: "a" }, /bucket prod is not permitted/);
    await refused("copy_object", { bucket: "mcp-b", key: "a", to_key: "a", move: true }, /same object/);
  });
  test("a move never deletes the original unless the copy is confirmed", async () => {
    start();
    for (const body of ["<Error><Code>InternalError</Code></Error>", ""]) {
      over["PUT /mcp-b/new.txt"] = { status: 200, text: body };
      assert.match(text(await t.call("copy_object", { bucket: "mcp-b", key: "old.txt", to_key: "new.txt", move: true })), /didn't confirm the copy/);
    }
    assert.ok(t.mutations().every(c => c.method !== "DELETE"));
    over["PUT /mcp-b/new.txt"] = COPIED;
    over["DELETE /mcp-b/old.txt"] = { status: 403, text: "" };
    assert.match(text(await t.call("copy_object", { bucket: "mcp-b", key: "old.txt", to_key: "new.txt", move: true })), /was copied, but deleting the original then failed/);
  });
});
