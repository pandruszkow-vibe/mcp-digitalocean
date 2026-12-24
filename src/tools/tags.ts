import { z } from "zod";
import { path } from "../do-api.js";
import { ToolError } from "../errors.js";
import { requireDroplet, requireSnapshot, requireVolume } from "../guards.js";
import { assertAllPermitted } from "../policy.js";
import * as s from "../schemas.js";
import { defineTool, type ToolContext } from "./types.js";

// Tagging existing resources. Only permitted tags can be added or removed, so a protected tag can't be taken off, and
// a resource must still be permitted afterwards, so an agent can't lock itself out of something it made.

const target = {
  resource_type: z.enum(["droplet", "volume", "snapshot"]),
  id: z.union([s.intId("Droplet ID"), z.string().regex(/^(?:\d{1,15}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i, "must be a numeric ID or a UUID")]).describe("ID of the Droplet, volume or snapshot"),
  tags: s.tagList.describe("Every tag must be a permitted mutation tag"),
};
type Target = { resource_type: "droplet" | "volume" | "snapshot"; id: string | number; tags: string[] };

/** Check the resource, before and after the change, and return it as the tags API names it. */
async function resource(ctx: ToolContext, { resource_type, id, tags }: Target, removing: boolean) {
  assertAllPermitted(tags, ctx.config.mutationAllowedTags, `changing the tags of ${resource_type} ${id}`);
  const after = removing ? (r: { tags?: string[] | null }) => ({ tags: (r.tags ?? []).filter(t => !tags.includes(t)) }) : undefined;
  const numeric = /^\d+$/.test(String(id));
  if (resource_type === "droplet") {
    if (!numeric) throw new ToolError("A Droplet ID is a number");
    await requireDroplet(ctx, Number(id), after);
    return { resource_id: String(id), resource_type: "droplet" };
  }
  if (resource_type === "volume") {
    if (numeric) throw new ToolError("A volume ID is a UUID");
    await requireVolume(ctx, String(id), after);
    return { resource_id: String(id), resource_type: "volume" };
  }
  const snap = await requireSnapshot(ctx, String(id), after);
  const type = snap.resource_type === "droplet" ? "image" : snap.resource_type === "volume" ? "volume_snapshot" : undefined;
  if (!type) throw new ToolError(`Unexpected API response: Snapshot ${id} has no known source type`);
  return { resource_id: String(id), resource_type: type };
}

const isMissing = (e: unknown) => e instanceof ToolError && e.message.startsWith("DigitalOcean API error 404");

export const tools = [
  defineTool({
    name: "add_tags",
    description:
      "Add permitted tags to a Droplet, volume or snapshot that is permitted. Firewalls that select a tag start applying to a Droplet that gets it. " +
      "A snapshot that is only yours through its source stops being yours when that source is deleted, so tag it first.",
    schema: z.strictObject(target),
    async run(a, ctx) {
      const body = { resources: [await resource(ctx, a, false)] };
      for (const tag of a.tags) {
        try {
          await ctx.api.post(path`/tags/${tag}/resources`, body);
        } catch (e) {
          // A tag has to exist before it can be applied. Create it once and retry; any other error is passed on.
          if (!isMissing(e)) throw e;
          await ctx.api.post("/tags", { name: tag });
          await ctx.api.post(path`/tags/${tag}/resources`, body);
        }
      }
      return { resource_type: a.resource_type, id: a.id, added: a.tags };
    },
  }),

  defineTool({
    name: "remove_tags",
    description:
      "Remove permitted tags from a Droplet, volume or snapshot. It must still be permitted without them (another permitted tag, a name prefix, or the namespace). " +
      "Firewalls that select a tag stop applying to a Droplet that loses it.",
    schema: z.strictObject(target),
    async run(a, ctx) {
      const body = { resources: [await resource(ctx, a, true)] };
      for (const tag of a.tags) await ctx.api.delete(path`/tags/${tag}/resources`, body);
      return { resource_type: a.resource_type, id: a.id, removed: a.tags };
    },
  }),
];
