import { AwsV4Signer } from "aws4fetch";
import { ToolError } from "./errors.js";
import { maybeDone, readBody, readText, send } from "./http.js";

// DigitalOcean Spaces speaks the S3 API, not the DigitalOcean API: separate host per region, separate access key,
// requests signed with AWS Signature V4 and answered in XML. This client covers the handful of calls the tools use.
// Like the DigitalOcean client, it never follows redirects, times out, and refuses any URL it didn't build exactly.

const SERVICE = "Spaces";
const MAX_XML_BYTES = 4_000_000;
export const MAX_GET_BYTES = 256 * 1024;
export const MAX_PUT_BYTES = 1024 * 1024;

/**
 * Object keys: 1 to 1024 bytes of UTF-8 without control characters or unpaired surrogates (which UTF-8 can't carry).
 * No "." or ".." segments, which a URL parser would rewrite into a different key, and no empty ones, except that a key
 * may end in one "/": the web console creates such an object for every folder.
 */
export function validKey(key: string): boolean {
  if (key === "" || Buffer.byteLength(key) > 1024 || /[\x00-\x1f\x7f]|\p{Surrogate}/u.test(key)) return false;
  return key.replace(/(?<=.)\/$/, "").split("/").every(seg => seg !== "" && seg !== "." && seg !== "..");
}

const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function url(region: string, bucket?: string, key?: string, query: Record<string, string | number | undefined> = {}): string {
  const origin = `https://${region}.digitaloceanspaces.com`;
  const pathname = "/" + (bucket ?? "") + (key ? "/" + key.split("/").map(rfc3986).join("/") : "");
  const u = new URL(origin + pathname);
  if (u.origin !== origin || u.pathname !== pathname) throw new Error(`refusing non-canonical Spaces URL for ${bucket}/${key}`);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, String(v));
  // A space must be %20: "+" means a space only to some servers, and the signature is computed over %20.
  u.search = u.search.replace(/\+/g, "%20");
  return u.toString();
}

// Minimal XML reading: the S3 responses used here are flat and well-known.
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()]!,
  );
const blocks = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map(m => m[1]!);
const field = (xml: string, tag: string) => {
  const b = blocks(xml, tag)[0];
  return b === undefined ? undefined : decode(b);
};

export class SpacesApi {
  constructor(
    private readonly accessKeyId: string,
    private readonly secretAccessKey: string,
  ) {}

  private async call(method: string, region: string, target: string, headers: Record<string, string> = {}, body?: string): Promise<Response> {
    const signed = await new AwsV4Signer({ method, url: target, headers, body, accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey, service: "s3", region, allHeaders: true }).sign();
    const response = await send(SERVICE, signed.url.toString(), { method, headers: signed.headers, body });
    if (!response.ok) {
      const text = await readText(SERVICE, method, response, MAX_XML_BYTES);
      const detail = [field(text, "Code"), field(text, "Message")].filter(Boolean).join(": ").slice(0, 500);
      throw new ToolError(`Spaces error ${response.status}${detail ? ": " + detail : ""}${response.status >= 500 ? maybeDone(method) : ""}`);
    }
    return response;
  }

  private async xml(method: string, region: string, target: string): Promise<string> {
    const response = await this.call(method, region, target);
    return readText(SERVICE, method, response, MAX_XML_BYTES);
  }

  async listBuckets(region: string) {
    const xml = await this.xml("GET", region, url(region));
    return blocks(xml, "Bucket").map(b => ({ name: field(b, "Name"), created: field(b, "CreationDate") }));
  }

  async listObjects(region: string, bucket: string, q: { prefix?: string; delimiter?: string; cursor?: string; max_keys?: number }) {
    const xml = await this.xml("GET", region, url(region, bucket, undefined, { "list-type": 2, prefix: q.prefix, delimiter: q.delimiter, "continuation-token": q.cursor, "max-keys": q.max_keys }));
    return {
      objects: blocks(xml, "Contents").map(c => ({ key: field(c, "Key"), size: Number(field(c, "Size")), last_modified: field(c, "LastModified") })),
      folders: blocks(xml, "CommonPrefixes").map(p => field(p, "Prefix")),
      next_cursor: field(xml, "IsTruncated") === "true" ? field(xml, "NextContinuationToken") : null,
    };
  }

  /** Text up to MAX_GET_BYTES is returned; anything larger or not UTF-8 is described, not returned. */
  async getObject(region: string, bucket: string, key: string) {
    const response = await this.call("GET", region, url(region, bucket, key));
    const meta = { bucket, key, content_type: response.headers.get("content-type"), size: Number(response.headers.get("content-length") ?? NaN), last_modified: response.headers.get("last-modified") };
    if (meta.size > MAX_GET_BYTES) {
      await response.body?.cancel();
      return { ...meta, text: null, note: `larger than ${MAX_GET_BYTES} bytes, so the content isn't returned` };
    }
    // The announced size can be missing, or be the compressed one, so the limit is enforced while reading too.
    const bytes = await readBody(SERVICE, "GET", response, MAX_GET_BYTES);
    if (!bytes) return { ...meta, size: null, text: null, note: `larger than ${MAX_GET_BYTES} bytes, so the content isn't returned` };
    try {
      return { ...meta, size: bytes.length, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch {
      return { ...meta, size: bytes.length, text: null, note: "not UTF-8 text, so the content isn't returned" };
    }
  }

  /** Always private: nothing written here is ever made public. */
  async putObject(region: string, bucket: string, key: string, content: string, contentType: string) {
    const response = await this.call("PUT", region, url(region, bucket, key), { "content-type": contentType, "x-amz-acl": "private" }, content);
    return { bucket, key, size: Buffer.byteLength(content), etag: response.headers.get("etag") };
  }

  /**
   * A presigned PUT URL. The ACL, content type and exact length are signed, so an upload with any other value for
   * them is refused by Spaces: whoever holds the URL can only write this key, privately, this many bytes, until expiry.
   */
  async presignPut(region: string, bucket: string, key: string, contentType: string, contentLength: number, expiresIn: number) {
    const headers = { "content-type": contentType, "content-length": String(contentLength), "x-amz-acl": "private" };
    const target = url(region, bucket, key, { "X-Amz-Expires": expiresIn });
    const signed = await new AwsV4Signer({ method: "PUT", url: target, headers, accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey, service: "s3", region, signQuery: true, allHeaders: true }).sign();
    return {
      url: signed.url.toString(),
      method: "PUT",
      headers: { "Content-Type": contentType, "Content-Length": String(contentLength), "x-amz-acl": "private" },
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
    };
  }

  /** A presigned GET URL: whoever holds it can download this one object until it expires. */
  async presignGet(region: string, bucket: string, key: string, expiresIn: number) {
    const target = url(region, bucket, key, { "X-Amz-Expires": expiresIn });
    const signed = await new AwsV4Signer({ method: "GET", url: target, accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey, service: "s3", region, signQuery: true }).sign();
    return { url: signed.url.toString(), method: "GET", expires_at: new Date(Date.now() + expiresIn * 1000).toISOString() };
  }

  /** Copy inside one region, keeping the content type. The copy is private, like everything written here. */
  async copyObject(region: string, from: { bucket: string; key: string }, to: { bucket: string; key: string }) {
    const source = new URL(url(region, from.bucket, from.key)).pathname;
    const response = await this.call("PUT", region, url(region, to.bucket, to.key), { "x-amz-copy-source": source, "x-amz-acl": "private" });
    // S3 can answer 200 and still report a failure in the body, so only an ETag counts as success.
    const xml = await readText(SERVICE, "PUT", response, MAX_XML_BYTES);
    const etag = field(xml, "ETag");
    if (!etag) throw new ToolError(`Spaces didn't confirm the copy${field(xml, "Code") ? ": " + field(xml, "Code") : ""}${maybeDone("PUT")}`);
    return { bucket: to.bucket, key: to.key, etag };
  }

  async deleteObject(region: string, bucket: string, key: string) {
    await this.call("DELETE", region, url(region, bucket, key));
    return { deleted: true, bucket, key };
  }

  /** Whether the name is free as far as this key can tell. Anything but a clear 404 counts as taken or unknown. */
  async bucketIsFree(region: string, bucket: string): Promise<boolean> {
    try {
      await this.call("GET", region, url(region, bucket, undefined, { "list-type": 2, "max-keys": 1 }));
      return false;
    } catch (e) {
      if (e instanceof ToolError && e.message.startsWith("Spaces error 404")) return true;
      throw e;
    }
  }

  async createBucket(region: string, bucket: string) {
    await this.call("PUT", region, url(region, bucket), { "x-amz-acl": "private" });
    return { created: true, bucket, region };
  }

  /** Spaces refuses to delete a bucket that still has objects in it. */
  async deleteBucket(region: string, bucket: string) {
    await this.call("DELETE", region, url(region, bucket));
    return { deleted: true, bucket, region };
  }
}
