// One test per bug found in the 0.6.1 review, each of which failed on 0.6.0.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { MAX_GET_BYTES } from "../src/spaces.js";
import { setup, text, type Router } from "./helpers.js";

const FW = "11111111-1111-4111-8111-111111111111";
let t: ReturnType<typeof setup>;
afterEach(() => t.restore());

const droplet = (tags: string[]): Router => (m, p) => (m === "GET" && p.startsWith("/v2/droplets/1") ? { json: { droplet: { id: 1, name: "x", tags } } } : m === "GET" ? undefined : { status: 200, text: "" });
const NEW = { name: "web1", region: "nyc3", size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64", tags: ["ai-managed"] };

describe("regressions from the 0.6.1 review", () => {
  test("an image ID given as a string can't skip the image permission check", async () => {
    t = setup(droplet(["ai-managed"]));
    for (const image of ["12345678", "12345678-x", "0x1f", "1e7"]) {
      assert.match(text(await t.call("create_droplet", { ...NEW, image })), /Invalid arguments/);
      assert.match(text(await t.call("rebuild_droplet", { id: 1, image })), /Invalid arguments/);
    }
    assert.equal(t.calls.length, 0);
  });

  test("a protected tag protects whatever its capitals, and can't also be permitted", async () => {
    t = setup(droplet(["ai-managed", "Do-Not-Delete"]), { DO_MCP_PROTECTED_TAGS: "do-not-delete" });
    assert.match(text(await t.call("delete_droplet", { id: 1 })), /protected by the tag "Do-Not-Delete"/);
    assert.equal(t.mutations().length, 0);
    assert.throws(() => loadConfig({ DO_MCP_MUTATION_TAGS: "Prod", DO_MCP_PROTECTED_TAGS: "prod" }), /can't be both/);
  });

  test("a firewall with malformed targets doesn't read as applying to nothing", async () => {
    for (const bad of [{ tags: "prod" }, { tags: [{ name: "prod" }] }, { droplet_ids: { 0: 5 } }]) {
      t = setup(m => (m === "GET" ? { json: { firewall: { name: "mcp-fw", tags: [], droplet_ids: [], ...bad } } } : { status: 204 }), { DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" });
      assert.match(text(await t.call("delete_firewall", { id: FW })), /Unexpected API response/);
      assert.equal(t.mutations().length, 0);
      t.restore();
    }
  });

  test("firewall ports are checked: range, order, and present for tcp and udp", async () => {
    t = setup(() => ({ status: 202, json: {} }), { DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" });
    const create = (rule: object) => t.call("create_firewall", { name: "mcp-fw", block_outbound: true, inbound_rules: [{ sources: { addresses: ["0.0.0.0/0"] }, ...rule }] });
    for (const ports of ["99999", "9000-80", "0-80", "1-65536", undefined]) assert.match(text(await create({ protocol: "tcp", ports })), /Invalid arguments/, ports);
    assert.equal(t.calls.length, 0);
    for (const rule of [{ protocol: "tcp", ports: "0" }, { protocol: "udp", ports: "1-65535" }, { protocol: "tcp", ports: "22" }, { protocol: "icmp" }]) assert.equal((await create(rule)).isError, undefined);
  });

  describe("DNS", () => {
    const dns = (current?: object) => (t = setup(m => ({ json: m === "GET" ? { domain_record: current } : {} }), { DO_MCP_DNS_DOMAINS: "example.com" }));
    const create = (r: object) => t.call("create_domain_record", { domain: "example.com", ...r });
    const sent = () => t.mutations().at(-1)!.body as { data: string };

    test("hostnames in data are sent absolute, with the final dot DigitalOcean insists on", async () => {
      dns();
      for (const [data, want] of [["ghs.example.net", "ghs.example.net."], ["ghs.example.net.", "ghs.example.net."], ["www", "www.example.com."], ["@", "@"]]) {
        await create({ type: "CNAME", name: "blog", data });
        assert.equal(sent().data, want);
      }
      await create({ type: "CAA", name: "@", data: "letsencrypt.org", flags: 0, tag: "issue" });
      assert.equal(sent().data, "letsencrypt.org.");
      for (const data of [";", "mailto:sec@example.com"]) {
        await create({ type: "CAA", name: "@", data, flags: 0, tag: "iodef" });
        assert.equal(sent().data, data);
      }
      await create({ type: "TXT", name: "@", data: "example.net" });
      assert.equal(sent().data, "example.net");
    });

    test("updates send the type, and the final dot when data changes", async () => {
      dns({ type: "CNAME", name: "blog", data: "old.example.net" });
      await t.call("update_domain_record", { domain: "example.com", record_id: 1, data: "new.example.net" });
      assert.deepEqual(sent(), { type: "CNAME", data: "new.example.net." });
      await t.call("update_domain_record", { domain: "example.com", record_id: 1, ttl: 60 });
      assert.deepEqual(sent(), { type: "CNAME", ttl: 60 });
    });

    test("full names are refused, so they can't double up or hide an apex NS record", async () => {
      dns({ type: "NS", name: "lab", data: "ns1.example.net" });
      assert.match(text(await create({ type: "NS", name: "Example.com", data: "ns.evil.example" })), /use "@"/);
      assert.match(text(await create({ type: "A", name: "www.example.com", data: "203.0.113.1" })), /use "www"/);
      assert.match(text(await t.call("update_domain_record", { domain: "example.com", record_id: 1, name: "example.com" })), /use "@"/);
      assert.equal(t.mutations().length, 0);
    });

    test("an apex NS record is recognised however the API spells the apex", async () => {
      for (const name of ["@", "", "example.com", "example.com."]) {
        dns({ type: "NS", name, data: "ns1.digitalocean.com" });
        assert.match(text(await t.call("delete_domain_record", { domain: "example.com", record_id: 1 })), /own NS record/, name);
        t.restore();
      }
    });

    test("an IP address isn't a hostname", async () => {
      dns();
      assert.match(text(await create({ type: "CNAME", name: "www", data: "203.0.113.1" })), /not an IP address/);
      assert.equal(t.calls.length, 0);
    });
  });

  describe("HTTP", () => {
    const failing = (fail: () => Response | never) => {
      t = setup(() => undefined, { DO_MCP_SPACES_KEY: "k", DO_MCP_SPACES_SECRET: "s", DO_MCP_SPACES_REGION: "nyc3" }); // restore() puts the real fetch back
      globalThis.fetch = (async () => fail()) as typeof fetch;
    };
    const stalled = () => new Response(new ReadableStream({ start: c => c.error(new DOMException("late", "TimeoutError")) }));

    test("a timeout while reading the body is reported as one, and a write says it may have happened", async () => {
      failing(stalled);
      const write = text(await t.call("create_droplet", NEW));
      assert.match(write, /timed out after 30s.*may still have gone through/);
      const read = text(await t.call("get_account", {}));
      assert.match(read, /timed out/);
      assert.doesNotMatch(read, /may still/);
      assert.match(text(await t.call("get_object", { bucket: "any", key: "a" })), /Spaces request timed out/);
    });

    test("a write that was never sent, or was refused, doesn't claim it may have happened", async () => {
      failing(() => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); });
      assert.doesNotMatch(text(await t.call("create_droplet", NEW)), /may still/);
      failing(() => new Response("{}", { status: 422 }));
      assert.doesNotMatch(text(await t.call("create_droplet", NEW)), /may still/);
      failing(() => new Response("{}", { status: 502 }));
      assert.match(text(await t.call("create_droplet", NEW)), /502.*may still/);
    });

    test("an object without an announced size is cut off at the limit, not downloaded whole", async () => {
      let pulled = 0;
      failing(() => new Response(new ReadableStream({ pull: c => { pulled++; if (pulled > 1000) c.close(); else c.enqueue(new Uint8Array(64 * 1024)); } })));
      assert.equal(JSON.parse(text(await t.call("get_object", { bucket: "any", key: "big" }))).text, null);
      assert.ok(pulled * 64 * 1024 < MAX_GET_BYTES * 3, `pulled ${pulled} chunks`);
    });

    test("an empty 2xx still gives a valid text result", async () => {
      t = setup(droplet(["ai-managed"]));
      assert.deepEqual(JSON.parse(text(await t.call("reboot_droplet", { id: 1 }))), { ok: true });
    });

    test("429 without a retry-after header reads properly", async () => {
      failing(() => new Response("{}", { status: 429 }));
      assert.match(text(await t.call("get_account", {})), /\(retry after a while\)/);
    });
  });

  test("folder markers made by the web console can be deleted, and spaces in a query are %20", async () => {
    t = setup(m => (m === "DELETE" ? { status: 204 } : { text: "<ListBucketResult></ListBucketResult>" }), { DO_MCP_SPACES_BUCKETS: "mine", DO_MCP_SPACES_KEY: "k", DO_MCP_SPACES_SECRET: "s", DO_MCP_SPACES_REGION: "nyc3" });
    assert.equal((await t.call("delete_object", { bucket: "mine", key: "reports/2026/" })).isError, undefined);
    assert.equal(t.mutations()[0]!.path, "/mine/reports/2026/");
    await t.call("list_objects", { bucket: "mine", prefix: "a b+c" });
    assert.match(t.calls.at(-1)!.path, /prefix=a%20b%2Bc/);
  });
});
