# mcp-digitalocean
MCP server for DigitalOcean where the model can only change things that carry a tag you choose. Everything is readable.

## Motivation
A full-access DigitalOcean token is too much to hand to an LLM. This server puts a tag in front of every write: the model can create resources only with your tags, and can change or delete only resources that already carry one. Reads are unrestricted.

Databases, Kubernetes, load balancers and VPCs are not supported. Their API objects either hold credentials or can't be tagged, and I couldn't gate them reliably. Earlier versions had them; the git history shows why they went.

## Installation
There isn't one. `npm exec` fetches the repo from GitHub, compiles it and runs it, so the MCP client config below is all you need. It wants Node 20 or newer (I've only tested 22) and `git` on your `PATH`.

## Configuration
| Variable | Required | Description |
|---|---|---|
| `DO_MCP_API_TOKEN` | yes | DigitalOcean personal access token. Use a scoped one, see below. |
| `DO_MCP_MUTATION_TAGS` | at least one allow-list, unless read-only | Comma-separated tags the model may mutate, e.g. `ai-managed,sandbox`. Letters, digits, `:`, `_` and `-`. Matched exactly, case-sensitively. Each tag grants rights on its own: a resource carrying only `sandbox` is just as deletable as one carrying both. |
| `DO_MCP_MUTATION_NAME_PREFIXES` | at least one allow-list, unless read-only | Comma-separated name prefixes the model may mutate, e.g. `mcp-,AI.Dev.`, for resources you can't tag from the web console. Matched case-insensitively at the start of the name, 3 to 63 characters of letters, digits, `.`, `_` and `-`. Independent of the tags: a resource is permitted if **either** matches. |
| `DO_MCP_DNS_DOMAINS` | no | Comma-separated domains whose DNS records the model may create, change and delete, e.g. `example.com`. Matched exactly and case-insensitively, so `example.com` doesn't open `sub.example.com` or `evil-example.com`; list each zone you mean. Domains can't be tagged, so this list is the only gate for DNS. |
| `DO_MCP_SPACES_KEY`, `DO_MCP_SPACES_SECRET` | for Spaces | A Spaces access key and its secret (Spaces uses its own keys, not the API token). Both or neither; without them the Spaces tools refuse. If your account can limit a key to particular buckets, do that too. |
| `DO_MCP_SPACES_REGION` | no | Default region for Spaces calls that don't name one, e.g. `ams3`. |
| `DO_MCP_SPACES_BUCKETS` | no | Comma-separated buckets whose objects the model may change, on top of buckets whose name starts with a permitted prefix. Buckets can't be tagged, so names are the gate. |
| `DO_MCP_PROTECTED_TAGS` | no | Comma-separated tags that mean "never touch", e.g. `do-not-delete`. A resource carrying one is never changed, whatever else matches, and nothing may be built from it. A firewall that reaches such a Droplet, even through a tag, is untouchable too. A tag can't be both permitted and protected. Matched case-insensitively, unlike permitted tags: DigitalOcean treats `PROD` and `prod` as one tag, and a deny shouldn't fail on capitals. |
| `DO_MCP_ALLOWED_SIZES` | no | Comma-separated Droplet size slugs `create_droplet` may use, e.g. `s-1vcpu-512mb-10gb,s-1vcpu-1gb`. Unset means any size, including GPU Droplets that cost tens of dollars an hour. |
| `DO_MCP_MAX_VOLUME_GB` | no | The largest volume `create_volume` may make, in GiB (1 to 16000). Unset means DigitalOcean's own limit. |
| `DO_MCP_VPC_UUID` | no, but set it | Every created Droplet goes into this VPC and the model can't pick another. The all-zero placeholder in the example below is refused at startup. If unset, Droplets land in the region's default VPC, which is usually shared with your other workloads. A warning is printed at startup. |
| `DO_MCP_ALLOW_USER_DATA` | no | Defaults to `true`. Set `false` to make `create_droplet` refuse cloud-init `user_data`. |
| `DO_MCP_READ_ONLY` | no | Same as `--read-only`, see below. |
| `DO_MCP_NAMESPACE` | no | Same as `--namespace NAME`: isolation mode, see below. Counts as an allow-list, so tags and prefixes become optional. |
| `DO_MCP_STATE_DIR` | no | Where the namespaces' records are kept. An absolute path; defaults to `$XDG_STATE_HOME/mcp-digitalocean` or `~/.local/state/mcp-digitalocean`. |

## Usage
```json
{
  "mcpServers": {
    "digitalocean": {
      "command": "npm",
      "args": ["exec", "-y", "--", "git+https://github.com/pandruszkow-vibe/mcp-digitalocean.git"],
      "env": {
        "DO_MCP_API_TOKEN": "dop_v1_...",
        "DO_MCP_MUTATION_TAGS": "ai-managed,sandbox",
        "DO_MCP_MUTATION_NAME_PREFIXES": "mcp-,AI.Dev.",
        "DO_MCP_PROTECTED_TAGS": "do-not-delete",
        "DO_MCP_VPC_UUID": "00000000-0000-0000-0000-000000000000"
      }
    }
  }
}
```

The tags (`ai-managed`, `sandbox`), name prefixes (`mcp-`, `AI.Dev.`) and protected tag (`do-not-delete`) above are the ones I use, so swap in your own. Nothing is permitted by default: with neither variable set the server refuses to start, unless it's read-only.

The first start is slow because it clones and compiles; npm caches the result. This runs whatever is on `main`, with your DigitalOcean token in its environment. To freeze it, pin a commit: `git+https://github.com/pandruszkow-vibe/mcp-digitalocean.git#<commit>`.

It's `npm exec` and not `npx` on purpose. On npm 9 and 10.0 (Debian packages 9.2), `npx` can't build a git package: it exits after a few seconds without printing anything, so your MCP client just reports the server closing. `npm exec` works on every npm I tried.

Or leave `DO_MCP_API_TOKEN` out of the config and export it in the shell that starts your MCP client.

## Read-only mode
Read/write is the default. Pass `--read-only` and the server lists only the 32 read tools. The 41 that change something aren't just hidden: calling one anyway is refused before any request is made. Neither `DO_MCP_MUTATION_TAGS` nor `DO_MCP_MUTATION_NAME_PREFIXES` is needed in this mode.

```json
"args": ["exec", "-y", "--", "git+https://github.com/pandruszkow-vibe/mcp-digitalocean.git", "--read-only"]
```

`DO_MCP_READ_ONLY=true` does the same, and `--read-only` wins over `DO_MCP_READ_ONLY=false`. The env var is parsed the way GitHub's MCP server parses its read-only switch: empty, `false`, `0`, `no`, `off`, `n` and `f` mean off, anything else means on, so a typo fails towards read-only. Unknown arguments are an error, so `--readonly` isn't silently ignored.

GitHub's remote server does this with an `X-MCP-Readonly` request header. A header needs an HTTP transport and this server only speaks stdio, so the argument and the env var are the local equivalent (GitHub's own local server uses `--read-only` and `GITHUB_READ_ONLY`). Every tool also carries the MCP `readOnlyHint` annotation for clients that use it. That is only a hint. The enforcement is the filtering above.

## Isolation mode
```json
"args": ["exec", "-y", "--", "git+https://github.com/pandruszkow-vibe/mcp-digitalocean.git", "--namespace", "blue"]
```

With a namespace, the server remembers what it creates. Droplets, volumes, volume snapshots, firewalls and buckets made through it belong to the namespace and stay writable until they're deleted, whatever their tags or names, including after a restart. With no tags or prefixes configured, that's all the agent can change: everything else in the account is read-only to it. Creating needs no tag or prefix.

Namespaces don't see into each other, so give each project or agent its own. You pick the namespace, not the model: there's no tool to switch. `list_owned_resources` shows what the current one owns.

- Tags and prefixes, if you set them, work as before, on top. Protected tags, size limits and the VPC pin still apply to owned resources.
- Owning a firewall doesn't let the agent change the rules of a Droplet it doesn't own.
- DNS isn't covered. Records still need `DO_MCP_DNS_DOMAINS`, which opens the whole domain.
- A Droplet snapshot is writable through its Droplet. When the agent deletes the Droplet, the namespace takes over its snapshots first.
- `create_bucket` refuses a name that already exists. S3 can answer "created" for a bucket you already have, which would hand it to the agent.

The record is `<namespace>.jsonl` in `DO_MCP_STATE_DIR`: one line per creation or deletion, by ID. Several copies of the server can share it. It's the only proof of ownership, so:
- Losing the file means the agent loses its rights, and you clean up by hand.
- Anything that can write to the file can grant itself any resource. Don't give the agent another tool that can edit it.
- If a create times out but went through anyway, it isn't recorded.
- A bucket that you delete and recreate outside this server, with the same name and region, still counts as owned.

## What it can do
| Resource | Reads | Writes |
|---|---|---|
| Droplets | yes, also their actions, backups and firewalls | create, delete, rename, tag, reboot, power on/off, power cycle, shutdown, resize, snapshot, rebuild from an image or snapshot, turn backups on or off or reschedule them, turn on IPv6 |
| Volumes | yes | create (also from a snapshot), delete, tag, attach, detach, grow, snapshot |
| Snapshots | yes | delete, tag; Droplet snapshots also: rename, copy to another region |
| Firewalls | yes | create, rename, delete, add and remove rules, add and remove the Droplets and tags it applies to |
| Sizes, regions, images, actions | yes | none |
| DNS records | yes | create, change, delete, in domains listed in `DO_MCP_DNS_DOMAINS` |
| SSH keys | yes | none |
| Reserved IPs | yes | none |
| Projects and their resources | yes | none |
| Spaces (object storage) | yes: buckets, object names and contents | write, copy, move and delete objects, presigned upload and download URLs, create and delete buckets, in permitted buckets |
| Account | yes | none |
| This server's own policy | `get_mutation_policy`, `list_owned_resources` | none |

SSH keys, reserved IPs and projects can't be tagged in DigitalOcean, so there is nothing to gate on and no write tools for them. Domains can't be tagged either, so DNS has its own allowlist. Domains themselves aren't created or deleted here, only their records.

## How the gate works
An agent can ask what it may touch with `get_mutation_policy`. It returns the permitted tags and the permitted name prefixes as two separate lists, the protected tags, the cost ceilings and whether the server is read-only, and it makes no DigitalOcean call. It's a read tool, so it's there in `--read-only` mode too. With the config above it answers:

```json
{
  "namespace": null,
  "mutation_tags": ["ai-managed", "sandbox"],
  "mutation_name_prefixes": ["mcp-", "AI.Dev."],
  "dns_domains": [],
  "spaces_buckets": [],
  "spaces_configured": false,
  "protected_tags": ["do-not-delete"],
  "allowed_droplet_sizes": null,
  "max_volume_gb": null,
  "user_data_allowed": true,
  "read_only": false
}
```

**Creating.** The new resource needs a permitted tag, or a name that starts with a permitted prefix. Every tag you pass must be in `DO_MCP_MUTATION_TAGS`, and that holds even when the name matches a prefix: in DigitalOcean tags are selectors (firewalls and load balancers pick their targets by tag), so a stray `prod` tag would pull the new resource into production's groups. A prefix lets you skip tagging. It never lets in a foreign tag.

**Changing or deleting.** The resource is fetched first and must carry a permitted tag **or** have a name starting with a permitted prefix. Tags and prefixes are separate lists and either one is enough. A protected tag beats both. If the response looks wrong the call fails rather than proceeding.

**DNS goes by domain name.** A record can be created, changed or deleted only in a domain listed in `DO_MCP_DNS_DOMAINS`. Inside one, every record is fair game except the domain's own SOA and apex NS records: DigitalOcean manages those, and changing them can take the whole domain offline. That includes moving another NS record to the apex. Updates send only the fields that change, and every record is checked against its type first (an A record needs IPv4, an MX a priority, an SRV priority, port and weight, a CAA flags and tag), so a malformed record fails with a clear message instead of a DigitalOcean 422.

**Spaces goes by bucket name.** Spaces (object storage) speaks the S3 API with its own keys, and a bucket can't be tagged, so a bucket is permitted if its name starts with a permitted prefix or it's listed in `DO_MCP_SPACES_BUCKETS`. Reads are unrestricted, like everywhere else: any bucket can be listed and any object read. Text up to 256 KiB comes back as text; anything larger or binary is described instead. Writes are text up to 1 MiB, and every object and bucket is created private. `presign_upload` hands out a URL that lets someone else upload one object, under the same rules: the bucket must be permitted, and the private ACL, content type and exact length (at most 1 MiB) are part of the signature, so an upload that sends anything else is refused by Spaces. The URL expires after 15 minutes by default, an hour at most. There's no way to make anything public or presign a download. Object keys that a URL parser would rewrite (`..`, `.`, empty segments) are refused.

**Resizing respects the cost ceilings.** `resize_droplet` only accepts allowed sizes and, because DigitalOcean would otherwise power the Droplet off without warning, tells the agent to shut it down first. `disk: true` is offered but described as permanent. `resize_volume` can only grow a volume, up to `DO_MCP_MAX_VOLUME_GB`.

**A change can't undo its own permission.** Renaming or untagging is refused if the result would no longer be permitted, so an agent can't lock itself out of what it made. Only permitted tags can be added or removed, so a protected tag can't be taken off.

**Download links count as writes.** Reading is unrestricted, but `presign_download` hands an object to anyone with the link, so the bucket must be permitted. The same goes for both ends of `copy_object`.

**Some defaults of the web console are missing from the API, so the tools say so.** `create_firewall` refuses a firewall that allows no outbound traffic unless `block_outbound: true` is set: the web console adds outbound rules by itself, the API doesn't, and without them a Droplet can't even use DNS. `delete_droplet` lists the volumes, snapshots and reserved IPs that stay behind and are still billed.

**Things a request points at count too.** A numeric `image` on `create_droplet` or `rebuild_droplet`, a `snapshot_id` on `create_volume`, and the Droplet in `attach_volume`/`detach_volume` must each pass that same test. For attach and detach both sides are checked before anything is sent.

**Snapshots can't be used to copy anything out.** The danger with snapshots isn't the snapshot, it's what it lets you build: snapshot a production Droplet into a snapshot you own, build a Droplet from it, and production's disk is in the agent's hands. So the Droplet or volume being snapshotted must be permitted, and so must any image a Droplet is built or rebuilt from. In return, permission follows the data: a snapshot is permitted while the Droplet or volume it was taken from still exists and is permitted, whatever it's called. That works without name prefixes, which matters because DigitalOcean can't tag a Droplet snapshot when it makes one. Once the source is deleted, only the snapshot's own tag or name counts, so `add_tags` lets an agent tag a snapshot it wants to keep before deleting what it came from. A protected source counts against it.

**Firewalls are judged by what they reach.** A firewall isn't taggable. Its `tags` and `droplet_ids` choose the Droplets it applies to, and DigitalOcean's docs confirm that a tag also covers Droplets tagged later. The rule is about exposure: no change may alter the network rules of a Droplet that isn't permitted or is protected, including Droplets reached only through a tag. Creating or deleting a firewall, or changing its rules, affects everything it applies to, so all of that must be permitted. Adding or removing targets only affects the Droplets and tags being added or removed; the firewall's other targets keep exactly the rules they had. So an agent can attach its own Droplet to anyone's firewall, or take it off one that also covers production, but can't add or remove a production Droplet, and can't change the rules of a firewall that covers production. A firewall's own name never gets it past that. The name matters in one case only: a firewall that applies to nothing affects nobody yet, but whoever attaches it later gets its rules, so creating, deleting or editing an empty firewall needs a permitted name prefix. DigitalOcean's limits of 10 Droplets and 5 tags per firewall are checked up front.

**Bodies come from strict schemas.** Every tool's arguments are validated against a schema that rejects unknown fields, and only what passes is sent, so `volumes`, `vpc_uuid` and friends can't be smuggled into a create. Identifiers are validated (integers, UUIDs, hostnames, fingerprints, IPs) and encoded as a single path segment, and the API client refuses any URL that isn't exactly `https://api.digitalocean.com/v2` plus the path it built. An image slug must start with a letter, because an image ID passed as a string would skip the permission check that numeric IDs get.

**A failed write says whether it may have happened.** After a timeout, a dropped connection or a 5xx, the error tells the agent to check before trying again, so it doesn't create a second Droplet.

## Security
This is an application-level gate, not a sandbox. If this process or its token is compromised, the token's scopes are all that limits the damage.

* A tagged Droplet is a foothold. It has internet access and can reach whatever its VPC reaches, and `user_data` is allowed by default, so the model can run code on it. Use a dedicated VPC and keep real workloads firewalled from it.
* The permitted tags and prefixes are only as trustworthy as your account. Anyone or anything with DigitalOcean access can tag a production resource `ai-managed`, or rename it `mcp-prod`, and it becomes deletable here. Keep prefixes specific: a prefix like `web-` would put every matching resource in reach. Names aren't unique in DigitalOcean, which doesn't matter here because every call is by ID.
* Droplet names, volume descriptions, DNS TXT records and so on end up in the model's context and can carry prompt injection. The gate limits what injected instructions can do. It doesn't stop them being read.
* A permitted bucket is fully in reach: an injected instruction can overwrite or delete what's in it. Keep backups out of permitted buckets.
* A listed DNS domain is fully in reach. An injected instruction can repoint its web records or its MX at an attacker, which can hijack mail and password resets. List only domains you'd let the agent break.
* Reads are not redacted. The account email, SSH public keys and the contents of every Spaces bucket the key can see are visible to the model. With `user_data` allowed, a model that reads a backup can also send it anywhere; if that matters, use a Spaces key limited to the buckets it should see.
* Money is a blast radius too. Without `DO_MCP_ALLOWED_SIZES`, an injected instruction can start the largest GPU Droplet DigitalOcean sells. Without `DO_MCP_MAX_VOLUME_GB`, it can make a 16 TB volume. Your account's Droplet limit caps the count, not the price.
* Every attempted change leaves one line on stderr, which MCP clients keep in the server's log: `mcp-digitalocean: audit <time> <tool> <id/name/image/size> -> ok | refused: … | failed: … | rejected: invalid arguments`. Only identifying fields of validated arguments are logged, never `user_data`, firewall rules or other bodies.

### Token scopes
Create a custom-scope token and grant only what you use. DigitalOcean scopes can't be limited per tag. The names below come from DigitalOcean's OpenAPI spec, not from removing scopes one at a time, so treat them as a starting point.

* Read: `account:read`, `droplet:read`, `block_storage:read`, `snapshot:read`, `block_storage_snapshot:read`, `image:read`, `firewall:read`, `domain:read`, `ssh_key:read`, `reserved_ip:read`, `project:read`, `tag:read`
* Read, for picking sizes, regions and images and following actions: `sizes:read`, `regions:read`, `actions:read`
* Write, only what you need: `droplet:create`, `droplet:delete`, `droplet:update` (power actions, snapshots, rebuilds and resizes), `block_storage:create`, `block_storage:delete`, `block_storage_action:create` (attach, detach and grow), `block_storage_snapshot:create` (volume snapshots), `snapshot:delete`, `image:delete`, `firewall:create`, `firewall:update` (rules and targets), `firewall:delete`, `domain:create`, `domain:update`, `domain:delete` (DNS records; Spaces doesn't use the API token at all), `tag:create` (applying tags on create, and `add_tags`)
* Not confirmed: renaming snapshots and copying them between regions probably needs `image:update`, and `remove_tags` probably needs `tag:delete`. A missing scope shows up as a 403 from DigitalOcean.

Don't grant database, Kubernetes, load balancer, VPC or app scopes. Nothing here needs them.

## Code map
```
src/index.ts          entry point: arguments, config, the MCP server over stdio
src/config.ts         every DO_MCP_* variable, validated at startup
src/policy.ts         the rules, as pure functions: permitted tags and prefixes, protected tags, cost ceilings, buckets
src/ownership.ts      isolation mode: the record of what each namespace created
src/guards.ts         the rules applied to real resources: fetch, check, and follow a snapshot back to its source
src/do-api.ts         the DigitalOcean API client: exact URLs only, no redirects, timeouts
src/http.ts           what both clients share: timeouts, size limits, no redirects, "it may have happened anyway"
src/spaces.ts         the Spaces (S3) client: signing, XML, the same URL and redirect rules
src/schemas.ts        argument validators shared by the tools
src/tools/types.ts    defineTool (validation, read-only switch, audit log), listTool, getTool
src/tools/*.ts        the tools, one file per area; info.ts holds the read-only lookups
test/*.test.ts        offline tests against a mocked API; test/live/ runs against a real account
```

## Development
```sh
git clone https://github.com/pandruszkow-vibe/mcp-digitalocean.git
cd mcp-digitalocean
npm install    # also compiles to dist/, via the prepare script
DO_MCP_API_TOKEN=... DO_MCP_MUTATION_TAGS=ai-managed npm run dev
```

To point an MCP client at your clone instead of GitHub, use `"command": "node"` and `"args": ["/absolute/path/to/mcp-digitalocean/dist/index.js"]`.

## Tests
```sh
npm test          # 258 offline tests: a mocked API, plus the real CLI run over stdio
npm run check     # typecheck src and tests
```

### Live tests
`test/live/` runs the real server over stdio against a real account. Use a throwaway account or project.

```sh
# read/write, like the server's default: creates droplets, volumes and snapshots, which cost money
DO_MCP_API_TOKEN=... npm run test:live

# starts the server with --read-only: reads, plus a check that no write tool is exposed. Creates nothing.
DO_MCP_API_TOKEN=... npm run test:live -- --read-only
```

Everything it creates is named `mcpdo-*` or tagged `mcpdo-*`, and is written to `.live-ledger.json` as it appears. It never mutates a resource it didn't create: the gate tests use "victim" resources it makes itself, tagged with a tag the server isn't configured for. Anything it can't exercise (missing scope, rate limit, `--read-only`) is reported as SKIP with a reason instead of passing quietly.

```sh
npm run live:manifest   # list what the ledger says is left, with delete commands
npm run live:cleanup    # delete it (needs delete scopes)
```

`LIVE_REGION`, `LIVE_SIZE`, `LIVE_IMAGE` and `LIVE_LEDGER` override the defaults.

## Not verified
I tested this live with a limited-scope key on Linux. Reads, tagged creates, volume attach/detach and the refusals worked. This is what I couldn't check:

- [ ] **Any firewall write succeeding.** The key had no firewall scope, so `create_firewall`, `delete_firewall`, `add_firewall_rules`, `remove_firewall_rules`, `add_firewall_targets` and `remove_firewall_targets` have only been run against a mocked API. That includes whether DigitalOcean accepts the rule shape I send and the DELETE-with-a-body calls for removing rules and targets. The assumption the gate rests on, that a firewall's `tags` and `droplet_ids` choose the Droplets it applies to, is confirmed by DigitalOcean's docs, not by a live run.
- [ ] **The snapshot, rebuild and resize tools** (`snapshot_droplet`, `snapshot_volume`, `rebuild_droplet`, `add_tags`, `remove_tags`, `resize_droplet`, `resize_volume`), and snapshot provenance through `resource_id`, and `get_action`, `list_sizes`, `list_regions`, `list_images`. Offline tests only. The request shapes come from DigitalOcean's OpenAPI spec.
- [ ] **DNS record writes** (`create_domain_record`, `update_domain_record`, `delete_domain_record`). Offline tests only; the request shapes, including PATCH for updates, come from DigitalOcean's spec. That goes for the final dot too: DigitalOcean refuses hostnames in record data without one, going by user reports of the error, so the server adds it.
- [ ] **Spaces against real Spaces**, including whether Spaces enforces the signed length and ACL on a presigned upload the way S3 does. Offline tests only. The request signer reproduces AWS's published Signature V4 example, and that's a permanent test, but no request has reached `digitaloceanspaces.com`.
- [ ] **Everything added in 0.8.0**: renames, `power_cycle_droplet`, `enable_droplet_ipv6`, `set_droplet_backups`, `copy_snapshot_to_region`, `presign_download`, `copy_object`, and what `delete_droplet` leaves behind. Offline tests only. The endpoints and bodies were checked against DigitalOcean's own Python and Go clients. `rename_firewall` replaces the whole firewall, because the API has no other way.
- [ ] **Isolation mode against a real account.** Offline tests only, including restarts and concurrent processes. The bucket check relies on Spaces answering 404 for a free name.
- [ ] **Protected tags against a real account**, including the Droplet listing by tag that guards firewalls. Offline tests only.
- [ ] `list_firewalls`, `get_firewall`, `list_reserved_ips`, `get_reserved_ip` returning data. I only saw the 403 passed through.
- [ ] `reboot_droplet`, `power_on_droplet`, `power_off_droplet` completing. The key lacked `droplet:update`, so DigitalOcean answered 403 after the gate had allowed the call. `shutdown_droplet` was never called.
- [ ] Any real delete (`delete_droplet`, `delete_volume`, `delete_snapshot`, `delete_firewall`). Same story: gate passed, 403 from DigitalOcean.
- [ ] Refusals against real snapshots carrying a foreign tag (create a volume from one, delete one). DigitalOcean rate-limited snapshot creation. The unit tests cover it.
- [ ] A numeric `image` that does carry a permitted tag. I only ran the refusal, with a public image.
- [ ] `user_data` running on the Droplet. The API accepted it. I didn't log in to see whether cloud-init ran it.
- [ ] Pinning a dedicated VPC. The key couldn't create one, so I pinned the region's default VPC. That shows the pin is sent and honoured, not that it moves a Droplet anywhere.
- [ ] Optional arguments: `ssh_keys`, `backups`, `ipv6`, `monitoring: true`, `filesystem_type: xfs`, the `region`/`name` filters on `list_volumes`, `tag_name` on `list_droplets`, `get_project` with a UUID (only `default` was tried), and the results of pagination past page 1.
- [ ] The scope list above. A key with `droplet:create`, `droplet:read`, the block storage scopes, `snapshot:read`, `image:read`, `tag:create`, `project:*`, `domain:read` and `ssh_key:read` worked for what I exercised. I don't know that each of those is strictly needed.
- [ ] Anything other than Linux. The test suite has only run on Node 22. The server itself has run on Node 20.19.4, in Claude Desktop. Not tried in Claude Code, Cursor, Windows or macOS.
- [ ] Real failures. Timeouts, oversized responses, redirects, 5xx and 429 from the server's own calls are only covered by mocks.
- [ ] The default (read/write) mode of `npm run test:live`. I rewrote the harness in TypeScript after the live runs above, and against a real account I have only run its `--read-only` mode.
- [ ] Name-prefix gating against a real account. It's covered by offline tests only. DigitalOcean's spec says images, snapshots and firewalls all return a `name`.
- [ ] Starting through `npm exec` in clients other than Claude Desktop. It works in Claude Desktop on Linux with npm 9.2.0 and Node 20.19.4, where the `npx` form had failed silently. From the real GitHub URL it also cloned, compiled and ran on npm 10.9.9.
- [ ] How real MCP clients treat `--read-only` and the `readOnlyHint` annotations. I only used the SDK's own client.

## Design and handover
- `docs/adr/0001-agent-access-model.md`: the access model, the reasons for it, and the alternatives that were rejected.
- `docs/adr/0002-namespaces.md`: isolation mode, and how ownership is recorded.
- `docs/HANDOVER.md`: where things stand, what has and hasn't been tested live, and a table of what still needs doing.

## Licence
CC0 1.0, see `LICENSE`.
