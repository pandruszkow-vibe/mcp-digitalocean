import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setup, text, type Router } from "./helpers.js";
import { loadConfig } from "../src/config.js";

let t: ReturnType<typeof setup> | undefined;
afterEach(() => t?.restore());

const TAGS = { DO_MCP_MUTATION_TAGS: "ai-managed" };
const BOTH = { ...TAGS, DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" };
const VOL = "11111111-2222-3333-4444-555555555555";
const VOL2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SNAP = "99999999-2222-3333-4444-555555555555";
const FW = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;

// droplets by id: [name, tags]
const DROPLETS: Record<number, [string | null, string[] | null]> = {
  1: ["mcp-web", []], //          prefix only
  2: ["mcp-db", null], //         prefix only, null tags
  3: ["web", ["prod"]], //        neither
  4: ["MCP-web", []], //          prefix in another case: still matches
  5: ["xmcp-web", []], //         prefix not at the start
  6: ["web", ["ai-managed"]], //  tag only
  7: [null, null], //             nothing
  8: ["mcp-", []], //             exactly the prefix
};
const router: Router = (m, p) => {
  let x: RegExpExecArray | null;
  if (m === "GET" && (x = /^\/v2\/droplets\/(\d+)$/.exec(p)) && DROPLETS[+x[1]!]) return { json: { droplet: { name: DROPLETS[+x[1]!]![0], tags: DROPLETS[+x[1]!]![1] } } };
  if (m === "GET" && p === `/v2/volumes/${VOL}`) return { json: { volume: { name: "mcp-data", tags: [], region: { slug: "nyc3" } } } };
  if (m === "GET" && p === `/v2/volumes/${VOL2}`) return { json: { volume: { name: "data", tags: ["prod"], region: { slug: "nyc3" } } } };
  if (m === "GET" && p === `/v2/snapshots/${SNAP}`) return { json: { snapshot: { name: "mcp-snap", tags: null } } };
  if (m === "GET" && p === "/v2/images/42") return { json: { image: { name: "mcp-image", tags: null } } };
  if (m === "GET" && p === "/v2/images/43") return { json: { image: { name: "ubuntu", tags: null } } };
  if (m === "GET" && p === `/v2/firewalls/${FW(1)}`) return { json: { firewall: { name: "mcp-fw", tags: ["prod"], droplet_ids: [] } } }; //          prefixed name, selects prod
  if (m === "GET" && p === `/v2/firewalls/${FW(2)}`) return { json: { firewall: { name: "random", tags: [], droplet_ids: [1] } } }; //              plain name, selects a permitted droplet
  if (m === "GET" && p === `/v2/firewalls/${FW(3)}`) return { json: { firewall: { name: "random", tags: [], droplet_ids: [1, 3] } } }; //           also selects a foreign droplet
  if (m === "GET" && p === `/v2/firewalls/${FW(4)}`) return { json: { firewall: { name: "mcp-fw", tags: [], droplet_ids: [] } } }; //                prefixed name, selects nothing
  if (m === "DELETE") return { status: 204 };
  if (m === "POST") return { status: 202, json: { droplet: { id: 9 }, volume: { id: "v" }, firewall: { id: "f" }, action: { id: 1 } } };
};

const base = { region: "nyc3", size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64" };

describe("config", () => {
  test("prefixes are parsed, trimmed and de-duplicated, ignoring case", () => {
    assert.deepEqual(loadConfig({ DO_MCP_MUTATION_NAME_PREFIXES: " mcp- , sandbox.,mcp-,MCP-" }).mutationAllowedNamePrefixes, ["mcp-", "sandbox."]);
  });
  test("prefixes alone are enough; with neither tags nor prefixes it is an error unless read-only", () => {
    assert.deepEqual(loadConfig({ DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" }).mutationAllowedTags, []);
    assert.throws(() => loadConfig({}), /DO_MCP_MUTATION_TAGS and\/or DO_MCP_MUTATION_NAME_PREFIXES/);
    assert.throws(() => loadConfig({ DO_MCP_MUTATION_TAGS: ",,", DO_MCP_MUTATION_NAME_PREFIXES: " " }), /is required/);
    assert.doesNotThrow(() => loadConfig({ DO_MCP_READ_ONLY: "true" }));
  });
  test("a prefix that is too short or has odd characters is refused (a one-letter slip must not match an account)", () => {
    for (const bad of ["a", "ab", "-abc", ".abc", "a b c", "mcp/", "mcp*", "é-é-é", "x".repeat(64)]) {
      assert.throws(() => loadConfig({ DO_MCP_MUTATION_NAME_PREFIXES: bad }), /DO_MCP_MUTATION_NAME_PREFIXES: invalid prefix/, bad);
    }
    for (const good of ["mcp", "mcp-", "my.srv_", "A1b", "x".repeat(63)]) assert.doesNotThrow(() => loadConfig({ DO_MCP_MUTATION_NAME_PREFIXES: good }), good);
  });
});

describe("existing resources: a permitted tag OR a prefixed name", () => {
  const ACTIONS = ["delete_droplet", "reboot_droplet", "power_on_droplet", "power_off_droplet", "shutdown_droplet"];
  for (const tool of ACTIONS) {
    test(`${tool}: allowed by name or by tag, refused otherwise`, async () => {
      t = setup(router, BOTH);
      for (const id of [1, 2, 4, 6, 8]) assert.equal((await t.call(tool, { id })).isError, undefined, `droplet ${id} should be allowed`);
      for (const id of [3, 5, 7]) {
        const r = await t.call(tool, { id });
        assert.equal(r.isError, true, `droplet ${id} must be refused`);
        assert.match(text(r), /has no permitted tags and its name does not start with a permitted prefix/);
      }
      assert.equal(t.mutations().length, 5);
    });
  }
  test("prefix matching ignores case but is anchored at the start", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("delete_droplet", { id: 4 })).isError, undefined); // MCP-web vs prefix mcp-
    assert.equal((await t.call("delete_droplet", { id: 1 })).isError, undefined); // mcp-web vs prefix mcp-
    assert.equal((await t.call("delete_droplet", { id: 5 })).isError, true); //      xmcp-web: not at the start
    t.restore();
    t = setup(router, { ...TAGS, DO_MCP_MUTATION_NAME_PREFIXES: "MCP-" }); //          and the configured side may be upper case too
    assert.equal((await t.call("delete_droplet", { id: 1 })).isError, undefined);
    assert.equal((await t.call("delete_droplet", { id: 4 })).isError, undefined);
    assert.equal((await t.call("delete_droplet", { id: 5 })).isError, true);
  });
  test("tags stay exact and case-sensitive, even when prefixes are not", async () => {
    const r: Router = (m, p) => (m === "GET" && p === "/v2/droplets/50" ? { json: { droplet: { name: "web", tags: ["AI-Managed"] } } } : router(m, p));
    t = setup(r, BOTH); //                           config says ai-managed, droplet carries AI-Managed
    assert.match(text(await t.call("delete_droplet", { id: 50 })), /has no permitted tags/);
    assert.equal(t.mutations().length, 0);
    assert.match(text(await t.call("create_droplet", { ...base, name: "mcp-new", tags: ["AI-Managed"] })), /not permitted: \[AI-Managed\]/);
    assert.equal((await t.call("create_droplet", { ...base, name: "MCP-new" })).isError, undefined); // but a name in any case is fine
  });
  test("AI.Dev.: any case matches, and the dots are literal characters, not wildcards", async () => {
    const names: Record<number, string> = { 60: "AI.Dev.web", 61: "ai.dev.web", 62: "AI.DEV.Web", 63: "ai-dev-web", 64: "AIxDevx", 65: "ai.dev", 66: "my.ai.dev.web" };
    const r: Router = (m, p) => {
      const id = /^\/v2\/droplets\/(\d+)$/.exec(p)?.[1];
      return m === "GET" && id && names[+id] ? { json: { droplet: { name: names[+id], tags: [] } } } : router(m, p);
    };
    t = setup(r, { ...TAGS, DO_MCP_MUTATION_NAME_PREFIXES: "AI.Dev." });
    for (const id of [60, 61, 62]) assert.equal((await t.call("delete_droplet", { id })).isError, undefined, names[id]);
    for (const id of [63, 64, 65, 66]) assert.equal((await t.call("delete_droplet", { id })).isError, true, names[id]); // hyphens, x, missing final dot, not at the start
    assert.equal((await t.call("create_droplet", { ...base, name: "ai.dev.new" })).isError, undefined);
    assert.equal((await t.call("create_droplet", { ...base, name: "ai-dev-new" })).isError, true);
  });
  test("an Unicode look-alike of a letter does not match (ASCII-only case folding)", async () => {
    const r: Router = (m, p) => (m === "GET" && p === "/v2/droplets/51" ? { json: { droplet: { name: "\u212Aabc-x", tags: [] } } } : router(m, p)); // Kelvin sign
    t = setup(r, { ...TAGS, DO_MCP_MUTATION_NAME_PREFIXES: "kab" });
    assert.equal((await t.call("delete_droplet", { id: 51 })).isError, true);
  });
  test("with no prefixes configured a prefixed name earns nothing, and the message does not mention prefixes", async () => {
    t = setup(router, TAGS);
    const r = await t.call("delete_droplet", { id: 1 });
    assert.equal(r.isError, true);
    assert.match(text(r), /has no permitted tags\. Permitted: ai-managed/);
    assert.doesNotMatch(text(r), /prefix/);
    assert.equal(t.mutations().length, 0);
  });
  test("prefix-only config: tags are not special any more", async () => {
    t = setup(router, { DO_MCP_MUTATION_TAGS: "", DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" });
    assert.equal((await t.call("delete_droplet", { id: 1 })).isError, undefined);
    assert.equal((await t.call("delete_droplet", { id: 6 })).isError, true); // carries ai-managed, but that is not configured
  });
  test("volumes, snapshots", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("delete_volume", { id: VOL })).isError, undefined);
    assert.equal((await t.call("delete_volume", { id: VOL2 })).isError, true);
    assert.equal((await t.call("delete_snapshot", { id: SNAP })).isError, undefined);
    assert.equal(t.mutations().length, 2);
  });
  test("references count too: a numeric image and a snapshot_id may be authorised by name", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("create_droplet", { ...base, name: "mcp-a", image: 42 })).isError, undefined);
    assert.match(text(await t.call("create_droplet", { ...base, name: "mcp-a", image: 43 })), /Image 43 has no permitted tags/);
    assert.equal((await t.call("create_volume", { name: "mcp-v", region: "nyc3", size_gigabytes: 1, snapshot_id: SNAP })).isError, undefined);
  });
  test("attach checks both sides, each by tag or by name", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("attach_volume", { id: VOL, droplet_id: 6 })).isError, undefined); // volume by name, droplet by tag
    const posted = t.mutations().length;
    assert.match(text(await t.call("attach_volume", { id: VOL, droplet_id: 3 })), /Droplet 3 has no permitted tags/);
    assert.match(text(await t.call("attach_volume", { id: VOL2, droplet_id: 1 })), /Volume .* has no permitted tags/);
    assert.equal(t.mutations().length, posted);
  });
});

describe("creating by name", () => {
  test("a prefixed name needs no tag, and no tags are sent", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("create_droplet", { ...base, name: "mcp-new" })).isError, undefined);
    assert.deepEqual(t.mutations()[0]!.body, { ...base, name: "mcp-new" });
    assert.equal((await t.call("create_volume", { name: "mcp-vol", region: "nyc3", size_gigabytes: 1 })).isError, undefined);
    assert.equal("tags" in (t.mutations()[1]!.body as object), false);
  });
  test("a prefix never excuses a foreign tag", async () => {
    t = setup(router, BOTH);
    for (const tags of [["prod"], ["ai-managed", "prod"]]) {
      const r = await t.call("create_droplet", { ...base, name: "mcp-new", tags });
      assert.equal(r.isError, true);
      assert.match(text(r), /not permitted: \[prod\]/);
    }
    assert.equal((await t.call("create_volume", { name: "mcp-vol", region: "nyc3", size_gigabytes: 1, tags: ["prod"] })).isError, true);
    assert.equal(t.mutations().length, 0);
  });
  test("a prefixed name together with a permitted tag is fine, and a permitted tag alone still works", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("create_droplet", { ...base, name: "mcp-new", tags: ["ai-managed"] })).isError, undefined);
    assert.equal((await t.call("create_droplet", { ...base, name: "other", tags: ["ai-managed"] })).isError, undefined);
  });
  test("neither a tag nor the prefix: refused, and the message says what would work", async () => {
    t = setup(router, BOTH);
    const r = await t.call("create_droplet", { ...base, name: "other" });
    assert.equal(r.isError, true);
    assert.match(text(r), /at least one permitted tag or a name starting with a permitted prefix/);
    assert.match(text(r), /Permitted name prefixes: mcp-/);
    assert.equal(t.mutations().length, 0);
  });
  test("with no prefixes configured a prefixed name alone is refused, as before", async () => {
    t = setup(router, TAGS);
    const r = await t.call("create_droplet", { ...base, name: "mcp-new" });
    assert.equal(r.isError, true);
    assert.doesNotMatch(text(r), /prefix/);
  });
  test("an empty tag list is still a validation error", async () => {
    t = setup(router, BOTH);
    assert.match(text(await t.call("create_droplet", { ...base, name: "mcp-new", tags: [] })), /Invalid arguments/);
  });
  test("prefix-only config: configured prefix works, ai-managed is just a foreign tag", async () => {
    t = setup(router, { DO_MCP_MUTATION_TAGS: "", DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" });
    assert.equal((await t.call("create_droplet", { ...base, name: "mcp-new" })).isError, undefined);
    assert.equal((await t.call("create_droplet", { ...base, name: "mcp-new", tags: ["ai-managed"] })).isError, true);
  });
});

describe("firewalls are gated on what they select, never on their own name", () => {
  const rule = { protocol: "tcp", ports: "22", sources: { addresses: ["203.0.113.0/24"] } };
  test("create: a prefixed firewall name does not let it select a foreign tag or droplet", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("create_firewall", { name: "mcp-fw", inbound_rules: [rule], tags: ["prod"] })).isError, true);
    assert.match(text(await t.call("create_firewall", { name: "mcp-fw", inbound_rules: [rule], droplet_ids: [3] })), /Droplet 3 has no permitted tags/);
    assert.equal(t.mutations().length, 0);
  });
  test("create: selecting droplets that are permitted by NAME is fine, whatever the firewall is called", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("create_firewall", { name: "random", inbound_rules: [rule], droplet_ids: [1, 2], block_outbound: true })).isError, undefined);
  });
  test("delete: prefixed firewall that selects a foreign tag is refused", async () => {
    t = setup(router, BOTH);
    assert.match(text(await t.call("delete_firewall", { id: FW(1) })), /prod/);
    assert.equal(t.mutations().length, 0);
  });
  test("delete: plain-named firewall selecting only permitted droplets is allowed; adding a foreign one refuses it", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("delete_firewall", { id: FW(2) })).isError, undefined);
    assert.match(text(await t.call("delete_firewall", { id: FW(3) })), /Droplet 3 has no permitted tags/);
    assert.equal(t.mutations().length, 1);
  });
  test("delete: a firewall that applies to nothing is yours by its prefixed name (it reaches no Droplet)", async () => {
    t = setup(router, BOTH);
    assert.equal((await t.call("delete_firewall", { id: FW(4) })).isError, undefined);
    assert.deepEqual(t.mutations().map(c => `${c.method} ${c.path}`), [`DELETE /v2/firewalls/${FW(4)}`]);
  });
  test("delete: ...but not without prefixes configured", async () => {
    t = setup(router, TAGS);
    assert.match(text(await t.call("delete_firewall", { id: FW(4) })), /cannot be verified/);
    assert.equal(t.mutations().length, 0);
  });
});

describe("get_mutation_policy", () => {
  test("reports tags and name prefixes as two separate lists, without touching the API", async () => {
    t = setup(router, { DO_MCP_MUTATION_TAGS: "ai-managed, sandbox", DO_MCP_MUTATION_NAME_PREFIXES: "MCP-,AI.Dev." });
    const r = await t.call("get_mutation_policy", {});
    assert.equal(r.isError, undefined);
    assert.deepEqual(JSON.parse(text(r)), { namespace: null, mutation_tags: ["ai-managed", "sandbox"], mutation_name_prefixes: ["MCP-", "AI.Dev."], dns_domains: [], spaces_buckets: [], spaces_configured: false, protected_tags: [], allowed_droplet_sizes: null, max_volume_gb: null, user_data_allowed: true, read_only: false });
    assert.equal(t.calls.length, 0);
  });
  test("an unconfigured list is an empty list, not missing", async () => {
    t = setup(router, { DO_MCP_MUTATION_TAGS: "", DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" });
    assert.deepEqual(JSON.parse(text(await t.call("get_mutation_policy", {}))), { namespace: null, mutation_tags: [], mutation_name_prefixes: ["mcp-"], dns_domains: [], spaces_buckets: [], spaces_configured: false, protected_tags: [], allowed_droplet_sizes: null, max_volume_gb: null, user_data_allowed: true, read_only: false });
    t.restore();
    t = setup(router, TAGS);
    assert.deepEqual(JSON.parse(text(await t.call("get_mutation_policy", {}))), { namespace: null, mutation_tags: ["ai-managed"], mutation_name_prefixes: [], dns_domains: [], spaces_buckets: [], spaces_configured: false, protected_tags: [], allowed_droplet_sizes: null, max_volume_gb: null, user_data_allowed: true, read_only: false });
  });
  test("still available in read-only mode, and says so", async () => {
    t = setup(router, { DO_MCP_READ_ONLY: "true", DO_MCP_MUTATION_TAGS: "" }); // read-only, nothing configured
    const r = await t.call("get_mutation_policy", {});
    assert.equal(r.isError, undefined);
    assert.deepEqual(JSON.parse(text(r)), { namespace: null, mutation_tags: [], mutation_name_prefixes: [], dns_domains: [], spaces_buckets: [], spaces_configured: false, protected_tags: [], allowed_droplet_sizes: null, max_volume_gb: null, user_data_allowed: true, read_only: true });
    t.restore();
    t = setup(router, { ...BOTH, DO_MCP_READ_ONLY: "true" }); // read-only, but the lists are still reported
    assert.deepEqual(JSON.parse(text(await t.call("get_mutation_policy", {}))), { namespace: null, mutation_tags: ["ai-managed"], mutation_name_prefixes: ["mcp-"], dns_domains: [], spaces_buckets: [], spaces_configured: false, protected_tags: [], allowed_droplet_sizes: null, max_volume_gb: null, user_data_allowed: true, read_only: true });
  });
  test("takes no arguments", async () => {
    t = setup(router, BOTH);
    assert.match(text(await t.call("get_mutation_policy", { verbose: true })), /Invalid arguments/);
  });
});
