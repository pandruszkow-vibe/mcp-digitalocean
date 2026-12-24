import { z } from "zod";
import { path } from "../do-api.js";
import { ToolError, rejected } from "../errors.js";
import { assertAllPermitted, hasPermittedPrefix } from "../policy.js";
import { assertNoProtectedDropletsWithTag, requireDroplet } from "../guards.js";
import * as s from "../schemas.js";
import { defineTool, type ToolContext } from "./types.js";

// A firewall is not a taggable resource in DigitalOcean: its `tags` and `droplet_ids` choose the Droplets it applies
// to (DigitalOcean's docs: its rules apply to every Droplet with one of its tags, including Droplets tagged later).
// The rule is about exposure: no operation may change the network rules of a Droplet that isn't permitted (or is
// protected). Which Droplets an operation affects depends on the operation:
//   create, delete, add/remove rules: everything the firewall applies to;
//   add/remove targets: only the Droplets and tags being added or removed. The firewall's other targets keep
//   exactly the rules they had, so an agent can attach its Droplet to, or detach it from, anyone's firewall.
// A firewall that applies to nothing affects nobody now, but whoever attaches it later gets its rules, so creating,
// deleting or editing the rules of an empty firewall requires it to be yours: a permitted name prefix, or created in
// this server's namespace. Owning a firewall never overrides the exposure rule above.
// The firewall's own name never lets it reach a Droplet that isn't permitted.

// DigitalOcean's documented limits per firewall.
const MAX_DROPLETS = 10;
const MAX_TAGS = 5;
const MAX_RULES = 50;
// Verifying a firewall someone else built: bounded, and above DigitalOcean's own limit.
const MAX_VERIFY = 50;

const firewallId = s.uuid("Firewall ID (UUID)");
const dropletIds = z.array(s.intId("Droplet ID")).min(1).max(MAX_DROPLETS);
const selectorTags = z.array(s.tagName).min(1).max(MAX_TAGS);

const target = z
  .strictObject({
    addresses: z.array(s.addressOrCidr).max(100).optional(),
    droplet_ids: z.array(s.intId("Droplet ID")).max(100).optional(),
    tags: z.array(s.tagName).max(100).optional(),
  })
  .refine(t => (t.addresses?.length ?? 0) + (t.droplet_ids?.length ?? 0) + (t.tags?.length ?? 0) > 0, "must list at least one address, droplet_id or tag");

const ports = z
  .string()
  .refine(p => {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(p);
    if (!m) return false;
    const [from, to] = [Number(m[1]), Number(m[2] ?? m[1])];
    return p === "0" || (from >= 1 && from <= to && to <= 65_535);
  }, "a port from 1 to 65535, a range like 8000-9000, or '0' for all ports")
  .describe("Port, range (e.g. 8000-9000) or '0' for all ports");
const base = {
  protocol: z.enum(["tcp", "udp", "icmp"]),
  ports: ports.optional(),
  action: z.enum(["allow", "deny"]).optional(),
};
const portsGiven = [(r: { protocol: string; ports?: string }) => r.protocol === "icmp" || r.ports !== undefined, "tcp and udp rules need ports ('0' for all)"] as const;
const inboundRule = z.strictObject({ ...base, sources: target }).refine(...portsGiven);
const outboundRule = z.strictObject({ ...base, destinations: target }).refine(...portsGiven);
const ruleLists = {
  inbound_rules: z.array(inboundRule).max(MAX_RULES).optional(),
  outbound_rules: z.array(outboundRule).max(MAX_RULES).optional(),
};
const hasRules = (a: { inbound_rules?: unknown[]; outbound_rules?: unknown[] }) => (a.inbound_rules?.length ?? 0) + (a.outbound_rules?.length ?? 0) > 0;

/** mine: this server's namespace owns it, or will once it is created. */
type Selection = { name: string; tags: string[]; droplet_ids: number[]; mine: boolean };
type Rules = { inbound_rules: unknown[]; outbound_rules: unknown[] };
const firewallName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,254}$/, "letters, digits, '.' and '-' only");

async function getFirewall(ctx: ToolContext, id: string): Promise<Selection & Rules> {
  const resp = await ctx.api.get<{ firewall?: { name?: unknown; tags?: unknown; droplet_ids?: unknown; inbound_rules?: unknown; outbound_rules?: unknown } }>(path`/firewalls/${id}`);
  const fw = resp?.firewall;
  if (!fw || typeof fw !== "object") throw new ToolError(`Unexpected API response while checking Firewall ${id}`);
  // null or absent means none. Anything else unexpected must not read as "applies to nothing".
  const items = <T>(v: unknown, type: "string" | "number" | "object"): T[] => {
    if (v == null) return [];
    if (!Array.isArray(v) || !v.every(x => typeof x === type)) throw new ToolError(`Unexpected API response while checking Firewall ${id}`);
    return v as T[];
  };
  return {
    name: typeof fw.name === "string" ? fw.name : "",
    tags: items<string>(fw.tags, "string"),
    droplet_ids: items<number>(fw.droplet_ids, "number"),
    inbound_rules: items<unknown>(fw.inbound_rules, "object"),
    outbound_rules: items<unknown>(fw.outbound_rules, "object"),
    mine: ctx.owned.has("firewall", id),
  };
}

/** Every Droplet these targets reach must be permitted and unprotected: tags must be permitted tags, Droplets permitted. */
async function assertTargetsPermitted(ctx: ToolContext, targets: Pick<Selection, "tags" | "droplet_ids">, desc: string): Promise<void> {
  const ids = [...new Set(targets.droplet_ids)];
  if (ids.length > MAX_VERIFY) throw rejected(`${desc} selects more than ${MAX_VERIFY} Droplets by ID`);
  assertAllPermitted(targets.tags, ctx.config.mutationAllowedTags, desc);
  for (const tag of new Set(targets.tags)) await assertNoProtectedDropletsWithTag(ctx, tag, desc);
  for (const id of ids) await requireDroplet(ctx, id);
}

/** Create, delete and rule changes affect everything the firewall applies to; an empty one must be yours by name. */
async function assertFirewallState(ctx: ToolContext, fw: Selection, desc: string): Promise<void> {
  if (fw.tags.length + fw.droplet_ids.length === 0 && !fw.mine && !hasPermittedPrefix(fw.name, ctx.config)) {
    throw rejected(
      `${desc} selects no Droplets by tag or ID, so its scope cannot be verified. Only a firewall whose name starts with a permitted prefix, or that this server's namespace created, may apply to nothing.`,
    );
  }
  await assertTargetsPermitted(ctx, fw, desc);
}

const INVARIANT =
  "Creating or deleting a firewall, or changing its rules, needs everything it applies to to be permitted: every tag it selects a permitted tag, " +
  "every Droplet it selects permitted, none protected. A firewall that applies to nothing must have a permitted name prefix or belong to the namespace.";
const TARGETS =
  "Only the Droplets and tags you add or remove must be permitted, because only their rules change, so you can attach your Droplet to, " +
  "or detach it from, any firewall. A tag must be a permitted tag, and no Droplet carrying it may be protected.";

export const tools = [
  defineTool({
    name: "list_firewalls",
    readOnly: true,
    description: "List all firewalls",
    schema: z.strictObject({ ...s.paging }),
    run: (a, ctx) => ctx.api.get("/firewalls", { page: a.page, per_page: a.per_page }),
  }),

  defineTool({
    name: "get_firewall",
    readOnly: true,
    description: "Get details for a specific firewall",
    schema: z.strictObject({ id: firewallId }),
    run: ({ id }, ctx) => ctx.api.get(path`/firewalls/${id}`),
  }),

  defineTool({
    name: "create_firewall",
    description:
      "Create a firewall. In DigitalOcean a firewall applies to the Droplets selected by `tags` and `droplet_ids` (at most 5 tags and 10 Droplets). " +
      INVARIANT +
      " So you can create an empty firewall with a prefixed name and attach Droplets later. At least one rule is required. " +
      "Whatever no rule allows is blocked, in both directions, so a firewall normally needs outbound rules too (DNS, package updates, web requests): " +
      "to allow all outbound traffic, give tcp and udp with ports '0' and icmp, each to 0.0.0.0/0 and ::/0. Without an inbound rule for port 22, SSH is blocked.",
    schema: z
      .strictObject({
        name: firewallName,
        ...ruleLists,
        tags: selectorTags.optional().describe("Apply to Droplets carrying these tags; each must be a permitted mutation tag"),
        droplet_ids: dropletIds.optional().describe("Apply to these Droplets; each must be permitted"),
        block_outbound: z.boolean().optional().describe("Set true to create a firewall that allows no outbound traffic at all"),
      })
      .refine(hasRules, "at least one inbound or outbound rule is required"),
    async run({ block_outbound, ...a }, ctx) {
      await assertFirewallState(ctx, { name: a.name, tags: a.tags ?? [], droplet_ids: a.droplet_ids ?? [], mine: ctx.owned.namespace !== undefined }, "the new firewall");
      if (!block_outbound && !a.outbound_rules?.some(r => r.action !== "deny")) {
        throw new ToolError("This firewall has no rule that allows outbound traffic, so its Droplets couldn't reach anything, not even DNS. Add outbound_rules, or set block_outbound: true if that's intended.");
      }
      const resp = await ctx.api.post<{ firewall?: { id?: unknown } }>("/firewalls", a); // strict schema: `a` holds only the fields above
      ctx.owned.add("firewall", resp?.firewall?.id, a.name);
      return resp;
    },
  }),

  defineTool({
    name: "rename_firewall",
    description: "Rename a firewall; its rules and targets stay as they are. " + INVARIANT + " That must still hold under the new name.",
    schema: z.strictObject({ id: firewallId, name: firewallName }),
    async run({ id, name }, ctx) {
      const { mine, ...fw } = await getFirewall(ctx, id);
      await assertFirewallState(ctx, { ...fw, mine }, `Firewall ${id}`);
      await assertFirewallState(ctx, { ...fw, mine, name }, `Firewall ${id} after this change`);
      return ctx.api.put(path`/firewalls/${id}`, { ...fw, name }); // the API replaces the whole firewall, so send all of it back
    },
  }),

  defineTool({
    name: "delete_firewall",
    description: "Delete a firewall. " + INVARIANT,
    schema: z.strictObject({ id: firewallId }),
    async run({ id }, ctx) {
      await assertFirewallState(ctx, await getFirewall(ctx, id), `Firewall ${id}`);
      await ctx.api.delete(path`/firewalls/${id}`);
      ctx.owned.release("firewall", id);
      return { deleted: true, id };
    },
  }),

  defineTool({
    name: "add_firewall_rules",
    description: "Add inbound and/or outbound rules to a firewall. " + INVARIANT,
    schema: z.strictObject({ id: firewallId, ...ruleLists }).refine(hasRules, "give at least one inbound or outbound rule"),
    async run({ id, ...rules }, ctx) {
      await assertFirewallState(ctx, await getFirewall(ctx, id), `Firewall ${id}`);
      await ctx.api.post(path`/firewalls/${id}/rules`, rules);
      return { id, added: { inbound_rules: rules.inbound_rules?.length ?? 0, outbound_rules: rules.outbound_rules?.length ?? 0 } };
    },
  }),

  defineTool({
    name: "remove_firewall_rules",
    description: "Remove inbound and/or outbound rules from a firewall. Each rule must match an existing rule exactly. Without any outbound rule left, all outbound traffic is blocked. " + INVARIANT,
    schema: z.strictObject({ id: firewallId, ...ruleLists }).refine(hasRules, "give at least one inbound or outbound rule"),
    async run({ id, ...rules }, ctx) {
      await assertFirewallState(ctx, await getFirewall(ctx, id), `Firewall ${id}`);
      await ctx.api.delete(path`/firewalls/${id}/rules`, rules);
      return { id, removed: { inbound_rules: rules.inbound_rules?.length ?? 0, outbound_rules: rules.outbound_rules?.length ?? 0 } };
    },
  }),

  defineTool({
    name: "add_firewall_targets",
    description: "Apply a firewall to more Droplets, by ID and/or by tag (at most 10 Droplets and 5 tags per firewall). " + TARGETS,
    schema: z
      .strictObject({ id: firewallId, droplet_ids: dropletIds.optional(), tags: selectorTags.optional() })
      .refine(a => (a.droplet_ids?.length ?? 0) + (a.tags?.length ?? 0) > 0, "give droplet_ids and/or tags"),
    async run(a, ctx) {
      await assertTargetsPermitted(ctx, { droplet_ids: a.droplet_ids ?? [], tags: a.tags ?? [] }, `adding to Firewall ${a.id}`);
      if (a.droplet_ids) await ctx.api.post(path`/firewalls/${a.id}/droplets`, { droplet_ids: a.droplet_ids });
      if (a.tags) {
        try {
          await ctx.api.post(path`/firewalls/${a.id}/tags`, { tags: a.tags });
        } catch (e) {
          if (a.droplet_ids && e instanceof ToolError) throw new ToolError(`The Droplets were added, but adding the tags then failed: ${e.message}`);
          throw e;
        }
      }
      return { id: a.id, added: { droplet_ids: a.droplet_ids ?? [], tags: a.tags ?? [] } };
    },
  }),

  defineTool({
    name: "remove_firewall_targets",
    description: "Stop applying a firewall to some Droplets, by ID and/or by tag. " + TARGETS,
    schema: z
      .strictObject({ id: firewallId, droplet_ids: dropletIds.optional(), tags: selectorTags.optional() })
      .refine(a => (a.droplet_ids?.length ?? 0) + (a.tags?.length ?? 0) > 0, "give droplet_ids and/or tags"),
    async run(a, ctx) {
      await assertTargetsPermitted(ctx, { droplet_ids: a.droplet_ids ?? [], tags: a.tags ?? [] }, `removing from Firewall ${a.id}`);
      if (a.droplet_ids) await ctx.api.delete(path`/firewalls/${a.id}/droplets`, { droplet_ids: a.droplet_ids });
      if (a.tags) {
        try {
          await ctx.api.delete(path`/firewalls/${a.id}/tags`, { tags: a.tags });
        } catch (e) {
          if (a.droplet_ids && e instanceof ToolError) throw new ToolError(`The Droplets were removed, but removing the tags then failed: ${e.message}`);
          throw e;
        }
      }
      return { id: a.id, removed: { droplet_ids: a.droplet_ids ?? [], tags: a.tags ?? [] } };
    },
  }),
];
