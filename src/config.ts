import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { BUCKET_RE, SPACES_REGION_RE, UUID_RE } from "./schemas.js";

export interface Config {
  /** Tags that grant mutation rights. Every tag listed here authorises changes on its own. */
  mutationAllowedTags: string[];
  /** Names starting with one of these count as permitted too, for resources that can't be tagged from the web console. */
  mutationAllowedNamePrefixes: string[];
  /** Resources carrying one of these tags are never changed, whatever else matches. Deny wins over allow. Case-insensitive. */
  protectedTags: string[];
  /** If non-empty, create_droplet only accepts these size slugs. Empty means any size. */
  allowedSizes: string[];
  /** If set, the largest volume create_volume will make, in GiB. */
  maxVolumeGb?: number;
  /** Domains (DNS zones) whose records may be changed. Lowercase; matched exactly, case-insensitively. */
  dnsDomains: string[];
  /** Spaces (S3) access key and secret; both or neither. Without them the Spaces tools refuse. */
  spacesKey?: string;
  spacesSecret?: string;
  /** Default region for Spaces calls that don't name one, e.g. nyc3. */
  spacesRegion?: string;
  /** Buckets that may be changed, in addition to those whose name has a permitted prefix. */
  spacesBuckets: string[];
  /** If set, every created Droplet is placed in this VPC; the model cannot choose one. */
  vpcUuid?: string;
  /** Whether create_droplet may pass cloud-init `user_data`. Default true; set DO_MCP_ALLOW_USER_DATA=false to forbid it. */
  allowUserData: boolean;
  /** Isolation mode: what this server creates belongs to this namespace and may be changed, whatever its tags or name. */
  namespace?: string;
  /** Where the record of what each namespace owns is kept. */
  stateDir: string;
  /** Read-only mode (--read-only or DO_MCP_READ_ONLY): write tools are neither listed nor callable. */
  readOnly: boolean;
}

/** Lowercase, because it names a file and some file systems ignore case. */
const NAMESPACE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const TAG_RE = /^[A-Za-z0-9:_-]{1,255}$/;
/** 3 to 63 characters, so a one-letter slip cannot match most of an account. */
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,62}$/;
const SIZE_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,63}$/;

/**
 * "Relaxed" boolean, as GitHub's MCP server parses its read-only switch: empty, false, 0, no, off, n and f are
 * false, ANYTHING ELSE is true. Used for DO_MCP_READ_ONLY so that a typo fails towards read-only.
 */
export function relaxedBool(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return !["", "false", "0", "no", "off", "n", "f"].includes(raw.trim().toLowerCase());
}

function strictBool(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  throw new Error(`${name} must be "true" or "false"`);
}

/** A DigitalOcean token must be usable as an HTTP header value; this also rejects pasted multi-line junk. */
export function parseToken(raw: string | undefined): string {
  const token = raw?.trim();
  if (!token) throw new Error("DO_MCP_API_TOKEN is required");
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("DO_MCP_API_TOKEN contains whitespace or non-printable characters");
  return token;
}

type Env = Record<string, string | undefined>;

/** A comma-separated variable: trimmed, empty entries dropped, de-duplicated, and every entry checked. */
function list(env: Env, name: string, valid: RegExp, what: string, normalise = (v: string) => v): string[] {
  const values = [...new Set((env[name] ?? "").split(",").map(v => normalise(v.trim())).filter(Boolean))];
  for (const v of values) if (!valid.test(v)) throw new Error(`${name}: invalid ${what} "${v}"`);
  return values;
}

export function loadConfig(env: Env = process.env): Config {
  const readOnly = relaxedBool(env.DO_MCP_READ_ONLY);
  const TAG = "tag (letters, digits, ':', '_' and '-' only)";

  const mutationAllowedTags = list(env, "DO_MCP_MUTATION_TAGS", TAG_RE, TAG);
  const mutationAllowedNamePrefixes = list(env, "DO_MCP_MUTATION_NAME_PREFIXES", PREFIX_RE, "prefix (3 to 63 characters: letters, digits, '.', '_' and '-', starting with a letter or digit)")
    // prefixes match case-insensitively, so "MCP-" and "mcp-" are the same prefix
    .filter((p, i, all) => all.findIndex(q => q.toLowerCase() === p.toLowerCase()) === i);
  const dnsDomains = list(env, "DO_MCP_DNS_DOMAINS", DOMAIN_RE, "domain", d => d.toLowerCase().replace(/\.$/, ""));
  const spacesBuckets = list(env, "DO_MCP_SPACES_BUCKETS", BUCKET_RE, "bucket name");
  const namespace = env.DO_MCP_NAMESPACE?.trim() || undefined;
  if (namespace !== undefined && !NAMESPACE_RE.test(namespace)) throw new Error("DO_MCP_NAMESPACE (or --namespace) must be 1 to 63 lowercase letters, digits, '_' and '-', starting with a letter or digit");
  const xdg = env.XDG_STATE_HOME?.trim();
  const stateDir = env.DO_MCP_STATE_DIR?.trim() || join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state"), "mcp-digitalocean");
  if (!isAbsolute(stateDir)) throw new Error("DO_MCP_STATE_DIR must be an absolute path ('~' isn't expanded)");

  if (mutationAllowedTags.length + mutationAllowedNamePrefixes.length + dnsDomains.length + spacesBuckets.length === 0 && !namespace && !readOnly) {
    throw new Error("DO_MCP_MUTATION_TAGS and/or DO_MCP_MUTATION_NAME_PREFIXES (or DO_MCP_NAMESPACE, DO_MCP_DNS_DOMAINS, DO_MCP_SPACES_BUCKETS) is required, unless read-only");
  }

  const spacesKey = env.DO_MCP_SPACES_KEY?.trim() || undefined;
  const spacesSecret = env.DO_MCP_SPACES_SECRET?.trim() || undefined;
  if (!spacesKey !== !spacesSecret) throw new Error("set both DO_MCP_SPACES_KEY and DO_MCP_SPACES_SECRET, or neither");
  for (const [name, v] of [["DO_MCP_SPACES_KEY", spacesKey], ["DO_MCP_SPACES_SECRET", spacesSecret]] as const) {
    if (v !== undefined && !/^[\x21-\x7e]+$/.test(v)) throw new Error(`${name} contains whitespace or non-printable characters`);
  }
  const spacesRegion = env.DO_MCP_SPACES_REGION?.trim() || undefined;
  if (spacesRegion !== undefined && !SPACES_REGION_RE.test(spacesRegion)) throw new Error("DO_MCP_SPACES_REGION must be a Spaces region such as nyc3 or ams3");

  const protectedTags = list(env, "DO_MCP_PROTECTED_TAGS", TAG_RE, TAG);
  const both = protectedTags.find(t => mutationAllowedTags.some(m => m.toLowerCase() === t.toLowerCase()));
  if (both) throw new Error(`"${both}" is in both DO_MCP_MUTATION_TAGS and DO_MCP_PROTECTED_TAGS; a tag can't be both`);

  const allowedSizes = list(env, "DO_MCP_ALLOWED_SIZES", SIZE_RE, "size slug");

  const rawMax = env.DO_MCP_MAX_VOLUME_GB?.trim();
  if (rawMax && (!/^\d{1,5}$/.test(rawMax) || +rawMax < 1 || +rawMax > 16_000)) throw new Error("DO_MCP_MAX_VOLUME_GB must be a whole number of GiB from 1 to 16000");
  const maxVolumeGb = rawMax ? +rawMax : undefined;

  const vpcUuid = env.DO_MCP_VPC_UUID?.trim() || undefined;
  if (vpcUuid !== undefined && !UUID_RE.test(vpcUuid)) throw new Error("DO_MCP_VPC_UUID must be a UUID");
  if (vpcUuid === "00000000-0000-0000-0000-000000000000") {
    throw new Error("DO_MCP_VPC_UUID is still the README's all-zero placeholder. Put your VPC's UUID there, or remove the variable.");
  }

  return {
    mutationAllowedTags,
    mutationAllowedNamePrefixes,
    dnsDomains,
    protectedTags,
    allowedSizes,
    maxVolumeGb,
    spacesKey,
    spacesSecret,
    spacesRegion,
    spacesBuckets,
    vpcUuid,
    allowUserData: strictBool("DO_MCP_ALLOW_USER_DATA", env.DO_MCP_ALLOW_USER_DATA, true),
    namespace,
    stateDir,
    readOnly,
  };
}
