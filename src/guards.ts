// Fetch-then-check helpers. A mutation may only proceed once EVERY resource it touches has been fetched and
// found to be permitted (a permitted tag, or a name with a permitted prefix, and no protected tag). Missing or
// unexpected response shapes fail closed.
import { path } from "./do-api.js";
import { ToolError, rejected } from "./errors.js";
import { assertMayMutate, mutationVerdict, protectedTagOf } from "./policy.js";
import { UUID_RE } from "./schemas.js";
import type { ToolContext } from "./tools/types.js";

/** What a rename or an untagging would turn a resource into. It must still be permitted, or the change is refused. */
type Change = (r: Tagged) => Tagged;
type Tagged = { tags?: string[] | null; name?: unknown };
export type Droplet = Tagged & { status?: unknown; features?: unknown };
export type Snapshot = Tagged & { resource_id?: unknown; resource_type?: unknown };

function unwrap<T extends Tagged>(resp: unknown, key: string, desc: string): T {
  const inner = (resp as Record<string, unknown> | null | undefined)?.[key];
  if (inner === null || typeof inner !== "object") throw new ToolError(`Unexpected API response while checking ${desc}`);
  return inner as T;
}

/**
 * Before an owned Droplet or volume is deleted: its snapshots are permitted only through it, so take them over, or
 * they would outlive every right to delete them. If listing them fails, the deletion still goes ahead.
 */
export async function adoptSnapshots(ctx: ToolContext, kind: "droplet" | "volume", id: string | number): Promise<void> {
  if (!ctx.owned.has(kind, id)) return;
  try {
    const resp = await ctx.api.get<{ snapshots?: Array<{ id?: unknown; name?: unknown }> }>(kind === "droplet" ? path`/droplets/${id}/snapshots` : path`/volumes/${id}/snapshots`, { per_page: PAGE });
    for (const s of resp?.snapshots ?? []) if (!ctx.owned.has("snapshot", s.id)) ctx.owned.add("snapshot", s.id, s.name);
  } catch (e) {
    console.error(`mcp-digitalocean: can't take over the snapshots of ${kind} ${id}:`, e instanceof Error ? e.message : e);
  }
}

/** What DigitalOcean keeps, and keeps billing, when a Droplet is deleted. Undefined if it can't be determined. */
export async function leftBehind(ctx: ToolContext, id: number): Promise<Record<string, unknown[]> | undefined> {
  try {
    const resp = await ctx.api.get<Record<string, unknown>>(path`/droplets/${id}/destroy_with_associated_resources`);
    const kinds = ["volumes", "snapshots", "volume_snapshots", "reserved_ips"];
    if (!resp || !kinds.some(k => Array.isArray(resp[k]))) return undefined;
    return Object.fromEntries(kinds.flatMap(k => (Array.isArray(resp[k]) && resp[k].length > 0 ? [[k, resp[k] as unknown[]]] : [])));
  } catch {
    return undefined;
  }
}

export async function requireDroplet(ctx: ToolContext, id: number, change?: Change): Promise<Droplet> {
  const droplet = unwrap<Droplet>(await ctx.api.get(path`/droplets/${id}`), "droplet", `Droplet ${id}`);
  assertMayMutate(droplet, ctx.config, `Droplet ${id}`, ctx.owned.has("droplet", id));
  if (change) assertMayMutate({ ...droplet, ...change(droplet) }, ctx.config, `Droplet ${id} after this change`, ctx.owned.has("droplet", id));
  return droplet;
}

export async function requireVolume(ctx: ToolContext, id: string, change?: Change): Promise<{ region?: string }> {
  const volume = unwrap<Tagged & { region?: { slug?: string } }>(await ctx.api.get(path`/volumes/${id}`), "volume", `Volume ${id}`);
  assertMayMutate(volume, ctx.config, `Volume ${id}`, ctx.owned.has("volume", id));
  if (change) assertMayMutate({ ...volume, ...change(volume) }, ctx.config, `Volume ${id} after this change`, ctx.owned.has("volume", id));
  return { region: typeof volume.region?.slug === "string" ? volume.region.slug : undefined };
}

/**
 * Provenance. A snapshot holds a copy of the Droplet or volume it was taken from, so it is also yours while that
 * source still exists and is permitted (and not protected). That is what makes snapshots usable without name
 * prefixes. Once the source is gone, only the snapshot's own tag or name counts, which is what add_tags is for.
 */
async function assertSnapshotPermitted(ctx: ToolContext, id: string | number, snap: Snapshot, desc: string): Promise<void> {
  const own = mutationVerdict(snap, ctx.config, desc, ctx.owned.has("snapshot", id));
  if (own.ok) return;
  if (own.protectedBy !== undefined) throw new ToolError(own.reason);

  const rid = String(snap.resource_id ?? "");
  let source: { kind: "Droplet" | "Volume"; apiPath: string } | undefined;
  if (snap.resource_type === "droplet" && /^\d{1,20}$/.test(rid)) source = { kind: "Droplet", apiPath: path`/droplets/${rid}` };
  if (snap.resource_type === "volume" && UUID_RE.test(rid)) source = { kind: "Volume", apiPath: path`/volumes/${rid}` };
  if (!source) throw new ToolError(own.reason);

  let resp: unknown;
  try {
    resp = await ctx.api.get(source.apiPath);
  } catch (e) {
    if (e instanceof ToolError && e.message.startsWith("DigitalOcean API error 404")) {
      throw new ToolError(`${own.reason}. The ${source.kind.toLowerCase()} it was taken from (${rid}) no longer exists.`);
    }
    throw e;
  }
  const src = unwrap<Tagged>(resp, source.kind.toLowerCase(), `${source.kind} ${rid}`);
  const v = mutationVerdict(src, ctx.config, `${source.kind} ${rid}`, ctx.owned.has(source.kind === "Droplet" ? "droplet" : "volume", rid));
  if (v.ok) return;
  throw new ToolError(`${own.reason}. It was taken from ${source.kind} ${rid}, which ${v.protectedBy !== undefined ? `is protected by the tag "${v.protectedBy}"` : "isn't permitted either"}.`);
}

export async function requireSnapshot(ctx: ToolContext, id: string, change?: Change): Promise<Snapshot> {
  const snap = unwrap<Snapshot>(await ctx.api.get(path`/snapshots/${id}`), "snapshot", `Snapshot ${id}`);
  await assertSnapshotPermitted(ctx, id, snap, `Snapshot ${id}`);
  if (change) await assertSnapshotPermitted(ctx, id, { ...snap, ...change(snap) }, `Snapshot ${id} after this change`);
  return snap;
}

/**
 * A firewall applied by tag reaches every Droplet carrying that tag, now and later. If any of them is protected, the
 * firewall must not be touched. Only runs when protected tags are configured; fails closed past MAX_PAGES.
 */
const PAGE = 200;
const MAX_PAGES = 20;
export async function assertNoProtectedDropletsWithTag(ctx: ToolContext, tag: string, desc: string): Promise<void> {
  if (ctx.config.protectedTags.length === 0) return;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const resp = await ctx.api.get<{ droplets?: Array<{ id?: unknown; tags?: string[] | null }> }>("/droplets", { tag_name: tag, page, per_page: PAGE });
    const droplets = resp?.droplets;
    if (!Array.isArray(droplets)) throw new ToolError(`Unexpected API response while listing Droplets tagged ${tag}`);
    for (const d of droplets) {
      const prot = protectedTagOf(d.tags, ctx.config);
      if (prot !== undefined) throw rejected(`${desc} would reach Droplet ${String(d.id)} through the tag "${tag}", and that Droplet is protected by the tag "${prot}"`);
    }
    if (droplets.length < PAGE) return;
  }
  throw rejected(`too many Droplets carry the tag "${tag}" to check them all for protected tags`);
}

/** A numeric image: permitted by its own tag or name, or, if it is a Droplet snapshot, by where it came from. */
export async function requireImage(ctx: ToolContext, id: number): Promise<void> {
  const image = unwrap<Tagged & { type?: unknown }>(await ctx.api.get(path`/images/${id}`), "image", `Image ${id}`);
  const own = mutationVerdict(image, ctx.config, `Image ${id}`, ctx.owned.has("snapshot", id));
  if (own.ok) return;
  if (own.protectedBy !== undefined || image.type !== "snapshot") throw new ToolError(own.reason);
  const snap = unwrap<Snapshot>(await ctx.api.get(path`/snapshots/${id}`), "snapshot", `Image ${id}`);
  await assertSnapshotPermitted(ctx, id, snap, `Image ${id}`);
}
