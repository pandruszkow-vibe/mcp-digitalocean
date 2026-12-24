import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setup, text, type Router } from "./helpers.js";
import { loadConfig } from "../src/config.js";

let t: ReturnType<typeof setup> | undefined;
afterEach(() => t?.restore());

const DNS = { DO_MCP_MUTATION_TAGS: "ai-managed", DO_MCP_DNS_DOMAINS: "Example.com, lab.example.org." };
const RECORDS: Record<number, { type: string; name: string; data: string; priority?: number | null; ttl?: number }> = {
  1: { type: "A", name: "www", data: "203.0.113.10", ttl: 1800 },
  2: { type: "NS", name: "@", data: "ns1.digitalocean.com" },
  3: { type: "SOA", name: "@", data: "1800" },
  4: { type: "NS", name: "dev", data: "ns1.other.example" }, // delegation of a subdomain: allowed
  5: { type: "MX", name: "@", data: "mail.example.com", priority: 10 },
};
const router: Router = (m, p) => {
  const x = /^\/v2\/domains\/([^/]+)\/records\/(\d+)$/.exec(p);
  if (m === "GET" && x && RECORDS[+x[2]!]) return { json: { domain_record: { id: +x[2]!, ...RECORDS[+x[2]!] } } };
  if (m === "DELETE") return { status: 204 };
  return { status: 201, json: { domain_record: { id: 9 } } };
};
const muts = () => t!.mutations().map(c => `${c.method} ${c.path}`);

describe("DNS: only allowlisted domains", () => {
  test("config: lowercased, trailing dot dropped, validated; DNS alone is enough to start", () => {
    assert.deepEqual(loadConfig(DNS).dnsDomains, ["example.com", "lab.example.org"]);
    assert.throws(() => loadConfig({ DO_MCP_DNS_DOMAINS: "not a domain" }), /DO_MCP_DNS_DOMAINS: invalid domain/);
    assert.deepEqual(loadConfig({ DO_MCP_DNS_DOMAINS: "example.com" }).mutationAllowedTags, []);
    assert.deepEqual(loadConfig({ DO_MCP_MUTATION_TAGS: "a" }).dnsDomains, []);
  });
  test("create in an allowed domain (case-insensitive), refused elsewhere, including look-alikes and subdomains", async () => {
    t = setup(router, DNS);
    const rec = { type: "A", name: "www", data: "203.0.113.7" };
    assert.equal((await t.call("create_domain_record", { domain: "EXAMPLE.com", ...rec })).isError, undefined);
    assert.deepEqual(muts(), ["POST /v2/domains/example.com/records"]);
    assert.deepEqual(t.mutations()[0]!.body, rec);
    for (const domain of ["example.net", "evil-example.com", "sub.example.com", "example.com.evil.net"]) {
      assert.match(text(await t.call("create_domain_record", { domain, ...rec })), /is not in DO_MCP_DNS_DOMAINS\. Allowed domains: example\.com, lab\.example\.org/, domain);
    }
    assert.equal(t.mutations().length, 1);
  });
  test("with no DNS domains configured, every DNS write is refused before any request", async () => {
    t = setup(router, { DO_MCP_MUTATION_TAGS: "ai-managed" });
    assert.match(text(await t.call("create_domain_record", { domain: "example.com", type: "A", name: "www", data: "203.0.113.7" })), /No domains are allowed/);
    assert.match(text(await t.call("delete_domain_record", { domain: "example.com", record_id: 1 })), /No domains are allowed/);
    assert.equal(t.calls.length, 0);
  });
  test("update: PATCH with only the changed fields, validated against the record's existing type", async () => {
    t = setup(router, DNS);
    assert.equal((await t.call("update_domain_record", { domain: "example.com", record_id: 1, data: "203.0.113.11", ttl: 300 })).isError, undefined);
    assert.deepEqual(muts(), ["PATCH /v2/domains/example.com/records/1"]);
    assert.deepEqual(t.mutations()[0]!.body, { type: "A", data: "203.0.113.11", ttl: 300 }); // the API requires type
    assert.match(text(await t.call("update_domain_record", { domain: "example.com", record_id: 1, data: "2001:db8::1" })), /an A record's data must be an IPv4 address/);
    assert.match(text(await t.call("update_domain_record", { domain: "example.com", record_id: 1 })), /at least one field/);
    assert.match(text(await t.call("update_domain_record", { domain: "example.com", record_id: 1, type: "CNAME" })), /Invalid arguments/); // type can't change
    assert.equal(t.mutations().length, 1);
  });
  test("delete works on ordinary records, including a delegated subdomain's NS", async () => {
    t = setup(router, DNS);
    assert.equal((await t.call("delete_domain_record", { domain: "example.com", record_id: 1 })).isError, undefined);
    assert.equal((await t.call("delete_domain_record", { domain: "example.com", record_id: 4 })).isError, undefined);
    assert.deepEqual(muts(), ["DELETE /v2/domains/example.com/records/1", "DELETE /v2/domains/example.com/records/4"]);
  });
  test("the zone's own SOA and apex NS records are untouchable, whichever way you come at them", async () => {
    t = setup(router, DNS);
    assert.match(text(await t.call("delete_domain_record", { domain: "example.com", record_id: 2 })), /own NS record/);
    assert.match(text(await t.call("delete_domain_record", { domain: "example.com", record_id: 3 })), /own SOA record/);
    assert.match(text(await t.call("update_domain_record", { domain: "example.com", record_id: 2, data: "ns.evil.example" })), /own NS record/);
    assert.match(text(await t.call("update_domain_record", { domain: "example.com", record_id: 4, name: "@" })), /after this change is the domain's own NS record/); // moving a delegation to the apex
    assert.match(text(await t.call("create_domain_record", { domain: "example.com", type: "NS", name: "@", data: "ns.evil.example" })), /own NS record/);
    assert.match(text(await t.call("create_domain_record", { domain: "example.com", type: "SOA", name: "@", data: "x" })), /Invalid arguments/);
    assert.equal(t.mutations().length, 0);
  });
  test("per-type validation", async () => {
    t = setup(router, DNS);
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ type: "A", name: "www", data: "999.1.1.1" }, /IPv4/],
      [{ type: "AAAA", name: "www", data: "203.0.113.1" }, /IPv6/],
      [{ type: "CNAME", name: "www", data: "not a host" }, /hostname/],
      [{ type: "MX", name: "@", data: "mail.example.com" }, /needs a priority/],
      [{ type: "SRV", name: "_sip._tcp", data: "sip.example.com", priority: 10 }, /priority, port and weight/],
      [{ type: "TXT", name: "@", data: "line one\nline two" }, /printable ASCII on one line/],
      [{ type: "CAA", name: "@", data: "letsencrypt.org" }, /flags and tag/],
      [{ type: "A", name: "bad name!", data: "203.0.113.1" }, /Invalid arguments/],
      [{ type: "A", name: "www", data: "203.0.113.1", ttl: 5 }, /Invalid arguments/],
    ];
    for (const [rec, re] of bad) assert.match(text(await t.call("create_domain_record", { domain: "example.com", ...rec })), re, JSON.stringify(rec));
    assert.equal(t.mutations().length, 0);
    const good: Array<Record<string, unknown>> = [
      { type: "AAAA", name: "@", data: "2001:db8::1" },
      { type: "CNAME", name: "blog", data: "example.netlify.app." },
      { type: "MX", name: "@", data: "@", priority: 10 },
      { type: "SRV", name: "_sip._tcp", data: "sip.example.com", priority: 10, port: 5060, weight: 5 },
      { type: "TXT", name: "_acme-challenge", data: "v=spf1 include:_spf.example.com ~all" },
      { type: "CAA", name: "@", data: "letsencrypt.org", flags: 0, tag: "issue" },
      { type: "A", name: "*.dev", data: "203.0.113.1", ttl: 60 },
      { type: "NS", name: "lab", data: "ns1.other.example" },
    ];
    for (const rec of good) assert.equal((await t.call("create_domain_record", { domain: "lab.example.org", ...rec })).isError, undefined, JSON.stringify(rec));
    assert.equal(t.mutations().length, good.length);
  });
  test("list_domain_records can filter by type and fully qualified name", async () => {
    t = setup(router, DNS);
    await t.call("list_domain_records", { domain: "example.com", type: "A", name: "www.example.com" });
    assert.equal(t.calls[0]!.path, "/v2/domains/example.com/records?type=A&name=www.example.com&page=1&per_page=50");
  });
  test("get_mutation_policy lists the DNS domains", async () => {
    t = setup(router, DNS);
    assert.deepEqual(JSON.parse(text(await t.call("get_mutation_policy", {}))).dns_domains, ["example.com", "lab.example.org"]);
  });
});
