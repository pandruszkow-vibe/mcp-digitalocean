import { z } from "zod";
import { isIP } from "node:net";
import { path } from "../do-api.js";
import { ToolError, rejected } from "../errors.js";
import * as s from "../schemas.js";
import { defineTool, getTool, listTool, type ToolContext } from "./types.js";

// Domains can't be tagged, so DNS uses its own allowlist: records may be changed only in a domain (zone) listed in
// DO_MCP_DNS_DOMAINS, matched exactly and case-insensitively. Inside an allowed zone every record is fair game except
// the zone's own SOA and apex NS records, which DigitalOcean manages and which can take the whole domain offline.
// Zones themselves are not created or deleted here.

const RECORD_TYPES = ["A", "AAAA", "CAA", "CNAME", "MX", "NS", "SRV", "TXT"] as const;
type RecordType = (typeof RECORD_TYPES)[number];

const LABEL = "[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?";
const recordName = z
  .string()
  .max(253)
  .regex(new RegExp(`^(?:@|\\*|(?:\\*\\.)?${LABEL}(?:\\.${LABEL})*)$`, "i"), "a name relative to the domain: '@' for the apex, 'www', '*.dev', '_acme-challenge'")
  .describe("Record name relative to the domain: '@' for the domain itself, 'www', '*.dev', '_acme-challenge'");
const TARGET_RE = new RegExp(`^(?:@|(?:${LABEL}\\.)*${LABEL}\\.?)$`, "i");
const ttl = z.number().int().min(30).max(86_400).describe("Seconds, 30 to 86400. Default 1800.");

const fields = {
  data: z.string().min(1).max(2048).describe("A: IPv4; AAAA: IPv6; CNAME/MX/NS/SRV: a full hostname ('@' for the domain itself; a single label is relative to the domain); TXT: the text; CAA: the value, e.g. letsencrypt.org"),
  priority: z.number().int().min(0).max(65_535).optional().describe("MX and SRV"),
  port: z.number().int().min(0).max(65_535).optional().describe("SRV"),
  weight: z.number().int().min(0).max(65_535).optional().describe("SRV"),
  flags: z.number().int().min(0).max(255).optional().describe("CAA"),
  tag: z.enum(["issue", "issuewild", "iodef"]).optional().describe("CAA"),
  ttl: ttl.optional(),
};

type Rec = { type: string; name: string; data: string; priority?: number | null; port?: number | null; weight?: number | null; flags?: number | null; tag?: string | null };

const HOSTNAME_TYPES = ["CNAME", "MX", "NS", "SRV"];
/**
 * DigitalOcean wants hostnames in record data to be absolute ("needs to end with a dot"), yet returns them without the
 * dot. So add it: "ghs.example.net" becomes "ghs.example.net.", and a single label such as "www" is taken as relative
 * to the domain. '@' stays.
 */
function absolute(type: string, data: string, domain: string): string {
  const isHost = HOSTNAME_TYPES.includes(type) || (type === "CAA" && data.includes(".") && TARGET_RE.test(data));
  if (!isHost || data === "@" || data.endsWith(".")) return data;
  return data.includes(".") ? `${data}.` : `${data}.${domain}.`;
}

/** Names are relative to the domain. A full name would become www.example.com.example.com, or hide an apex record. */
function assertRelativeName(name: string, domain: string): void {
  const n = name.toLowerCase();
  if (n === domain || n.endsWith("." + domain)) {
    throw new ToolError(`Invalid record: name is relative to ${domain}; use "${n === domain ? "@" : name.slice(0, -domain.length - 1)}", not "${name}"`);
  }
}

/** Per-type checks, so a malformed record fails here with a clear message rather than as a DigitalOcean 422. */
function checkRecord(r: Rec): void {
  const bad = (m: string) => {
    throw new ToolError(`Invalid record: ${m}`);
  };
  if (HOSTNAME_TYPES.includes(r.type) && isIP(r.data.replace(/\.$/, "")) !== 0) bad(`a ${r.type} record points to a hostname, not an IP address`);
  switch (r.type as RecordType) {
    case "A":
      if (isIP(r.data) !== 4) bad("an A record's data must be an IPv4 address");
      break;
    case "AAAA":
      if (isIP(r.data) !== 6) bad("an AAAA record's data must be an IPv6 address");
      break;
    case "CNAME":
    case "NS":
      if (!TARGET_RE.test(r.data)) bad(`a ${r.type} record's data must be a hostname`);
      break;
    case "MX":
      if (!TARGET_RE.test(r.data)) bad("an MX record's data must be a hostname");
      if (r.priority == null) bad("an MX record needs a priority");
      break;
    case "SRV":
      if (!TARGET_RE.test(r.data)) bad("an SRV record's data must be a hostname");
      if (r.priority == null || r.port == null || r.weight == null) bad("an SRV record needs priority, port and weight");
      break;
    case "TXT":
      if (!/^[\x20-\x7e]+$/.test(r.data)) bad("TXT data must be printable ASCII on one line");
      break;
    case "CAA":
      if (r.flags == null || r.tag == null) bad("a CAA record needs flags and tag");
      if (!/^[\x21-\x7e]+$/.test(r.data)) bad("CAA data must be printable ASCII without spaces");
      break;
    default:
      bad(`records of type ${r.type} can't be changed here`);
  }
}

/** The zone's own SOA and apex NS records are DigitalOcean's and keep the domain online. */
function assertNotZoneCore(r: { type: string; name: string }, domain: string, desc: string): void {
  const apex = ["", "@", domain].includes(String(r.name ?? "").toLowerCase().replace(/\.$/, ""));
  if (r.type === "SOA" || (r.type === "NS" && apex)) {
    throw rejected(`${desc} is the domain's own ${r.type} record; changing it can take the whole domain offline`);
  }
}

function assertDnsDomain(ctx: ToolContext, domain: string): string {
  const d = domain.toLowerCase().replace(/\.$/, "");
  if (!ctx.config.dnsDomains.includes(d)) {
    throw rejected(
      `${d} is not in DO_MCP_DNS_DOMAINS. ${ctx.config.dnsDomains.length > 0 ? `Allowed domains: ${ctx.config.dnsDomains.join(", ")}` : "No domains are allowed on this server."}`,
    );
  }
  return d;
}

async function getRecord(ctx: ToolContext, domain: string, id: number): Promise<Rec> {
  const resp = await ctx.api.get<{ domain_record?: Rec }>(path`/domains/${domain}/records/${id}`);
  const r = resp?.domain_record;
  if (!r || typeof r !== "object" || typeof r.type !== "string") throw new ToolError(`Unexpected API response while checking record ${id} of ${domain}`);
  return r;
}

const ALLOWLIST = "The domain must be listed in DO_MCP_DNS_DOMAINS (see get_mutation_policy). The domain's own SOA and apex NS records can't be touched.";

export const tools = [
  listTool("list_domains", "List all domains managed in the account", "/domains"),
  getTool("get_domain", "Get details for a specific domain", z.strictObject({ name: s.hostname.describe("Domain name, e.g. example.com") }), a => path`/domains/${a.name}`),
  defineTool({
    name: "list_domain_records",
    readOnly: true,
    description: "List DNS records for a domain, optionally only one type and/or one fully qualified name (e.g. www.example.com)",
    schema: z.strictObject({
      domain: s.hostname.describe("Domain name, e.g. example.com"),
      type: z.enum(["A", "AAAA", "CAA", "CNAME", "MX", "NS", "SOA", "SRV", "TXT"]).optional().describe("Filter by record type"),
      name: s.hostname.optional().describe("Filter by fully qualified record name, e.g. www.example.com"),
      ...s.paging,
    }),
    run: ({ domain, ...query }, ctx) => ctx.api.get(path`/domains/${domain}/records`, query),
  }),
  getTool(
    "get_domain_record",
    "Get a specific DNS record",
    z.strictObject({ domain: s.hostname.describe("Domain name"), record_id: s.intId("DNS record ID") }),
    a => path`/domains/${a.domain}/records/${a.record_id}`,
  ),

  defineTool({
    name: "create_domain_record",
    description: "Create a DNS record. " + ALLOWLIST,
    schema: z.strictObject({ domain: s.hostname.describe("Domain name, e.g. example.com"), type: z.enum(RECORD_TYPES), name: recordName, ...fields }),
    async run(a, ctx) {
      const domain = assertDnsDomain(ctx, a.domain);
      const { domain: _d, ...rec } = a;
      assertRelativeName(rec.name, domain);
      assertNotZoneCore(rec, domain, `the new ${rec.type} record`);
      checkRecord(rec);
      return ctx.api.post(path`/domains/${domain}/records`, { ...rec, data: absolute(rec.type, rec.data, domain) });
    },
  }),

  defineTool({
    name: "update_domain_record",
    description: "Change a DNS record: send only the fields to change. The type can't be changed; delete and recreate for that. " + ALLOWLIST,
    schema: z
      .strictObject({ domain: s.hostname.describe("Domain name"), record_id: s.intId("DNS record ID"), name: recordName.optional(), ...fields, data: fields.data.optional() })
      .refine(a => Object.keys(a).some(k => !["domain", "record_id"].includes(k)), "give at least one field to change"),
    async run(a, ctx) {
      const domain = assertDnsDomain(ctx, a.domain);
      const current = await getRecord(ctx, domain, a.record_id);
      assertNotZoneCore(current, domain, `Record ${a.record_id}`);
      const { domain: _d, record_id, ...change } = a;
      if (change.name !== undefined) assertRelativeName(change.name, domain);
      const merged = { ...current, ...change };
      assertNotZoneCore(merged, domain, `Record ${record_id} after this change`);
      checkRecord(merged);
      if (change.data !== undefined) change.data = absolute(current.type, change.data, domain);
      return ctx.api.patch(path`/domains/${domain}/records/${record_id}`, { type: current.type, ...change }); // the API requires type
    },
  }),

  defineTool({
    name: "delete_domain_record",
    description: "Delete a DNS record. " + ALLOWLIST,
    schema: z.strictObject({ domain: s.hostname.describe("Domain name"), record_id: s.intId("DNS record ID") }),
    async run(a, ctx) {
      const domain = assertDnsDomain(ctx, a.domain);
      assertNotZoneCore(await getRecord(ctx, domain, a.record_id), domain, `Record ${a.record_id}`);
      await ctx.api.delete(path`/domains/${domain}/records/${a.record_id}`);
      return { deleted: true, domain, record_id: a.record_id };
    },
  }),
];
