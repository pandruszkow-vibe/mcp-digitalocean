import { z } from "zod";
import { ToolError, rejected } from "../errors.js";
import { bucketId } from "../ownership.js";
import { assertBucketPermitted } from "../policy.js";
import { BUCKET_RE, SPACES_REGION_RE } from "../schemas.js";
import { MAX_PUT_BYTES, SpacesApi, validKey } from "../spaces.js";
import { defineTool, type ToolContext } from "./types.js";

// Spaces (object storage). Buckets can't be tagged, so a bucket is permitted if its name starts with a permitted
// prefix or it is listed in DO_MCP_SPACES_BUCKETS. Reads (buckets, object names, object contents) are unrestricted,
// like every other read; only writes are gated.

const bucket = z.string().regex(BUCKET_RE, "3 to 63 lowercase letters, digits and '-'").describe("Bucket name");
const key = z.string().refine(validKey, "1 to 1024 bytes, no control characters, and no empty, '.' or '..' path segments").describe("Object key, e.g. reports/2026/summary.txt");
const region = z.string().regex(SPACES_REGION_RE, "a Spaces region such as nyc3 or ams3").optional().describe("Spaces region, e.g. nyc3. Defaults to the server's DO_MCP_SPACES_REGION.");
const contentType = z.string().regex(/^[\w.+-]+\/[\w.+-]+(?:; ?charset=[\w-]+)?$/, "a MIME type such as text/plain").default("text/plain; charset=utf-8");
const GATE = "The bucket must be permitted: its name starts with a permitted prefix, it is in DO_MCP_SPACES_BUCKETS, or the namespace created it (see get_mutation_policy).";

/** The Spaces client and the region for this call, or a clear reason why there isn't one. */
function spaces(ctx: ToolContext, requested?: string): { api: SpacesApi; region: string } {
  const { spacesKey, spacesSecret, spacesRegion } = ctx.config;
  if (!spacesKey || !spacesSecret) throw new ToolError("Spaces isn't configured on this server (DO_MCP_SPACES_KEY and DO_MCP_SPACES_SECRET)");
  const r = requested ?? spacesRegion;
  if (!r) throw new ToolError("Give a region: this server has no default (DO_MCP_SPACES_REGION)");
  return { api: new SpacesApi(spacesKey, spacesSecret), region: r };
}

/** The same for a write: the bucket must be permitted as well. */
function writable(ctx: ToolContext, a: { bucket: string; region?: string }, creating = false) {
  const region = a.region ?? ctx.config.spacesRegion;
  assertBucketPermitted(ctx.config, a.bucket, creating || (region !== undefined && ctx.owned.has("bucket", bucketId(region, a.bucket))));
  return spaces(ctx, a.region);
}

export const tools = [
  defineTool({
    name: "list_buckets",
    readOnly: true,
    description: "List Spaces buckets. Any bucket can be read; only permitted buckets can be changed (see get_mutation_policy).",
    schema: z.strictObject({ region }),
    run: (a, ctx) => {
      const { api, region } = spaces(ctx, a.region);
      return api.listBuckets(region);
    },
  }),

  defineTool({
    name: "list_objects",
    readOnly: true,
    description:
      "List object keys, sizes and dates in a bucket. With delimiter '/', keys are grouped into folders. Pass next_cursor back as cursor for the next page.",
    schema: z.strictObject({
      bucket,
      region,
      prefix: z.string().max(1024).optional().describe("Only keys starting with this"),
      delimiter: z.literal("/").optional().describe("'/' to list one folder level at a time"),
      cursor: z.string().max(4096).optional().describe("next_cursor from the previous page"),
      max_keys: z.number().int().min(1).max(1000).default(100),
    }),
    run: ({ bucket, region: r, ...query }, ctx) => {
      const { api, region } = spaces(ctx, r);
      return api.listObjects(region, bucket, query);
    },
  }),

  defineTool({
    name: "get_object",
    readOnly: true,
    description: "Read an object as text (up to 256 KiB; larger or binary objects are described, not returned). Works in any bucket.",
    schema: z.strictObject({ bucket, key, region }),
    run: (a, ctx) => {
      const { api, region } = spaces(ctx, a.region);
      return api.getObject(region, a.bucket, a.key);
    },
  }),

  defineTool({
    name: "put_object",
    description: `Write a text object (up to 1 MiB), replacing any object with the same key. Objects are always private. ${GATE}`,
    schema: z.strictObject({
      bucket,
      key,
      region,
      content: z.string().refine(c => Buffer.byteLength(c) <= MAX_PUT_BYTES, `at most ${MAX_PUT_BYTES} bytes`).describe("The object's text content"),
      content_type: contentType,
    }),
    run: (a, ctx) => {
      const { api, region } = writable(ctx, a);
      return api.putObject(region, a.bucket, a.key, a.content, a.content_type);
    },
  }),

  defineTool({
    name: "presign_upload",
    description:
      `Make a time-limited URL that lets someone else upload one object with a plain HTTP PUT. The same rules as put_object: ${GATE} ` +
      "The object will be private, and content_length (at most 1 MiB) and content_type are part of the signature, so the upload must send exactly the " +
      "returned headers and exactly that many bytes. The URL expires after expires_in seconds (default 900, at most 3600).",
    schema: z.strictObject({
      bucket,
      key,
      region,
      content_length: z.number().int().min(1).max(MAX_PUT_BYTES).describe(`Exact size of the upload in bytes, at most ${MAX_PUT_BYTES}`),
      content_type: contentType,
      expires_in: z.number().int().min(60).max(3600).default(900).describe("Seconds until the URL stops working"),
    }),
    run: (a, ctx) => {
      const { api, region } = writable(ctx, a);
      return api.presignPut(region, a.bucket, a.key, a.content_type, a.content_length, a.expires_in);
    },
  }),

  defineTool({
    name: "presign_download",
    description:
      `Make a time-limited URL with which anyone who has it can download one object, without credentials. Unlike get_object this hands the object to others, so ${GATE} ` +
      "Any size and type. It isn't checked that the object exists. The URL can't be revoked, so keep expires_in short (default 3600 seconds, at most 7 days).",
    schema: z.strictObject({ bucket, key, region, expires_in: z.number().int().min(60).max(604_800).default(3600).describe("Seconds until the URL stops working") }),
    run: (a, ctx) => {
      const { api, region } = writable(ctx, a);
      return api.presignGet(region, a.bucket, a.key, a.expires_in);
    },
  }),

  defineTool({
    name: "copy_object",
    description:
      `Copy an object, or move or rename it with move: true, replacing any object already at the destination. Any type, up to 5 GB, within one region. Both buckets must be permitted. ${GATE}`,
    schema: z.strictObject({
      bucket,
      key,
      region,
      to_bucket: bucket.optional().describe("Destination bucket. Default: the same bucket."),
      to_key: key.describe("Destination key"),
      move: z.boolean().optional().describe("Delete the original once the copy is confirmed"),
    }),
    async run(a, ctx) {
      const { api, region } = writable(ctx, a);
      const to = { bucket: a.to_bucket ?? a.bucket, key: a.to_key };
      writable(ctx, { bucket: to.bucket, region });
      if (to.bucket === a.bucket && to.key === a.key) throw new ToolError("The source and the destination are the same object");
      const copy = await api.copyObject(region, { bucket: a.bucket, key: a.key }, to);
      if (!a.move) return copy;
      try {
        await api.deleteObject(region, a.bucket, a.key);
      } catch (e) {
        if (e instanceof ToolError) throw new ToolError(`The object was copied, but deleting the original then failed: ${e.message}`);
        throw e;
      }
      return { ...copy, moved_from: { bucket: a.bucket, key: a.key } };
    },
  }),

  defineTool({
    name: "delete_object",
    description: `Delete an object. ${GATE}`,
    schema: z.strictObject({ bucket, key, region }),
    run: (a, ctx) => {
      const { api, region } = writable(ctx, a);
      return api.deleteObject(region, a.bucket, a.key);
    },
  }),

  defineTool({
    name: "create_bucket",
    description: `Create a private bucket. Its name must start with a permitted prefix or be in DO_MCP_SPACES_BUCKETS, so it is yours afterwards; in a namespace any free name will do. Bucket names are global across Spaces.`,
    schema: z.strictObject({ bucket, region }),
    async run(a, ctx) {
      const { api, region } = writable(ctx, a, ctx.owned.namespace !== undefined);
      if (ctx.owned.namespace !== undefined && !(await api.bucketIsFree(region, a.bucket))) {
        // S3 answers "created" for a bucket the account already has, which would hand it to the namespace.
        throw rejected(`bucket ${a.bucket} already exists`);
      }
      const resp = await api.createBucket(region, a.bucket);
      ctx.owned.add("bucket", bucketId(region, a.bucket), a.bucket);
      return resp;
    },
  }),

  defineTool({
    name: "delete_bucket",
    description: `Delete a bucket, immediately and permanently (the web console allows two weeks to cancel; this does not). It must be empty: delete its objects first. ${GATE}`,
    schema: z.strictObject({ bucket, region }),
    async run(a, ctx) {
      const { api, region } = writable(ctx, a);
      const resp = await api.deleteBucket(region, a.bucket);
      ctx.owned.release("bucket", bucketId(region, a.bucket));
      return resp;
    },
  }),
];
