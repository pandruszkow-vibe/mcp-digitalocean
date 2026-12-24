import { z } from "zod";
import { path } from "../do-api.js";
import { ToolError } from "../errors.js";
import { assertAllPermitted } from "../policy.js";
import { requireSnapshot } from "../guards.js";
import * as s from "../schemas.js";
import { defineTool, getTool, listTool } from "./types.js";

// Volume snapshots have UUID ids; Droplet snapshots have numeric ids.
const snapshotId = z
  .string()
  .regex(/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{1,20})$/i, "must be a snapshot UUID or numeric ID")
  .describe("Snapshot ID");
const byId = z.strictObject({ id: snapshotId });

export const tools = [
  listTool("list_snapshots", "List snapshots. Optionally filter by resource type.", "/snapshots", {
    resource_type: z.enum(["droplet", "volume"]).optional().describe("Filter by snapshot source type"),
  }),
  getTool("get_snapshot", "Get details for a specific snapshot", byId, a => path`/snapshots/${a.id}`),

  defineTool({
    name: "delete_snapshot",
    description: "Delete a snapshot. The snapshot must be permitted: owned by the namespace, a permitted tag or name prefix, or taken from a Droplet or volume that still exists and is permitted. No protected tag.",
    schema: byId,
    async run({ id }, ctx) {
      await requireSnapshot(ctx, id);
      await ctx.api.delete(path`/snapshots/${id}`);
      ctx.owned.release("snapshot", id);
      return { deleted: true, id };
    },
  }),

  defineTool({
    name: "tag_snapshot",
    description:
      "Add permitted tags to a snapshot that is yours: tagged, prefixed, or taken from a Droplet or volume that is permitted. " +
      "A snapshot that is only yours through its source stops being yours when that source is deleted, so tag it first.",
    schema: z.strictObject({ id: snapshotId, tags: s.tagList.describe("Every tag must be a permitted mutation tag") }),
    async run({ id, tags }, ctx) {
      const snap = await requireSnapshot(ctx, id);
      assertAllPermitted(tags, ctx.config.mutationAllowedTags, `the tags for Snapshot ${id}`);
      const resource_type = snap.resource_type === "droplet" ? "image" : snap.resource_type === "volume" ? "volume_snapshot" : undefined;
      if (!resource_type) throw new ToolError(`Unexpected API response: Snapshot ${id} has no known source type`);
      for (const tag of tags) {
        const body = { resources: [{ resource_id: String(id), resource_type }] };
        try {
          await ctx.api.post(path`/tags/${tag}/resources`, body);
        } catch (e) {
          // A tag has to exist before it can be applied. Create it once and retry; any other error is passed on.
          if (!(e instanceof ToolError && e.message.startsWith("DigitalOcean API error 404"))) throw e;
          await ctx.api.post("/tags", { name: tag });
          await ctx.api.post(path`/tags/${tag}/resources`, body);
        }
      }
      return { id, tagged: tags };
    },
  }),
];
