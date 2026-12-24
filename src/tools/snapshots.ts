import { z } from "zod";
import { path } from "../do-api.js";
import { ToolError } from "../errors.js";
import { requireSnapshot, type Snapshot } from "../guards.js";
import * as s from "../schemas.js";
import { defineTool, getTool, listTool } from "./types.js";

// Volume snapshots have UUID ids; Droplet snapshots have numeric ids.
const snapshotId = z
  .string()
  .regex(/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{1,20})$/i, "must be a snapshot UUID or numeric ID")
  .describe("Snapshot ID");
function assertDropletSnapshot(snap: Snapshot, id: string, done: string): void {
  if (snap.resource_type !== "droplet") throw new ToolError(`Snapshot ${id} isn't a Droplet snapshot, and DigitalOcean only lets those be ${done}`);
}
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
    name: "rename_snapshot",
    description: "Rename a Droplet snapshot (DigitalOcean can't rename volume snapshots). The snapshot must be permitted, and still be under the new name.",
    schema: z.strictObject({ id: snapshotId, name: s.snapshotName }),
    async run({ id, name }, ctx) {
      assertDropletSnapshot(await requireSnapshot(ctx, id, () => ({ name })), id, "renamed");
      return ctx.api.put(path`/images/${id}`, { name });
    },
  }),

  defineTool({
    name: "copy_snapshot_to_region",
    description:
      "Make a Droplet snapshot available in one more region, so that Droplets can be created from it there. It keeps its ID, and each region is billed. " +
      "Volume snapshots can't be copied. The snapshot must be permitted. Returns an action; poll it with get_action.",
    schema: z.strictObject({ id: snapshotId, region: s.regionSlug }),
    async run({ id, region }, ctx) {
      assertDropletSnapshot(await requireSnapshot(ctx, id), id, "copied to another region");
      return ctx.api.post(path`/images/${id}/actions`, { type: "transfer", region });
    },
  }),
];
