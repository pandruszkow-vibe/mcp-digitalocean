import { z } from "zod";
import { path } from "../do-api.js";
import { ToolError } from "../errors.js";
import { assertCreateAllowed, assertSizeAllowed } from "../policy.js";
import { adoptSnapshots, leftBehind, requireDroplet, requireImage } from "../guards.js";
import * as s from "../schemas.js";
import { defineTool, getTool, listTool } from "./types.js";

const dropletId = s.intId("Droplet ID");
const byId = z.strictObject({ id: dropletId });
const hostname = z.string().regex(/^[a-zA-Z0-9.-]{1,253}$/, "must be a valid hostname");
const image = z.union([s.imageSlug, s.intId("Image or snapshot ID (must be permitted)")]);

/** Sub-lists of one Droplet: GET /droplets/{id}/<what>. */
function listOf(name: string, description: string, what: string) {
  return defineTool({
    name,
    description,
    readOnly: true,
    schema: z.strictObject({ id: dropletId, ...s.paging }),
    run: ({ id, ...query }, ctx) => ctx.api.get(`${path`/droplets/${id}`}/${what}`, query),
  });
}

const GATE = "The Droplet must be owned by the namespace, carry a permitted tag or have a permitted name prefix, and must not carry a protected tag.";
const ACTION = "Returns an action; poll it with get_action.";

/** A Droplet action: check the Droplet, then POST {type, ...extra} to its actions. */
function action(name: string, description: string, type: string, extra: z.ZodRawShape = {}) {
  return defineTool({
    name,
    description: `${description} ${GATE} ${ACTION}`,
    schema: z.strictObject({ id: dropletId, ...extra }),
    async run({ id, ...rest }, ctx) {
      await requireDroplet(ctx, id);
      return ctx.api.post(path`/droplets/${id}/actions`, { type, ...rest });
    },
  });
}

export const tools = [
  listTool("list_droplets", "List Droplets in the account", "/droplets", { tag_name: s.tagName.optional().describe("Filter by tag") }),
  getTool("get_droplet", "Get details for a specific Droplet by ID", byId, a => path`/droplets/${a.id}`),

  listOf("list_droplet_actions", "List what has been done to a Droplet, newest first: its power, resize, snapshot and other actions", "actions"),
  listOf("list_droplet_backups", "List a Droplet's automatic backups", "backups"),
  listOf("list_droplet_firewalls", "List the firewalls that apply to a Droplet, whether by its ID or by a tag", "firewalls"),

  defineTool({
    name: "create_droplet",
    description:
      "Create a new Droplet. It needs at least one permitted tag, or (if the operator allows name prefixes) a name starting with a permitted prefix; in a namespace it needs neither. Every tag in `tags` must be permitted: tags select firewalls and load balancers, so foreign tags are refused. " +
      "A numeric `image` (a snapshot or custom image) must itself be permitted; use a public slug otherwise. The size must be one this server allows. " +
      "The VPC is chosen by the server, not by the caller. `user_data` (cloud-init) is accepted unless the operator disabled it.",
    schema: z.strictObject({
      name: hostname.describe("Droplet hostname"),
      region: s.regionSlug,
      size: s.sizeSlug,
      image,
      tags: s.tagList.optional().describe("Tags to apply; every one must be a permitted mutation tag"),
      ssh_keys: z.array(z.union([s.intId("SSH key ID"), s.sshFingerprint])).max(10).optional().describe("Account SSH key IDs or fingerprints (list_ssh_keys). Without one, or access set up in user_data, there may be no way to log in."),
      backups: z.boolean().optional(),
      ipv6: z.boolean().optional(),
      monitoring: z.boolean().optional(),
      user_data: z.string().refine(u => Buffer.byteLength(u) <= 65_536, "at most 64 KiB").optional().describe("Cloud-init user data (rejected only if the operator set DO_MCP_ALLOW_USER_DATA=false)"),
    }),
    async run(a, ctx) {
      assertCreateAllowed(a, ctx.config);
      assertSizeAllowed(ctx.config, a.size);
      if (a.user_data !== undefined && !ctx.config.allowUserData) throw new ToolError("user_data is disabled on this server (DO_MCP_ALLOW_USER_DATA=false)");
      if (typeof a.image === "number") await requireImage(ctx, a.image);
      // The schema is strict, so `a` holds only the fields above; the VPC is always the operator's.
      const resp = await ctx.api.post<{ droplet?: { id?: unknown } }>("/droplets", { ...a, vpc_uuid: ctx.config.vpcUuid });
      ctx.owned.add("droplet", resp?.droplet?.id, a.name);
      return resp;
    },
  }),

  defineTool({
    name: "delete_droplet",
    description: `Delete a Droplet, permanently. Its volumes, snapshots and reserved IPs are kept and still billed; the result lists them as left_behind. ${GATE}`,
    schema: byId,
    async run({ id }, ctx) {
      await requireDroplet(ctx, id);
      const left = await leftBehind(ctx, id);
      await adoptSnapshots(ctx, "droplet", id);
      await ctx.api.delete(path`/droplets/${id}`);
      ctx.owned.release("droplet", id);
      if (!left) return { deleted: true, id, note: "Couldn't determine what this leaves behind: check list_volumes and list_snapshots, which are billed separately." };
      return { deleted: true, id, left_behind: left, ...(Object.keys(left).length > 0 ? { note: "These still exist and are still billed." } : {}) };
    },
  }),

  action("reboot_droplet", "Reboot a Droplet.", "reboot"),
  action("power_cycle_droplet", "Power a Droplet off and on again (hard: like pulling the plug). For one that no longer responds to reboot_droplet.", "power_cycle"),
  action("power_on_droplet", "Power on a Droplet.", "power_on"),
  action("power_off_droplet", "Power off a Droplet (hard shutdown).", "power_off"),
  action("shutdown_droplet", "Gracefully shut down a Droplet.", "shutdown"),

  action(
    "snapshot_droplet",
    "Take a snapshot of a Droplet. The snapshot is yours for as long as this Droplet exists and is permitted. " +
      "To keep it after deleting the Droplet, give it a name with a permitted prefix, or tag it with add_tags once it has finished.",
    "snapshot",
    { name: s.snapshotName },
  ),

  defineTool({
    name: "rebuild_droplet",
    description:
      `Rebuild a Droplet from an image or snapshot: this ERASES the Droplet's disk and replaces it with the image. ${GATE} ` +
      `A numeric \`image\` (a snapshot or custom image) must itself be permitted, so a snapshot of something outside the sandbox can't be restored into it. ${ACTION}`,
    schema: z.strictObject({ id: dropletId, image }),
    async run({ id, image }, ctx) {
      await requireDroplet(ctx, id);
      if (typeof image === "number") await requireImage(ctx, image);
      return ctx.api.post(path`/droplets/${id}/actions`, { type: "rebuild", image });
    },
  }),

  defineTool({
    name: "resize_droplet",
    description:
      `Change a Droplet's size (CPU and memory). ${GATE} The new size must be one this server allows (see get_mutation_policy and list_sizes). ` +
      "The Droplet must be off: DigitalOcean would otherwise power it off by itself, without warning, so shut it down first and wait for that action with get_action. " +
      `disk: true also grows the disk, which is permanent: a disk can never shrink, so you could not resize down again afterwards. ${ACTION}`,
    schema: z.strictObject({ id: dropletId, size: s.sizeSlug, disk: z.boolean().optional().describe("Also grow the disk (permanent). Default false.") }),
    async run({ id, size, disk }, ctx) {
      const droplet = await requireDroplet(ctx, id);
      assertSizeAllowed(ctx.config, size);
      if (droplet.status !== "off") {
        throw new ToolError(
          `Droplet ${id} is ${typeof droplet.status === "string" ? droplet.status : "not off"}, and resizing would power it off without warning. ` +
            "Shut it down with shutdown_droplet (or power_off_droplet), wait for that action to complete with get_action, then resize.",
        );
      }
      return ctx.api.post(path`/droplets/${id}/actions`, { type: "resize", size, disk: disk ?? false });
    },
  }),

  defineTool({
    name: "rename_droplet",
    description: `Rename a Droplet in DigitalOcean. The hostname inside it doesn't change. ${GATE} That must still hold under the new name. ${ACTION}`,
    schema: z.strictObject({ id: dropletId, name: hostname.describe("New name") }),
    async run({ id, name }, ctx) {
      await requireDroplet(ctx, id, () => ({ name }));
      return ctx.api.post(path`/droplets/${id}/actions`, { type: "rename", name });
    },
  }),

  defineTool({
    name: "enable_droplet_ipv6",
    description: `Turn on IPv6 for a Droplet. The Droplet must be off. It can't be turned off again, and the network inside the Droplet still has to be configured for it. ${GATE} ${ACTION}`,
    schema: byId,
    async run({ id }, ctx) {
      const droplet = await requireDroplet(ctx, id);
      if (droplet.status !== "off") throw new ToolError(`Droplet ${id} must be off to enable IPv6: use shutdown_droplet, wait for that action with get_action, then try again`);
      return ctx.api.post(path`/droplets/${id}/actions`, { type: "enable_ipv6" });
    },
  }),

  defineTool({
    name: "set_droplet_backups",
    description:
      `Turn a Droplet's automatic backups on or off, or change their schedule. Backups cost extra. Without a plan, DigitalOcean's default schedule applies. ${GATE} ${ACTION}`,
    schema: z
      .strictObject({
        id: dropletId,
        enabled: z.boolean(),
        plan: z.enum(["daily", "weekly"]).optional(),
        weekday: z.enum(["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]).optional().describe("Weekly plan only"),
        hour: z.number().int().min(0).max(23).optional().describe("Hour (UTC) at which the 4-hour backup window starts: 0, 4, 8, 12, 16 or 20"),
      })
      .refine(a => a.enabled || !(a.plan ?? a.weekday ?? a.hour !== undefined), "a schedule only makes sense with enabled: true")
      .refine(a => a.plan !== undefined || (a.weekday === undefined && a.hour === undefined), "weekday and hour need a plan")
      .refine(a => a.weekday === undefined || a.plan === "weekly", "weekday is for the weekly plan"),
    async run({ id, enabled, ...policy }, ctx) {
      const droplet = await requireDroplet(ctx, id);
      const on = Array.isArray(droplet.features) && droplet.features.includes("backups");
      if (!enabled) return ctx.api.post(path`/droplets/${id}/actions`, { type: "disable_backups" });
      if (on && !policy.plan) return { id, note: "Backups are already on; give a plan to change the schedule." };
      return ctx.api.post(path`/droplets/${id}/actions`, { type: on ? "change_backup_policy" : "enable_backups", ...(policy.plan ? { backup_policy: policy } : {}) });
    },
  }),
];
