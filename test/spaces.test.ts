import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AwsV4Signer } from "aws4fetch";
import { setup, text, type Reply } from "./helpers.js";
import { loadConfig } from "../src/config.js";

let t: ReturnType<typeof setup> | undefined;
afterEach(() => t?.restore());

const KEY = "DO00EXAMPLEKEY";
const SECRET = "s3cr3t-never-on-the-wire";
const SP = { DO_MCP_MUTATION_NAME_PREFIXES: "mcp-", DO_MCP_SPACES_KEY: KEY, DO_MCP_SPACES_SECRET: SECRET, DO_MCP_SPACES_REGION: "ams3", DO_MCP_SPACES_BUCKETS: "team-data" };

const xmlBuckets = `<?xml version="1.0"?><ListAllMyBucketsResult><Buckets><Bucket><Name>mcp-scratch</Name><CreationDate>2026-12-01T10:00:00.000Z</CreationDate></Bucket><Bucket><Name>prod-backups</Name><CreationDate>2025-01-01T00:00:00.000Z</CreationDate></Bucket></Buckets></ListAllMyBucketsResult>`;
const xmlObjects = `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;2</NextContinuationToken><Contents><Key>notes/a &amp; b.txt</Key><Size>12</Size><LastModified>2026-12-01T10:00:00.000Z</LastModified></Contents><CommonPrefixes><Prefix>notes/old/</Prefix></CommonPrefixes></ListBucketResult>`;
const router = (m: string, p: string): Reply | undefined => {
  if (m === "GET" && p === "/") return { text: xmlBuckets };
  if (m === "GET" && (p.startsWith("/mcp-scratch?list-type=2") || p.startsWith("/prod-backups?list-type=2"))) return { text: xmlObjects };
  if (m === "GET" && p === "/mcp-scratch/hello.txt") return { text: "hello world", headers: { "content-type": "text/plain", "content-length": "11" } };
  if (m === "GET" && p === "/mcp-scratch/big.bin") return { text: "x", headers: { "content-type": "application/octet-stream", "content-length": "999999999" } };
  if (m === "GET" && p === "/mcp-scratch/blob") return { bytes: new Uint8Array([0xff, 0xfe, 0x00]), headers: { "content-type": "application/octet-stream" } };
  if (m === "GET" && p === "/mcp-scratch/missing") return { status: 404, text: "<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>" };
  if (m === "PUT") return { status: 200, text: "", headers: { etag: '"abc"' } };
  if (m === "DELETE") return { status: 204 };
};
const sent = () => t!.calls.map(c => `${c.method} ${c.host}${c.path}`);
const header = (i: number, name: string) => new Headers(t!.calls[i]!.init.headers).get(name);

describe("Spaces: request signing", () => {
  test("the signer reproduces AWS's published Signature V4 example", async () => {
    const signed = await new AwsV4Signer({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      headers: { Range: "bytes=0-9", "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      service: "s3",
      region: "us-east-1",
      datetime: "20130524T000000Z",
      allHeaders: true,
    }).sign();
    assert.match(signed.headers.get("authorization")!, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  });
  test("requests go to the region's endpoint, signed for s3 in that region; the secret never leaves", async () => {
    t = setup(router, SP);
    await t.call("list_buckets", {});
    await t.call("list_buckets", { region: "nyc3" });
    assert.deepEqual(sent(), ["GET ams3.digitaloceanspaces.com/", "GET nyc3.digitaloceanspaces.com/"]);
    assert.match(header(0, "authorization")!, new RegExp(`^AWS4-HMAC-SHA256 Credential=${KEY}/\\d{8}/ams3/s3/aws4_request`));
    assert.equal(t.calls[0]!.init.redirect, "error");
    for (const c of t.calls) assert.ok(!JSON.stringify([...new Headers(c.init.headers)]).includes(SECRET) && !c.path.includes(SECRET));
  });
});

describe("Spaces: config", () => {
  test("key and secret come together, region and bucket names are checked, buckets alone are enough to start", () => {
    assert.throws(() => loadConfig({ ...SP, DO_MCP_SPACES_SECRET: "" }), /both DO_MCP_SPACES_KEY and DO_MCP_SPACES_SECRET, or neither/);
    assert.throws(() => loadConfig({ ...SP, DO_MCP_SPACES_REGION: "us-east-1" }), /DO_MCP_SPACES_REGION/);
    assert.throws(() => loadConfig({ ...SP, DO_MCP_SPACES_BUCKETS: "Bad_Bucket" }), /invalid bucket name/);
    assert.throws(() => loadConfig({ ...SP, DO_MCP_SPACES_SECRET: "has space" }), /whitespace/);
    assert.deepEqual(loadConfig({ DO_MCP_SPACES_BUCKETS: "team-data" }).spacesBuckets, ["team-data"]);
  });
  test("without keys, every Spaces tool says so and sends nothing", async () => {
    t = setup(router, { DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" });
    for (const [tool, args] of [["list_buckets", { region: "nyc3" }], ["get_object", { bucket: "mcp-scratch", key: "a" }], ["put_object", { bucket: "mcp-scratch", key: "a", content: "x" }]] as const) {
      assert.match(text(await t.call(tool, args)), /Spaces isn't configured/, tool);
    }
    assert.equal(t.calls.length, 0);
  });
  test("no region anywhere is a clear error", async () => {
    t = setup(router, { ...SP, DO_MCP_SPACES_REGION: "" });
    assert.match(text(await t.call("list_buckets", {})), /Give a region/);
  });
});

describe("Spaces: reads are unrestricted, changes are gated", () => {
  test("list_buckets and list_objects parse the XML, including entities and paging", async () => {
    t = setup(router, SP);
    assert.deepEqual(JSON.parse(text(await t.call("list_buckets", {}))), [
      { name: "mcp-scratch", created: "2026-12-01T10:00:00.000Z" },
      { name: "prod-backups", created: "2025-01-01T00:00:00.000Z" },
    ]);
    const r = JSON.parse(text(await t.call("list_objects", { bucket: "prod-backups", prefix: "notes/", delimiter: "/" }))); // names of a non-permitted bucket: allowed
    assert.deepEqual(r, { objects: [{ key: "notes/a & b.txt", size: 12, last_modified: "2026-12-01T10:00:00.000Z" }], folders: ["notes/old/"], next_cursor: "tok&2" });
    assert.equal(t.calls[1]!.path, "/prod-backups?list-type=2&prefix=notes%2F&delimiter=%2F&max-keys=100");
  });
  test("get_object: reads any bucket, permitted or not", async () => {
    t = setup(router, SP);
    assert.deepEqual(JSON.parse(text(await t.call("get_object", { bucket: "mcp-scratch", key: "hello.txt" }))), {
      bucket: "mcp-scratch", key: "hello.txt", content_type: "text/plain", size: 11, last_modified: null, text: "hello world",
    });
    await t.call("get_object", { bucket: "prod-backups", key: "db.sql" });
    assert.deepEqual(sent(), ["GET ams3.digitaloceanspaces.com/mcp-scratch/hello.txt", "GET ams3.digitaloceanspaces.com/prod-backups/db.sql"]);
  });
  test("get_object: large or binary objects are described, not returned; missing ones give the S3 error", async () => {
    t = setup(router, SP);
    assert.match(JSON.parse(text(await t.call("get_object", { bucket: "mcp-scratch", key: "big.bin" }))).note, /larger than/);
    assert.match(JSON.parse(text(await t.call("get_object", { bucket: "mcp-scratch", key: "blob" }))).note, /not UTF-8/);
    assert.equal(text(await t.call("get_object", { bucket: "mcp-scratch", key: "missing" })), "Spaces error 404: NoSuchKey: The specified key does not exist.");
  });
  test("put_object: permitted by prefix or allowlist, always private, body sent as given", async () => {
    t = setup(router, SP);
    assert.equal((await t.call("put_object", { bucket: "mcp-scratch", key: "notes/hello world.txt", content: "hi" })).isError, undefined);
    assert.equal((await t.call("put_object", { bucket: "team-data", key: "x.json", content: "{}", content_type: "application/json" })).isError, undefined);
    assert.deepEqual(sent(), ["PUT ams3.digitaloceanspaces.com/mcp-scratch/notes/hello%20world.txt", "PUT ams3.digitaloceanspaces.com/team-data/x.json"]);
    assert.equal(t.calls[0]!.body, "hi");
    assert.equal(header(0, "x-amz-acl"), "private");
    assert.equal(header(0, "content-type"), "text/plain; charset=utf-8");
    assert.equal(header(1, "content-type"), "application/json");
    assert.match(text(await t.call("put_object", { bucket: "prod-backups", key: "x", content: "pwned" })), /not permitted/);
    assert.equal(t.calls.length, 2);
  });
  test("keys and sizes are validated before anything is sent", async () => {
    t = setup(router, SP);
    for (const key of ["", "a/../b", "./a", "a//b", "/a", "/", "a//", "\ud800", "line\nbreak", "x".repeat(1025)]) {
      assert.match(text(await t.call("put_object", { bucket: "mcp-scratch", key, content: "x" })), /Invalid arguments/, JSON.stringify(key));
    }
    assert.match(text(await t.call("put_object", { bucket: "mcp-scratch", key: "big", content: "x".repeat(1024 * 1024 + 1) })), /Invalid arguments/);
    assert.match(text(await t.call("put_object", { bucket: "mcp-scratch", key: "a", content: "x", content_type: "text/html\r\nX-Evil: 1" })), /Invalid arguments/);
    assert.equal(t.calls.length, 0);
  });
  test("delete_object, create_bucket and delete_bucket are gated the same way", async () => {
    t = setup(router, SP);
    assert.equal((await t.call("delete_object", { bucket: "mcp-scratch", key: "hello.txt" })).isError, undefined);
    assert.equal((await t.call("create_bucket", { bucket: "mcp-new", region: "fra1" })).isError, undefined);
    assert.equal((await t.call("delete_bucket", { bucket: "team-data" })).isError, undefined);
    assert.deepEqual(sent(), ["DELETE ams3.digitaloceanspaces.com/mcp-scratch/hello.txt", "PUT fra1.digitaloceanspaces.com/mcp-new", "DELETE ams3.digitaloceanspaces.com/team-data"]);
    assert.equal(header(1, "x-amz-acl"), "private");
    for (const [tool, args] of [["delete_object", { bucket: "prod-backups", key: "db.sql" }], ["create_bucket", { bucket: "someone-else" }], ["delete_bucket", { bucket: "prod-backups" }]] as const) {
      assert.match(text(await t.call(tool, args)), /not permitted/, tool);
    }
    assert.equal(t.calls.length, 3);
  });
  test("read-only mode keeps every read and hides the writes", async () => {
    t = setup(router, { ...SP, DO_MCP_READ_ONLY: "true" });
    assert.equal((await t.call("get_object", { bucket: "mcp-scratch", key: "hello.txt" })).isError, undefined);
    assert.match(text(await t.call("put_object", { bucket: "mcp-scratch", key: "a", content: "x" })), /not available in read-only mode/);
  });
  test("get_mutation_policy says which buckets and whether Spaces is configured; never the key", async () => {
    t = setup(router, SP);
    const p = JSON.parse(text(await t.call("get_mutation_policy", {})));
    assert.deepEqual([p.spaces_buckets, p.spaces_configured], [["team-data"], true]);
    assert.ok(!text(await t.call("get_mutation_policy", {})).includes(KEY));
  });
});

describe("Spaces: presign_upload", () => {
  const args = { bucket: "mcp-scratch", key: "uploads/report 1.pdf", content_length: 2048, content_type: "application/pdf" };
  test("a signed PUT URL for exactly this key, private, this type and length, expiring; nothing is sent", async () => {
    t = setup(router, SP);
    const r = JSON.parse(text(await t.call("presign_upload", args)));
    assert.equal(t.calls.length, 0);
    const u = new URL(r.url);
    assert.equal(u.origin + u.pathname, "https://ams3.digitaloceanspaces.com/mcp-scratch/uploads/report%201.pdf");
    const q = u.searchParams;
    assert.equal(q.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.match(q.get("X-Amz-Credential")!, new RegExp(`^${KEY}/\\d{8}/ams3/s3/aws4_request$`));
    assert.equal(q.get("X-Amz-Expires"), "900");
    assert.equal(q.get("X-Amz-SignedHeaders"), "content-length;content-type;host;x-amz-acl");
    assert.match(q.get("X-Amz-Signature")!, /^[0-9a-f]{64}$/);
    assert.ok(!r.url.includes(SECRET));
    assert.deepEqual(r.headers, { "Content-Type": "application/pdf", "Content-Length": "2048", "x-amz-acl": "private" });
    assert.equal(r.method, "PUT");
    assert.ok(Math.abs(Date.parse(r.expires_at) - Date.now() - 900_000) < 5_000);
    // Re-signing the same request at the URL's own timestamp gives the same signature.
    const again = await new AwsV4Signer({
      method: "PUT",
      url: `https://ams3.digitaloceanspaces.com/mcp-scratch/uploads/report%201.pdf?X-Amz-Expires=900`,
      headers: { "content-type": "application/pdf", "content-length": "2048", "x-amz-acl": "private" },
      accessKeyId: KEY, secretAccessKey: SECRET, service: "s3", region: "ams3", signQuery: true, allHeaders: true, datetime: q.get("X-Amz-Date")!,
    }).sign();
    assert.equal(again.url.searchParams.get("X-Amz-Signature"), q.get("X-Amz-Signature"));
  });
  test("same rules as put_object: permitted bucket, valid key, at most 1 MiB; plus an expiry limit", async () => {
    t = setup(router, SP);
    assert.match(text(await t.call("presign_upload", { ...args, bucket: "prod-backups" })), /bucket prod-backups is not permitted/);
    assert.equal((await t.call("presign_upload", { ...args, bucket: "team-data", expires_in: 3600 })).isError, undefined);
    for (const bad of [{ key: "a/../b" }, { content_length: 1024 * 1024 + 1 }, { content_length: 0 }, { expires_in: 30 }, { expires_in: 7200 }, { content_type: "text/html\r\nX: 1" }]) {
      assert.match(text(await t.call("presign_upload", { ...args, ...bad })), /Invalid arguments/, JSON.stringify(bad));
    }
    assert.equal(t.calls.length, 0);
  });
  test("hidden in read-only mode, and refused without Spaces keys", async () => {
    t = setup(router, { ...SP, DO_MCP_READ_ONLY: "true" });
    assert.match(text(await t.call("presign_upload", args)), /not available in read-only mode/);
    t.restore();
    t = setup(router, { DO_MCP_MUTATION_NAME_PREFIXES: "mcp-" });
    assert.match(text(await t.call("presign_upload", args)), /Spaces isn't configured/);
  });
});
