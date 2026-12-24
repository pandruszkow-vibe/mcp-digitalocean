import { ToolError, rejected } from "./errors.js";
import type { Config } from "./config.js";

// Pure policy helpers. Tags and name prefixes are two independent allow-lists, and a resource is "permitted" if EITHER
// matches, or if this server created it in its namespace (isolation mode). Tags: exact, case-sensitive string comparison. Name prefixes: case-insensitive (ASCII), anchored at the
// start, for things that can't be tagged from the web console. A protected tag beats both: deny wins over allow. It matches
// case-insensitively, because DigitalOcean shows "PROD" and "prod" as one tag and a deny must not fail on capitals.

type Rules = Pick<Config, "mutationAllowedTags" | "mutationAllowedNamePrefixes" | "protectedTags" | "namespace">;
type Named = { tags?: readonly string[] | null; name?: unknown };

/** ASCII-only lowercasing: prefixes are ASCII, and this keeps Unicode case-folding quirks out of the comparison. */
const lower = (s: string) => s.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
export const hasPermittedPrefix = (name: unknown, rules: Pick<Config, "mutationAllowedNamePrefixes">) =>
  typeof name === "string" && rules.mutationAllowedNamePrefixes.some(p => lower(name).startsWith(lower(p)));
const carriesPermittedTag = (tags: Named["tags"], allowed: readonly string[]) => Array.isArray(tags) && tags.some(t => allowed.includes(t));

/** The first protected tag a resource carries, if any. */
export const protectedTagOf = (tags: Named["tags"], rules: Pick<Config, "protectedTags">) =>
  Array.isArray(tags) ? tags.find(t => rules.protectedTags.some(p => lower(p) === lower(t))) : undefined;

const permitted = (r: Rules) =>
  r.mutationAllowedNamePrefixes.length > 0
    ? `Permitted tags: ${r.mutationAllowedTags.join(", ") || "(none)"}. Permitted name prefixes: ${r.mutationAllowedNamePrefixes.join(", ")}`
    : `Permitted: ${r.mutationAllowedTags.join(", ") || "(none)"}`;

export type Verdict = { ok: true } | { ok: false; protectedBy?: string; reason: string };

/** Existing resource: not protected, and it is owned, carries a permitted tag, or has a name starting with a permitted prefix. */
export function mutationVerdict(resource: Named, rules: Rules, desc: string, owned: boolean): Verdict {
  const prot = protectedTagOf(resource.tags, rules);
  if (prot !== undefined) return { ok: false, protectedBy: prot, reason: `Mutation rejected: ${desc} is protected by the tag "${prot}"` };
  if (owned || carriesPermittedTag(resource.tags, rules.mutationAllowedTags) || hasPermittedPrefix(resource.name, rules)) return { ok: true };
  const prefixes = rules.mutationAllowedNamePrefixes.length > 0 ? " and its name does not start with a permitted prefix" : "";
  const ns = rules.namespace ? ` and it wasn't created in namespace ${rules.namespace}` : "";
  return { ok: false, reason: `Mutation rejected: ${desc} has no permitted tags${prefixes}${ns}. ${permitted(rules)}` };
}

export function assertMayMutate(resource: Named, rules: Rules, desc: string, owned: boolean): void {
  const v = mutationVerdict(resource, rules, desc, owned);
  if (!v.ok) throw new ToolError(v.reason);
}

/** Cost ceilings: an allowlist of Droplet sizes, and a cap on volume size. Both are off unless configured. */
export function assertSizeAllowed(config: Pick<Config, "allowedSizes">, size: string): void {
  if (config.allowedSizes.length > 0 && !config.allowedSizes.includes(size)) {
    throw rejected(`size ${size} is not allowed here. Allowed sizes: ${config.allowedSizes.join(", ")}`);
  }
}
export function assertVolumeSize(config: Pick<Config, "maxVolumeGb">, gigabytes: number): void {
  if (config.maxVolumeGb !== undefined && gigabytes > config.maxVolumeGb) {
    throw rejected(`${gigabytes} GiB is over this server's limit of ${config.maxVolumeGb} GiB per volume`);
  }
}

/**
 * Tags that a request would attach or select. Tags are selectors in DigitalOcean (firewalls, load balancers and
 * trusted sources match on them), so one permitted tag plus a foreign one would pull the new resource into
 * somebody else's group. Therefore EVERY tag must be permitted.
 */
export function assertAllPermitted(tags: readonly string[], allowed: readonly string[], what: string): void {
  const bad = tags.filter(t => !allowed.includes(t));
  if (bad.length > 0) {
    throw rejected(`${what} uses tags that are not permitted: [${bad.join(", ")}]. Permitted: ${allowed.join(", ") || "(none)"}`);
  }
}

/**
 * New resource: every tag it asks for must be permitted (a matching name never excuses a foreign tag), and it needs
 * at least one permitted tag, a name that starts with a permitted prefix, or a namespace that will own it.
 */
export function assertCreateAllowed(req: { name?: string; tags?: readonly string[] }, rules: Rules, what = "the new resource"): void {
  const tags = req.tags ?? [];
  assertAllPermitted(tags, rules.mutationAllowedTags, what);
  if (tags.length === 0 && !rules.namespace && !hasPermittedPrefix(req.name, rules)) {
    const orName = rules.mutationAllowedNamePrefixes.length > 0 ? " or a name starting with a permitted prefix" : "";
    throw rejected(`resource must be created with at least one permitted tag${orName}. ${permitted(rules)}`);
  }
}

/** A bucket can't be tagged, so its name decides (a permitted prefix, or listed in DO_MCP_SPACES_BUCKETS), or the namespace that created it. */
export function assertBucketPermitted(config: Pick<Config, "mutationAllowedNamePrefixes" | "spacesBuckets">, bucket: string, owned: boolean): void {
  if (owned || hasPermittedPrefix(bucket, config) || config.spacesBuckets.includes(bucket)) return;
  throw rejected(
    `bucket ${bucket} is not permitted: its name doesn't start with a permitted prefix and it isn't in DO_MCP_SPACES_BUCKETS. ` +
      `Allowed buckets: ${config.spacesBuckets.join(", ") || "(none)"}. Permitted name prefixes: ${config.mutationAllowedNamePrefixes.join(", ") || "(none)"}`,
  );
}
