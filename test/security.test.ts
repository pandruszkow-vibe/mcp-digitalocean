import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setup, text, allTools, TAGGED, PROD, type Router } from "./helpers.js";
import { path, DoApi } from "../src/do-api.js";
import { loadConfig, parseToken } from "../src/config.js";

const UUID = "11111111-2222-3333-4444-555555555555";
const UUID2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
let t: ReturnType<typeof setup> | undefined;
afterEach(() => t?.restore());

const droplets = (m: Record<number, string[] | null>): Router => (method, p) => {
  const id = /^\/v2\/droplets\/(\d+)$/.exec(p)?.[1];
  if (method === "GET" && id && Number(id) in m) return { json: { droplet: { id: Number(id), tags: m[Number(id)] } } };
  if (method === "POST" && p.endsWith("/actions")) return { status: 201, json: { action: { id: 1 } } };
  if (method === "DELETE") return { status: 204 };
  if (method === "POST") return { status: 202, json: { ok: true } };
};

describe("H1: path injection is impossible", () => {
  const attacks: Array<[string, unknown]> = [
    ["get_droplet", { id: "../kubernetes/clusters/x/credentials" }],
    ["get_droplet", { id: "1/../../account" }],
    ["get_volume", { id: "../databases/metrics/credentials" }],
    ["get_firewall", { id: `${UUID}?x=1` }],
    ["get_project", { id: "../databases/db/users" }],
    ["get_domain", { name: "../../v2/account" }],
    ["get_domain", { name: "example.com/../../account" }],
    ["list_domain_records", { domain: "example.com#" }],
    ["get_domain_record", { domain: "example.com", record_id: "1/../2" }],
    ["get_ssh_key", { id: "../../databases/metrics/credentials" }],
    ["get_reserved_ip", { ip: "1.2.3.4/../../account" }],
    ["get_snapshot", { id: "../account" }],
    ["delete_droplet", { id: "1/../2" }],
    ["attach_volume", { id: "x/../y", droplet_id: 1 }],
  ];
  for (const [tool, args] of attacks) {
    test(`${tool} ${JSON.stringify(args)} is rejected before any request`, async () => {
      t = setup(() => ({ json: {} }));
      const r = await t.call(tool, args);
      assert.equal(r.isError, true);
      assert.match(text(r), /Invalid arguments/);
      assert.equal(t.calls.length, 0);
    });
  }

  test("path`` encodes every value as exactly one segment", () => {
    assert.equal(path`/a/${"x/y"}/b`, "/a/x%2Fy/b");
    assert.equal(path`/a/${"q?x#y"}`, "/a/q%3Fx%23y");
    assert.equal(path`/reserved_ips/${"2001:db8::1"}`, "/reserved_ips/2001:db8::1");
    assert.throws(() => path`/a/${".."}`);
    assert.throws(() => path`/a/${""}`);
  });

  test("DoApi refuses any path that the URL parser would normalise", async () => {
    t = setup(() => ({ json: {} }));
    const api = new DoApi("tok");
    for (const bad of ["/droplets/../account", "/droplets/%2e%2e/account", "/droplets/1?x=1", "/droplets/1#f", "/a/./b"]) {
      await assert.rejects(api.get(bad), /non-canonical/, bad);
    }
    assert.equal(t.calls.length, 0);
  });

  test("valid identifiers still work and hit the right URL", async () => {
    t = setup(() => ({ json: { ok: true } }));
    await t.call("get_droplet", { id: 123 });
    await t.call("get_domain", { name: "example.com" });
    await t.call("get_ssh_key", { id: "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99" });
    await t.call("get_reserved_ip", { ip: "2001:db8::1" });
    await t.call("get_project", { id: "default" });
    assert.deepEqual(t.calls.map(c => c.path), [
      "/v2/droplets/123",
      "/v2/domains/example.com",
      "/v2/account/keys/aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
      "/v2/reserved_ips/2001:db8::1",
      "/v2/projects/default",
    ]);
  });
});

describe("M3: strict input validation", () => {
  test("unknown fields are rejected (mass assignment)", async () => {
    t = setup(droplets({}));
    for (const extra of [{ volumes: ["v"] }, { vpc_uuid: UUID }, { bogus_field: true }, { private_networking: true }]) {
      const r = await t.call("create_droplet", { name: "x", region: "nyc3", size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64", tags: TAGGED, ...extra });
      assert.equal(r.isError, true);
      assert.match(text(r), /Invalid arguments/);
    }
    assert.equal(t.calls.length, 0);
  });
  test("wrong types are rejected with a clean message, not a TypeError", async () => {
    t = setup(droplets({}));
    const r1 = await t.call("create_droplet", { name: 5, region: { x: 1 }, size: null, image: [], tags: "ai-managed" });
    assert.match(text(r1), /Invalid arguments/);
    assert.doesNotMatch(text(r1), /TypeError/);
    assert.match(text(await t.call("list_droplets", { per_page: 100000 })), /Invalid arguments/);
    assert.match(text(await t.call("list_droplets", { page: "1" })), /Invalid arguments/);
    assert.equal(t.calls.length, 0);
  });
  test("pagination defaults are applied", async () => {
    t = setup(() => ({ json: { droplets: [] } }));
    await t.call("list_droplets", {});
    assert.equal(t.calls[0]!.path, "/v2/droplets?page=1&per_page=50");
  });
  test("tools advertise strict JSON Schemas", () => {
    for (const tool of allTools) {
      assert.equal(tool.inputSchema.type, "object", tool.name);
      assert.equal((tool.inputSchema as Record<string, unknown>).additionalProperties, false, tool.name);
      assert.equal((tool.inputSchema as Record<string, unknown>).$schema, undefined, tool.name);
    }
  });
  test("unknown tool", async () => {
    t = setup(() => ({}));
    const r = await t.call("toString", {});
    assert.equal(r.isError, true);
    assert.match(text(r), /Unknown tool/);
  });
  test("removed modules are really gone", () => {
    const names = allTools.map(x => x.name).join(" ");
    for (const gone of ["database", "kubernetes", "load_balancer", "vpc"]) assert.ok(!names.includes(gone), gone);
  });
});

describe("H3: create gate", () => {
  const base = { name: "x", region: "nyc3", size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64" };

  test("a permitted tag plus a foreign tag is refused", async () => {
    t = setup(droplets({}));
    const r = await t.call("create_droplet", { ...base, tags: ["ai-managed", "prod-web"] });
    assert.equal(r.isError, true);
    assert.match(text(r), /prod-web/);
    assert.equal(t.mutations().length, 0);
  });
  test("only foreign tags / no tags refused", async () => {
    t = setup(droplets({}));
    assert.equal((await t.call("create_droplet", { ...base, tags: ["prod"] })).isError, true);
    assert.equal((await t.call("create_droplet", { ...base, tags: [] })).isError, true);
    assert.equal(t.calls.length, 0);
  });
  test("permitted create sends an explicit body only", async () => {
    t = setup(droplets({}));
    const r = await t.call("create_droplet", { ...base, tags: ["ai-managed", "sandbox"], ssh_keys: [123], monitoring: true });
    assert.equal(r.isError, undefined);
    assert.deepEqual(t.calls.at(-1)!.body, { ...base, tags: ["ai-managed", "sandbox"], ssh_keys: [123], monitoring: true });
  });
  test("VPC is pinned from config and the model cannot choose one", async () => {
    t = setup(droplets({}), { DO_MCP_VPC_UUID: UUID });
    await t.call("create_droplet", { ...base, tags: TAGGED });
    assert.equal((t.calls.at(-1)!.body as Record<string, unknown>).vpc_uuid, UUID);
    const r = await t.call("create_droplet", { ...base, tags: TAGGED, vpc_uuid: UUID2 });
    assert.match(text(r), /Invalid arguments/);
  });
  test("user_data is allowed by default and refused only with DO_MCP_ALLOW_USER_DATA=false", async () => {
    t = setup(droplets({}));
    assert.equal((await t.call("create_droplet", { ...base, tags: TAGGED, user_data: "#!/bin/sh" })).isError, undefined);
    assert.equal((t.mutations()[0]!.body as Record<string, unknown>).user_data, "#!/bin/sh");
    t.restore();
    t = setup(droplets({}), { DO_MCP_ALLOW_USER_DATA: "false" });
    const r = await t.call("create_droplet", { ...base, tags: TAGGED, user_data: "#!/bin/sh" });
    assert.match(text(r), /user_data is disabled/);
    assert.equal(t.mutations().length, 0);
  });
  test("a numeric image id must carry a permitted tag", async () => {
    const router: Router = (m, p) => {
      if (p === "/v2/images/1") return { json: { image: { tags: PROD } } };
      if (p === "/v2/images/2") return { json: { image: { tags: TAGGED } } };
      return droplets({})(m, p);
    };
    t = setup(router);
    assert.match(text(await t.call("create_droplet", { ...base, image: 1, tags: TAGGED })), /Image 1 has no permitted tags/);
    assert.equal(t.mutations().length, 0);
    assert.equal((await t.call("create_droplet", { ...base, image: 2, tags: TAGGED })).isError, undefined);
  });
  test("create_volume: snapshot_id must carry a permitted tag; foreign tags refused", async () => {
    const router: Router = (m, p) => {
      if (p === `/v2/snapshots/${UUID}`) return { json: { snapshot: { tags: PROD } } };
      if (p === `/v2/snapshots/${UUID2}`) return { json: { snapshot: { tags: TAGGED } } };
      if (m === "POST") return { status: 201, json: { volume: {} } };
    };
    t = setup(router);
    const v = { name: "vol", region: "nyc3", size_gigabytes: 10 };
    assert.equal((await t.call("create_volume", { ...v, tags: TAGGED, snapshot_id: UUID })).isError, true);
    assert.equal(t.mutations().length, 0);
    assert.equal((await t.call("create_volume", { ...v, tags: ["ai-managed", "prod"] })).isError, true);
    assert.equal((await t.call("create_volume", { ...v, tags: TAGGED, snapshot_id: UUID2 })).isError, undefined);
    assert.deepEqual(t.mutations()[0]!.body, { ...v, tags: TAGGED, snapshot_id: UUID2 });
  });
});

describe("H4: firewalls gate on what they select", () => {
  const rule = { protocol: "tcp", ports: "443", sources: { addresses: ["0.0.0.0/0"] } };
  const router: Router = (m, p) => {
    if (p === `/v2/firewalls/${UUID}`) return { json: { firewall: { tags: ["prod", "ai-managed"], droplet_ids: [] } } };
    if (p === `/v2/firewalls/${UUID2}`) return { json: { firewall: { tags: ["ai-managed"], droplet_ids: [1] } } };
    if (p === "/v2/firewalls/33333333-3333-3333-3333-333333333333") return { json: { firewall: { tags: [], droplet_ids: [] } } };
    if (p === "/v2/firewalls/44444444-4444-4444-4444-444444444444") return { json: { firewall: { tags: null, droplet_ids: null } } };
    return droplets({ 1: TAGGED, 2: PROD })(m, p);
  };
  test("create: foreign selector tag refused", async () => {
    t = setup(router);
    const r = await t.call("create_firewall", { name: "fw", inbound_rules: [rule], tags: ["ai-managed", "prod"] });
    assert.match(text(r), /prod/);
    assert.equal(t.mutations().length, 0);
  });
  test("create: untagged droplet id refused", async () => {
    t = setup(router);
    assert.equal((await t.call("create_firewall", { name: "fw", inbound_rules: [rule], droplet_ids: [1, 2] })).isError, true);
    assert.equal(t.mutations().length, 0);
  });
  test("create: no selector, or no rules, refused", async () => {
    t = setup(router);
    assert.equal((await t.call("create_firewall", { name: "fw", inbound_rules: [rule] })).isError, true);
    assert.match(text(await t.call("create_firewall", { name: "fw", tags: TAGGED })), /at least one inbound or outbound rule/);
    assert.equal(t.mutations().length, 0);
  });
  test("create: permitted selectors OK, body built explicitly", async () => {
    t = setup(router);
    const r = await t.call("create_firewall", { name: "fw", inbound_rules: [rule], tags: TAGGED, droplet_ids: [1], block_outbound: true });
    assert.equal(r.isError, undefined);
    assert.deepEqual(t.mutations()[0]!.body, { name: "fw", inbound_rules: [rule], tags: TAGGED, droplet_ids: [1] });
  });
  test("create: malformed rules rejected", async () => {
    t = setup(router);
    for (const bad of [{ protocol: "tcp", ports: "80; drop", sources: { addresses: ["0.0.0.0/0"] } }, { protocol: "tcp", sources: { addresses: ["not-an-ip"] } }, { protocol: "tcp", sources: {} }, { protocol: "tcp", sources: { addresses: ["1.1.1.1"] }, extra: 1 }]) {
      assert.match(text(await t.call("create_firewall", { name: "fw", inbound_rules: [bad], tags: TAGGED })), /Invalid arguments/);
    }
  });
  test("delete: prod firewall that also selects a permitted tag is refused", async () => {
    t = setup(router);
    assert.match(text(await t.call("delete_firewall", { id: UUID })), /prod/);
    assert.equal(t.mutations().length, 0);
  });
  test("delete: firewall whose selectors are all permitted is allowed", async () => {
    t = setup(router);
    assert.equal((await t.call("delete_firewall", { id: UUID2 })).isError, undefined);
    assert.equal(t.mutations()[0]!.path, `/v2/firewalls/${UUID2}`);
  });
  test("delete: firewall with no selectors / null selectors cannot be verified, so refused", async () => {
    t = setup(router);
    assert.match(text(await t.call("delete_firewall", { id: "33333333-3333-3333-3333-333333333333" })), /cannot be verified/);
    assert.match(text(await t.call("delete_firewall", { id: "44444444-4444-4444-4444-444444444444" })), /cannot be verified/);
    assert.equal(t.mutations().length, 0);
  });
});

describe("M2: attach/detach check both sides", () => {
  const router: Router = (m, p) => {
    if (p === `/v2/volumes/${UUID}`) return { json: { volume: { tags: TAGGED, region: { slug: "nyc3" } } } };
    if (p === `/v2/volumes/${UUID2}`) return { json: { volume: { tags: PROD, region: { slug: "nyc3" } } } };
    return droplets({ 1: TAGGED, 2: PROD })(m, p);
  };
  for (const tool of ["attach_volume", "detach_volume"]) {
    test(`${tool}: untagged droplet refused, nothing posted`, async () => {
      t = setup(router);
      assert.match(text(await t.call(tool, { id: UUID, droplet_id: 2 })), /Droplet 2 has no permitted tags/);
      assert.equal(t.mutations().length, 0);
    });
    test(`${tool}: untagged volume refused`, async () => {
      t = setup(router);
      assert.match(text(await t.call(tool, { id: UUID2, droplet_id: 1 })), /Volume/);
      assert.equal(t.mutations().length, 0);
    });
  }
  test("both permitted: region comes from the volume, and the caller cannot supply one", async () => {
    t = setup(router);
    assert.equal((await t.call("attach_volume", { id: UUID, droplet_id: 1 })).isError, undefined);
    assert.deepEqual(t.mutations()[0]!.body, { type: "attach", droplet_id: 1, region: "nyc3" });
    assert.match(text(await t.call("attach_volume", { id: UUID, droplet_id: 1, region: "ams3" })), /Invalid arguments/);
  });
});

describe("existing-resource gate", () => {
  test("delete/power actions refuse untagged and null-tag droplets; allow tagged", async () => {
    t = setup(droplets({ 1: TAGGED, 2: PROD, 3: null }));
    for (const tool of ["delete_droplet", "reboot_droplet", "power_on_droplet", "power_off_droplet", "shutdown_droplet"]) {
      assert.equal((await t.call(tool, { id: 2 })).isError, true, tool);
      assert.equal((await t.call(tool, { id: 3 })).isError, true, tool);
      assert.equal((await t.call(tool, { id: 1 })).isError, undefined, tool);
    }
    assert.ok(t.mutations().every(c => c.path.startsWith("/v2/droplets/1")));
    assert.equal(t.mutations().length, 5);
  });
  test("unexpected response shape fails closed", async () => {
    t = setup(m => (m === "GET" ? { json: { something_else: {} } } : { status: 204 }));
    assert.match(text(await t.call("delete_droplet", { id: 1 })), /Unexpected API response/);
    assert.equal(t.mutations().length, 0);
  });
  test("delete_snapshot gate (uuid and numeric ids)", async () => {
    t = setup((m, p) => {
      if (m === "GET") return { json: { snapshot: { tags: p.endsWith("/123") ? TAGGED : null } } };
      return { status: 204 };
    });
    assert.equal((await t.call("delete_snapshot", { id: UUID })).isError, true);
    assert.equal((await t.call("delete_snapshot", { id: "123" })).isError, undefined);
    assert.equal(t.mutations().length, 1);
  });
  test("delete_volume gate", async () => {
    t = setup((m, p) => (m === "GET" ? { json: { volume: { tags: p.endsWith(UUID) ? TAGGED : PROD } } } : { status: 204 }));
    assert.equal((await t.call("delete_volume", { id: UUID2 })).isError, true);
    assert.equal((await t.call("delete_volume", { id: UUID })).isError, undefined);
  });
});

describe("DoApi hardening and error handling", () => {
  test("never follows redirects, sends only to the DO origin", async () => {
    t = setup(() => ({ json: {} }));
    await t.call("get_account", {});
    assert.equal(t.calls[0]!.init.redirect, "error");
    assert.ok(t.calls[0]!.init.signal);
  });
  test("HTML error body is not dumped into the model context", async () => {
    t = setup(() => ({ status: 502, text: "<html>" + "x".repeat(5000) + "</html>" }));
    const r = text(await t.call("get_account", {}));
    assert.equal(r, "DigitalOcean API error 502");
  });
  test("JSON error is passed through, 429 mentions Retry-After", async () => {
    t = setup(() => ({ status: 429, json: { id: "too_many_requests", message: "slow down" }, headers: { "retry-after": "7" } }));
    assert.equal(text(await t.call("get_account", {})), "DigitalOcean API error 429 (retry after 7s): too_many_requests: slow down");
  });
  test("network failures name the error code but nothing else", async () => {
    t = setup(() => ({}));
    globalThis.fetch = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET", message: "Bearer tok leaked?" } }); }) as typeof fetch;
    assert.equal(text(await t.call("get_account", {})), "DigitalOcean API request failed (network error: ECONNRESET)");
    globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    assert.equal(text(await t.call("get_account", {})), "DigitalOcean API request failed (network error)");
  });
  test("non-JSON success body gives a clean error", async () => {
    t = setup(() => ({ text: "apiVersion: v1" }));
    assert.match(text(await t.call("get_account", {})), /non-JSON/);
  });
  test("unexpected exceptions are not leaked to the model", async () => {
    const orig = console.error;
    console.error = () => {};
    try {
      t = setup(() => { throw new TypeError("secret internals"); });
      const r = await t.call("get_account", {});
      assert.equal(r.isError, true);
      assert.doesNotMatch(text(r), /secret internals|TypeError/);
    } finally {
      console.error = orig;
    }
  });
  test("the token only ever appears in the Authorization header", async () => {
    t = setup(() => ({ json: {} }));
    await t.call("get_account", {});
    assert.equal((t.calls[0]!.init.headers as Record<string, string>).Authorization, "Bearer tok");
    assert.ok(!t.calls[0]!.path.includes("tok"));
  });
});

describe("config", () => {
  const ok = { DO_MCP_MUTATION_TAGS: "a,b" };
  test("valid", () => {
    const c = loadConfig({ ...ok, DO_MCP_MUTATION_TAGS: " a , b ,a" });
    assert.deepEqual(c.mutationAllowedTags, ["a", "b"]);
    assert.equal(c.allowUserData, true);
    assert.equal(c.vpcUuid, undefined);
  });
  test("token is trimmed; whitespace/newlines inside are refused", () => {
    assert.equal(parseToken(" tok\n"), "tok");
    assert.throws(() => parseToken("to k"), /whitespace/);
    assert.throws(() => parseToken(""), /DO_MCP_API_TOKEN is required/);
    assert.throws(() => parseToken(undefined), /required/);
  });
  test("tags are validated", () => {
    for (const bad of ["*", "a b", ",,,", "", "x/y", "é"]) assert.throws(() => loadConfig({ ...ok, DO_MCP_MUTATION_TAGS: bad }), /DO_MCP_MUTATION_TAGS/, bad);
  });
  test("DO_MCP_VPC_UUID / DO_MCP_ALLOW_USER_DATA parsing", () => {
    assert.throws(() => loadConfig({ ...ok, DO_MCP_VPC_UUID: "nope" }), /UUID/);
    assert.equal(loadConfig({ ...ok, DO_MCP_ALLOW_USER_DATA: "TRUE" }).allowUserData, true);
    assert.equal(loadConfig({ ...ok, DO_MCP_ALLOW_USER_DATA: " FALSE " }).allowUserData, false);
    assert.equal(loadConfig({ ...ok, DO_MCP_ALLOW_USER_DATA: "0" }).allowUserData, false);
    assert.equal(loadConfig({ ...ok, DO_MCP_ALLOW_USER_DATA: "" }).allowUserData, true);
    assert.throws(() => loadConfig({ ...ok, DO_MCP_ALLOW_USER_DATA: "yes" }), /true.*false/);
  });
});
