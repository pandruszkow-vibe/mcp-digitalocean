# Handover notes

State as of 2026-12-24, version 0.8.0. The design and the reasons behind it are in `docs/adr/`; this file covers how to pick the work up.

## Where things are
- **Code.** The repository lives at `pandruszkow-vibe/mcp-digitalocean` (moved from `pandruszkow/mcp-digitalocean`, which redirects for now). 0.6.0 is merged into `main` (PR #2). The 0.6.1 fixes, isolation mode (0.7.0), parity with the web console (0.8.0) and the docs for the move are on the branch `claude/stoic-lovelace-l552j2`, which can be deleted once that's merged.
- **Tools.** 73 in total: 32 read, 41 write. Read-only mode lists only the 32.
- **Tests.** 258 offline tests pass (`npm test`), and the typecheck is clean (`npm run check`). They cover every security rule, the real CLI over stdio, and a check of the Spaces signer against AWS's published Signature V4 example.
- **Dependencies.** `@modelcontextprotocol/sdk`, `zod`, `aws4fetch` (only its signer is used), plus dev tools. `npm audit` is clean.
- **Running it.** Claude Desktop runs it with `"command": "npm", "args": ["exec", "-y", "--", "git+https://github.com/pandruszkow-vibe/mcp-digitalocean.git"]`. That tracks `main`. Desktop configs that still use the old `pandruszkow/` URL work through GitHub's redirect, but should be switched: the redirect stops if a new repository is ever created under the old name.

## How the code is laid out
`README.md` has a code map. In short:
- `src/policy.ts` holds the rules as pure functions.
- `src/guards.ts` applies them to real resources.
- `src/tools/types.ts` is the single entry point for every tool call: validation, read-only switch and audit line.
- `src/do-api.ts` and `src/spaces.ts` are the two API clients; `src/http.ts` is the HTTP handling they share.

To add a tool:
1. Put it in the matching `src/tools/*.ts` with `defineTool`. Use `listTool` or `getTool` for plain reads, and mark reads `readOnly: true`.
2. Check every resource it touches with a `require*` guard before sending anything.
3. Add it to the `validArgs` table in `test/readonly.test.ts`. A test fails until you do.
4. Update the tool counts in `test/readonly.test.ts`, `test/live/run.ts` and the README.

## What has and hasn't been tested live
- **Live, with a limited-scope key.** Reads, tagged Droplet and volume creation, `user_data`, the pinned VPC (default VPC only), attach and detach, and every refusal against real victim resources. The key has been revoked and the test resources removed.
- **Live, by the owner.** Launching through `npm exec` in Claude Desktop on Linux, with Node 20.19.4 and npm 9.2.0.
- **Offline only.** Firewall writes, snapshot and rebuild tools, snapshot provenance, resize, protected tags, DNS writes, everything in Spaces, isolation mode, and name-prefix gating. The README's "Not verified" section lists these in detail.

## Things that will bite
- **Use `npm exec -y --`, not `npx`.** `npx` fails silently on npm below 10.1 when it has to build a git package.
- **`DO_MCP_VPC_UUID` all zeros** (the README's placeholder) makes the server refuse to start, deliberately.
- **Token scopes.** The README's list comes from DigitalOcean's OpenAPI spec and hasn't been minimised by experiment. Missing scopes show up as a DigitalOcean 403 *after* the gate has allowed the call.
- **Spaces uses its own key**, not the API token. Without `DO_MCP_SPACES_KEY` and `DO_MCP_SPACES_SECRET`, the Spaces tools refuse.
- **The live harness's full mode creates billable resources** and can only delete them with delete scopes. `npm run live:manifest` lists what's left.

## New in 0.8.0
A comparison with DigitalOcean's web console led to 14 new tools and a few warnings (`test/parity.test.ts`). Two of them, `add_tags` and `remove_tags`, replace `tag_snapshot`. `create_firewall` now refuses to block all outbound traffic unless told to.

Left out on purpose, because each widens what an agent can reach: assigning reserved IPs or projects, adding SSH keys or whole domains, and public files, CDN and CORS in Spaces.

## New in 0.7.0
**Isolation mode** (`--namespace NAME`): what the server creates belongs to the namespace and stays writable until deleted. The reasons are in `docs/adr/0002-namespaces.md`. A new create tool must call `ctx.owned.add`, and its delete tool `ctx.owned.release`.

## Fixed in 0.6.1
Each has a test in `test/regressions.test.ts` that fails on 0.6.0.
- **Security:** an image ID given as a string (`"12345678"`) skipped the image permission check in `create_droplet` and `rebuild_droplet`.
- **Security:** protected tags matched case-sensitively, so `Do-Not-Delete` didn't protect against changes when `do-not-delete` was configured. A malformed firewall response could read as "applies to nothing".
- **DNS:** updates left out `type`, which the API spec requires. Hostnames were sent without the final dot. A full name (`www.example.com` in `example.com`) was accepted.
- **HTTP:** a timeout while reading a response showed as "Internal error". Failed writes now say when they may have happened. Size limits apply while reading.
- **Smaller:** empty 2xx responses gave an invalid result, folder markers in Spaces couldn't be deleted, and firewall ports weren't range-checked. The audit log now names the Droplets and tags of firewall changes.

## Decided since the first handover
- **Merged** into `main` (PR #2), and the repository moved to `pandruszkow-vibe/mcp-digitalocean`.
- **`DO_MCP_VPC_UUID` stays optional.** Without it, created Droplets land in the region's default VPC and the server prints a warning at startup. The README recommends a dedicated VPC, and the ADR records the trade-off.

## What needs doing
| # | Task | Why | Priority | How to tell it's done |
|---|---|---|---|---|
| 1 | Run `npm run test:live` in full mode with a fully scoped throwaway token | Most write paths have never reached the real API | High | No FAIL, and SKIP only for things deliberately out of scope |
| 2 | Extend the live harness to cover firewall writes, snapshots and provenance, `add_tags`/`remove_tags`, renames, backups, copies between regions and buckets, resize, DNS writes, protected tags, isolation mode and Spaces | Without it, task 1 can't exercise them | High | Each appears as PASS in a full live run |
| 3 | Confirm firewall writes live: the rule shape, and DELETE with a body for rules and targets | The rule invariant is documented but the requests are untested | High | Part of task 1 |
| 4 | Confirm snapshot provenance live: a snapshot's `resource_id` names its Droplet or volume | Provenance relies on it | High | `delete_snapshot` works on a snapshot that is only permitted through its source |
| 5 | Test Spaces live with a key, including whether a presigned upload with the wrong length or no ACL header is refused | The signer is proven against AWS's example, but `digitaloceanspaces.com` has never been called | High | Upload with the returned headers succeeds; with a different length, it fails |
| 6 | Find the minimal token scopes by removing them one at a time | The README's list comes from the spec | Medium | README scope list marked "verified" |
| 7 | Switch the Desktop config to the `pandruszkow-vibe` URL, and delete the `claude/stoic-lovelace-l552j2` branch once its last commit is merged | The repo has moved and the old URL only works through a redirect; the repo's own files already use the new URL | Medium | Desktop starts the server from the new URL |
| 8 | Add CI (GitHub Actions running `npm test` and `npm run check`) on Node 22 and 24 | Nothing runs the suite automatically, and Node 20 is end-of-life | Medium | A green check on each push |
| 9 | Decide on Node 20: either run the suite on it, or raise `engines` to `>=22` | Node 20 is end-of-life but the owner's machine runs 20.19.4 | Medium | One of the two is done and the README matches |
| 10 | Optional `DO_MCP_PROJECT_ID` so created resources land in a project | Keeps agent resources together and easy to clean up | Low | New resources appear in the project |
| 11 | Deny rules with the `all` protocol | DigitalOcean's docs allow it, its API spec doesn't list it | Low | Verified live, then added to the schema |
| 12 | Try other MCP clients (Claude Code, Cursor) and other systems (macOS, Windows) | Only Claude Desktop on Linux and the SDK client have been used | Low | Notes in the README |
| 13 | Test real failure modes live: timeouts, 429, 5xx | Only covered with mocks | Low | Messages match what the mocks produce |
