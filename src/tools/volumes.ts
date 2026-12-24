import { z } from "zod";
import { path } from "../do-api.js";
import { assertAllPermitted, assertCreateAllowed, assertVolumeSize } from "../policy.js";
import { adoptSnapshots, requireDroplet, requireSnapshot, requireVolume } from "../guards.js";
import * as s from "../schemas.js";
import { defineTool, getTool, listTool } from "./types.js";

const volumeId = s.uuid("Volume ID (UUID)");
const volumeName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "lowercase letters, digits and '-' only");
const gigabytes = z.number().int().min(1).max(16_000);
const GATE = "The volume must be permitted (owned by the namespace, or a permitted tag or name prefix, and no protected tag).";

/** Attach or detach: both sides are checked before anything is sent; the region comes from the volume, not the caller. */
function volumeAction(name: string, description: string, type: "attach" | "detach") {
  return defineTool({
    name,
    description: `${description} BOTH the volume and the Droplet must be permitted (owned by the namespace, or a permitted tag or name prefix, and no protected tag).`,
    schema: z.strictObject({ id: volumeId, droplet_id: s.intId("Droplet ID") }),
    async run({ id, droplet_id }, ctx) {
      const { region } = await requireVolume(ctx, id);
      await requireDroplet(ctx, droplet_id);
      return ctx.api.post(path`/volumes/${id}/actions`, { type, droplet_id, region });
    },
  });
}

export const tools = [
  listTool("list_volumes", "List block storage volumes", "/volumes", {
    region: s.regionSlug.optional().describe("Filter by region slug"),
    name: volumeName.optional().describe("Filter by volume name"),
  }),
  getTool("get_volume", "Get details for a specific block storage volume", z.strictObject({ id: volumeId }), a => path`/volumes/${a.id}`),

  defineTool({
    name: "create_volume",
    description:
      "Create a block storage volume. It needs at least one permitted tag, or (if the operator allows name prefixes) a name starting with a permitted prefix; in a namespace it needs neither. " +
      "Every tag in `tags` must be permitted, the size must be within this server's limit, and a `snapshot_id` (restore from snapshot) must itself be permitted.",
    schema: z.strictObject({
      name: volumeName.regex(/^[a-z]/, "must start with a letter"),
      region: s.regionSlug,
      size_gigabytes: gigabytes.describe("Size in GiB"),
      tags: s.tagList.optional().describe("Every tag must be a permitted mutation tag"),
      description: z.string().max(1000).optional(),
      filesystem_type: z.enum(["ext4", "xfs"]).optional().describe("Format the new volume with this. Without it the volume is blank (unless it comes from a snapshot) and must be formatted on the Droplet before use."),
      snapshot_id: s.uuid("Volume snapshot to restore from (must be permitted)").optional(),
    }),
    async run(a, ctx) {
      assertCreateAllowed(a, ctx.config);
      assertVolumeSize(ctx.config, a.size_gigabytes);
      if (a.snapshot_id) await requireSnapshot(ctx, a.snapshot_id);
      const resp = await ctx.api.post<{ volume?: { id?: unknown } }>("/volumes", a); // strict schema: `a` holds only the fields above
      ctx.owned.add("volume", resp?.volume?.id, a.name);
      return resp;
    },
  }),

  defineTool({
    name: "delete_volume",
    description: `Delete a block storage volume. ${GATE}`,
    schema: z.strictObject({ id: volumeId }),
    async run({ id }, ctx) {
      await requireVolume(ctx, id);
      await adoptSnapshots(ctx, "volume", id);
      await ctx.api.delete(path`/volumes/${id}`);
      ctx.owned.release("volume", id);
      return { deleted: true, id };
    },
  }),

  defineTool({
    name: "snapshot_volume",
    description:
      `Take a snapshot of a block storage volume. ${GATE} The snapshot is yours for as long as this volume exists and is permitted; ` +
      "give it a permitted tag (or a prefixed name) to keep it after that. Every tag in `tags` must be permitted.",
    schema: z.strictObject({ id: volumeId, name: s.snapshotName, tags: s.tagList.optional().describe("Every tag must be a permitted mutation tag") }),
    async run({ id, ...snapshot }, ctx) {
      await requireVolume(ctx, id);
      assertAllPermitted(snapshot.tags ?? [], ctx.config.mutationAllowedTags, "the new snapshot");
      const resp = await ctx.api.post<{ snapshot?: { id?: unknown } }>(path`/volumes/${id}/snapshots`, snapshot);
      ctx.owned.add("snapshot", resp?.snapshot?.id, snapshot.name);
      return resp;
    },
  }),

  defineTool({
    name: "resize_volume",
    description:
      `Grow a block storage volume to size_gigabytes. Volumes can only grow. ${GATE} The size must be within this server's limit ` +
      "(max_volume_gb in get_mutation_policy). Returns an action; the filesystem inside still has to be grown on the Droplet.",
    schema: z.strictObject({ id: volumeId, size_gigabytes: gigabytes.describe("New size in GiB") }),
    async run({ id, size_gigabytes }, ctx) {
      const { region } = await requireVolume(ctx, id);
      assertVolumeSize(ctx.config, size_gigabytes);
      return ctx.api.post(path`/volumes/${id}/actions`, { type: "resize", size_gigabytes, region });
    },
  }),

  volumeAction("attach_volume", "Attach a volume to a Droplet.", "attach"),
  volumeAction("detach_volume", "Detach a volume from a Droplet.", "detach"),
];
