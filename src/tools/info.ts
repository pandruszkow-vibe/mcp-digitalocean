import { z } from "zod";
import { path } from "../do-api.js";
import { ToolError } from "../errors.js";
import * as s from "../schemas.js";
import { defineTool, getTool, listTool } from "./types.js";

// Read-only lookups: the account, this server's own policy, what there is to build with, and the resources that
// can't be tagged and therefore have no write tools here (SSH keys, reserved IPs, projects).

const projectId = z.union([s.uuid("Project ID (UUID)"), z.literal("default")]).describe("Project ID (UUID), or 'default' for the default project");

export const tools = [
  getTool("get_account", "Get information about the DigitalOcean account (email, status, droplet limit, etc.)", z.strictObject({}), () => "/account"),

  defineTool({
    name: "get_mutation_policy",
    description:
      "Show what this server will let you change, before you try. mutation_tags and mutation_name_prefixes are two separate allow-lists: an existing resource " +
      "may be changed if it carries a listed tag (exact, case-sensitive) OR its name starts with a listed prefix (case-insensitive). protected_tags (case-insensitive) win over both: " +
      "a resource carrying one is never changed. A new resource needs a listed tag or a prefixed name, and every tag you give it must be listed. A firewall is " +
      "judged by the Droplets it applies to; only an empty one counts as yours by its name. DNS records may be changed only in dns_domains. " +
      "A Spaces bucket's objects may be changed if the bucket's name has a listed prefix or it is in spaces_buckets. " +
      "If namespace is set, everything this server creates in it belongs to you and may be changed whatever its tags or name (see list_owned_resources), " +
      "and creating needs no tag or prefix. allowed_droplet_sizes and max_volume_gb are null when unrestricted.",
    readOnly: true,
    schema: z.strictObject({}),
    run: async (_args, { config, readOnly }) => ({
      namespace: config.namespace ?? null,
      mutation_tags: config.mutationAllowedTags,
      mutation_name_prefixes: config.mutationAllowedNamePrefixes,
      dns_domains: config.dnsDomains,
      spaces_buckets: config.spacesBuckets,
      spaces_configured: config.spacesKey !== undefined,
      protected_tags: config.protectedTags,
      allowed_droplet_sizes: config.allowedSizes.length > 0 ? config.allowedSizes : null,
      max_volume_gb: config.maxVolumeGb ?? null,
      user_data_allowed: config.allowUserData,
      read_only: readOnly,
    }),
  }),

  defineTool({
    name: "list_owned_resources",
    description:
      "List what this server has created in its namespace and not deleted since, including in earlier sessions: kind, ID, name and when. " +
      "Something deleted by other means (the web console, say) stays listed.",
    readOnly: true,
    schema: z.strictObject({}),
    run: async (_args, { owned }) => {
      if (owned.namespace === undefined) throw new ToolError("This server has no namespace (--namespace or DO_MCP_NAMESPACE), so it doesn't track what it creates");
      return { namespace: owned.namespace, resources: owned.list() };
    },
  }),

  getTool(
    "get_action",
    "Get the status of an action returned by a power, snapshot, rebuild, resize, attach or detach call: in-progress, completed or errored.",
    z.strictObject({ id: s.intId("Action ID") }),
    a => path`/actions/${a.id}`,
  ),

  listTool("list_sizes", "List Droplet sizes: slug, vCPUs, memory, disk, hourly and monthly price, and the regions each is available in. get_mutation_policy says if this server only allows some of them.", "/sizes"),
  listTool("list_regions", "List regions: slug, whether it is available, and the sizes and features it offers", "/regions"),
  listTool(
    "list_images",
    "List images. Public distribution and application images have a slug you can pass to create_droplet or rebuild_droplet. " +
      "Your own snapshots and custom images (private: true) are used by numeric ID, and only if they are permitted.",
    "/images",
    {
      type: z.enum(["distribution", "application"]).optional().describe("Only public images of this kind"),
      private: z.boolean().optional().describe("true: only your own snapshots and custom images"),
      tag_name: s.tagName.optional().describe("Only images carrying this tag"),
    },
  ),

  listTool("list_ssh_keys", "List all SSH keys on the account", "/account/keys"),
  getTool(
    "get_ssh_key",
    "Get details for a specific SSH key",
    z.strictObject({ id: z.union([s.intId("SSH key ID"), s.sshFingerprint]).describe("SSH key ID or MD5 fingerprint") }),
    a => path`/account/keys/${a.id}`,
  ),

  listTool("list_reserved_ips", "List all reserved (floating) IPs", "/reserved_ips"),
  getTool("get_reserved_ip", "Get details for a specific reserved IP", z.strictObject({ ip: s.ipAddress.describe("The reserved IP address") }), a => path`/reserved_ips/${a.ip}`),

  listTool("list_projects", "List all projects in the account", "/projects"),
  getTool("get_project", "Get details for a specific project", z.strictObject({ id: projectId }), a => path`/projects/${a.id}`),
  defineTool({
    name: "list_project_resources",
    readOnly: true,
    description: "List resources assigned to a project",
    schema: z.strictObject({ id: projectId, ...s.paging }),
    run: ({ id, ...query }, ctx) => ctx.api.get(path`/projects/${id}/resources`, query),
  }),
];
