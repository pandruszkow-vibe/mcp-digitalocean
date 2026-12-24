# ADR 0001: How an agent is allowed to change a DigitalOcean account

- Status: accepted
- Date: 2026-12-20
- Deciders: the repository owner; drafted by Claude (Opus 5.5)
- Applies to: version 0.6.0 and later

## Context
This MCP server gives an LLM agent a DigitalOcean API token. The account it was built for also runs production: real Droplets, a production project, domains and backups. The agent must be useful (create, change and tear down its own infrastructure) without being able to touch anything else, including when its instructions come from prompt injection.

DigitalOcean has no per-resource permissions on API tokens. Token scopes are per resource *type*, so the token can only narrow the blast radius, and the server has to decide, call by call, what the agent may change. Several resource types can't carry the obvious marker, a tag: firewalls, DNS records, Spaces buckets, and Droplet snapshots at creation time.

The first version of this server, written in one pass, was reviewed and found to be unsafe. Arbitrary API paths were reachable through IDs, which exposed cluster-admin credentials and database passwords. Request bodies were forwarded verbatim. A single permitted tag next to `prod` was enough to create a resource inside production's groups. Firewalls and load balancers were gated on the wrong field. This ADR records the model that replaced it.

## Decision

### 1. Reads are unrestricted; writes are gated
Every read tool works on everything the token can see, including Spaces object contents. Only changes are gated. This is the owner's explicit choice. The cost is that anything readable can reach the model's context, and with `user_data` allowed, leave the account. Token and Spaces-key scopes are the control for that.

### 2. A resource is permitted if any allow-list matches, and a protected tag beats all of them
| Allow-list | Matches | Used for |
|---|---|---|
| `DO_MCP_MUTATION_TAGS` | a tag, exact and case-sensitive | Droplets, volumes, snapshots, images |
| `DO_MCP_MUTATION_NAME_PREFIXES` | the start of the name, case-insensitive (ASCII only), 3 to 63 characters | the same, plus firewalls (empty ones only) and Spaces buckets |
| `DO_MCP_DNS_DOMAINS` | the domain, exactly, case-insensitive | DNS records |
| `DO_MCP_SPACES_BUCKETS` | the bucket name, exactly | Spaces buckets (in addition to prefixes) |

`DO_MCP_PROTECTED_TAGS` means "never touch", and it applies even when an allow-list matches. It matches case-insensitively, because DigitalOcean treats `PROD` and `prod` as one tag and a deny must fail safe. A tag can't be both permitted and protected. Each permitted tag grants rights on its own.

### 3. Creating something can't reach into anyone else's groups
A new resource needs a permitted tag or a prefixed name, and **every** tag it carries must be permitted. In DigitalOcean, tags are selectors that firewalls and load balancers match on. A prefix never excuses a foreign tag.

### 4. Everything a request touches is checked, not just its target
Attach and detach check both the volume and the Droplet. A numeric `image` and a `snapshot_id` must themselves be permitted. Each resource is fetched and checked before any change is sent, and an unexpected response shape is refused (fail closed).

### 5. Firewalls are judged by exposure
A firewall can't be tagged. Its `tags` and `droplet_ids` select the Droplets it applies to, including Droplets tagged later (DigitalOcean's docs confirm this). The rule: **no change may alter the network rules of a Droplet that isn't permitted or is protected.**
- Create, delete and rule changes affect everything the firewall covers, so all of it must be permitted, including Droplets reached only through a tag.
- Adding or removing targets only affects those targets. An agent may attach its own Droplet to, or detach it from, anyone's firewall, but can't add or remove a production Droplet.
- A firewall that covers nothing affects nobody yet, but whoever attaches it later gets its rules, so creating, deleting or editing an empty firewall requires a permitted name prefix. Otherwise a firewall's own name never counts.

### 6. Snapshots: permission follows the data
The danger is building from a copy of production, so the source of a snapshot must be permitted, and so must any image a Droplet is built or rebuilt from. A snapshot is also permitted while the Droplet or volume it came from (`resource_id`) exists and is permitted. That makes snapshots usable without prefixes, because Droplet snapshots can't be tagged at creation. `tag_snapshot` keeps a snapshot yours after its source is deleted.

### 7. DNS and Spaces have their own allow-lists
- **DNS.** Domains can't be tagged, so `DO_MCP_DNS_DOMAINS` is the gate. The domain's own SOA and apex NS records are always refused. Zones are not created or deleted. Records are validated per type before sending.
- **Spaces.** This is S3 with its own keys. A bucket is permitted by name prefix or `DO_MCP_SPACES_BUCKETS`.
  - Everything is created private, and writes are text up to 1 MiB.
  - Presigned uploads sign the private ACL, the content type and the exact length into the URL, because the server never sees those bytes. URLs last 15 minutes by default and at most an hour.
  - There are no public ACLs and no presigned downloads.

### 8. Money is a blast radius
`DO_MCP_ALLOWED_SIZES` (a Droplet size allow-list, applied to create and resize) and `DO_MCP_MAX_VOLUME_GB` (applied to create and grow) bound what an injected instruction can spend. Both are off unless set.

### 9. Mechanics that make the rules hold
- **Strict schemas.** Every argument is validated against a schema that rejects unknown fields, and only validated arguments are sent.
- **Exact URLs.** IDs are encoded as single path segments. Both API clients refuse any URL they didn't build exactly, never follow redirects, and time out after 30 s.
- **One choke point.** `defineTool` handles validation, read-only refusal and the audit line for every tool.
- **Read-only mode.** `--read-only`, or `DO_MCP_READ_ONLY` with lenient parsing so a typo fails towards read-only. It hides write tools and refuses calls to them. Every tool carries `readOnlyHint`, defaulting to "write" so a forgotten annotation fails closed.
- **Audit log.** One stderr line per attempted change, with identifying fields only. `user_data`, rules and object bodies are never logged.
- **stdio only.** No HTTP transport, so there's no network-facing surface and no shared secret to protect. stdout carries only JSON-RPC.

### 10. The agent can see the rules
`get_mutation_policy` returns every allow-list, the protected tags, the ceilings and whether the server is read-only, without calling DigitalOcean.

## Alternatives considered
- **HTTP transport with an `X-MCP-Readonly` header**, as in GitHub's remote MCP server. Rejected: stdio was chosen, so a header has no meaning. The local equivalent is `--read-only`, as in GitHub's local server.
- **Keeping database, Kubernetes, load balancer and VPC support.** Rejected: their objects hold credentials or can't be tagged, so they can't be gated reliably.
- **A server-side ownership database.** Rejected: it's state that drifts from the account. Tags, names and provenance are visible in DigitalOcean itself.
- **"At least one permitted tag" on create.** Rejected: tags are selectors, and this was the original hole.
- **Gating Spaces object reads.** Implemented, then reverted at the owner's request (see decision 1).
- **`npx` as the launcher.** Replaced by `npm exec -y --`: on npm 9.x and 10.0 (Debian's 9.2.0), `npx` exits silently when it has to build a git package.
- **A migration shim for the old `DO_*` variable names.** Rejected as over-engineering: one user, nothing deployed.

## Consequences
- **The gate is only as trustworthy as the account.** Anyone with DigitalOcean access can tag or rename a production resource into reach. Keep prefixes specific, and protect what matters.
- **A permitted Droplet is a foothold.** It has internet access, `user_data` is on by default, and it sees whatever its VPC reaches. `DO_MCP_VPC_UUID` should name a dedicated VPC, but it stays optional by decision (2026-12-20). Without it, created Droplets go into the region's default VPC, usually shared with other workloads, and the server warns at startup. Requiring it was judged more friction than it's worth for a single-user setup.
- **A listed DNS domain or permitted bucket is fully in reach**, including mail hijack through MX records.
- **Check and change are separate requests**, so a concurrent edit between them could slip past. This is accepted as negligible.
- **Most of the newer surface has only been tested against a mocked API.** See `docs/HANDOVER.md`.
