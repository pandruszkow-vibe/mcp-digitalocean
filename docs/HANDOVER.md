# Handover notes

State as of 2026-12-20, version 0.6.0. The design and the reasons behind it are in `docs/adr/0001-agent-access-model.md`; this file covers how to pick the work up.

## Where things are
- **Code.** All work is on branch `claude/stoic-lovelace-l552j2`. `main` is behind it, and the merge is a clean fast-forward:
  ```sh
  git fetch origin && git checkout main && git merge --ff-only origin/claude/stoic-lovelace-l552j2 && git push origin main
  ```
  The branch can be deleted afterwards. The automated session could neither push `main` (auto mode refused) nor delete branches (proxy refused).
- **Tools.** 59 in total: 28 read, 31 write. Read-only mode lists only the 28.
- **Tests.** 201 offline tests pass (`npm test`), and the typecheck is clean (`npm run check`). They cover every security rule, the real CLI over stdio, and a check of the Spaces signer against AWS's published Signature V4 example.
- **Dependencies.** `@modelcontextprotocol/sdk`, `zod`, `aws4fetch` (only its signer is used), plus dev tools. `npm audit` is clean.
- **Running it.** Claude Desktop runs it with `"command": "npm", "args": ["exec", "-y", "--", "git+https://github.com/pandruszkow/mcp-digitalocean.git"]`. That tracks `main`, so it gets this work only once it's merged.

## How the code is laid out
`README.md` has a code map. In short:
- `src/policy.ts` holds the rules as pure functions.
- `src/guards.ts` applies them to real resources.
- `src/tools/types.ts` is the single entry point for every tool call: validation, read-only switch and audit line.
- `src/do-api.ts` and `src/spaces.ts` are the two HTTP clients.

To add a tool:
1. Put it in the matching `src/tools/*.ts` with `defineTool`. Use `listTool` or `getTool` for plain reads, and mark reads `readOnly: true`.
2. Check every resource it touches with a `require*` guard before sending anything.
3. Add it to the `validArgs` table in `test/readonly.test.ts`. A test fails until you do.
4. Update the tool counts in `test/readonly.test.ts`, `test/live/run.ts` and the README.

## What has and hasn't been tested live
- **Live, with a limited-scope key.** Reads, tagged Droplet and volume creation, `user_data`, the pinned VPC (default VPC only), attach and detach, and every refusal against real victim resources. The key has been revoked and the test resources removed.
- **Live, by the owner.** Launching through `npm exec` in Claude Desktop on Linux, with Node 20.19.4 and npm 9.2.0.
- **Offline only.** Firewall writes, snapshot and rebuild tools, snapshot provenance, resize, protected tags, DNS writes, everything in Spaces, and name-prefix gating. The README's "Not verified" section lists these in detail.

## Things that will bite
- **Use `npm exec -y --`, not `npx`.** `npx` fails silently on npm below 10.1 when it has to build a git package.
- **`DO_MCP_VPC_UUID` all zeros** (the README's placeholder) makes the server refuse to start, deliberately.
- **Token scopes.** The README's list comes from DigitalOcean's OpenAPI spec and hasn't been minimised by experiment. Missing scopes show up as a DigitalOcean 403 *after* the gate has allowed the call.
- **Spaces uses its own key**, not the API token. Without `DO_MCP_SPACES_KEY` and `DO_MCP_SPACES_SECRET`, the Spaces tools refuse.
- **The live harness's full mode creates billable resources** and can only delete them with delete scopes. `npm run live:manifest` lists what's left.

## What needs doing
| # | Task | Why | Priority | How to tell it's done |
|---|---|---|---|---|
| 1 | Merge the branch into `main`, then delete the branch | Desktop runs `main`, which lacks DNS, Spaces and everything since 0.4.0 | High | `main` equals the branch; Desktop's `get_mutation_policy` shows `dns_domains` and `spaces_buckets` |
| 2 | Run `npm run test:live` in full mode with a fully scoped throwaway token | Most write paths have never reached the real API | High | No FAIL, and SKIP only for things deliberately out of scope |
| 3 | Extend the live harness to cover firewall writes, snapshots and provenance, `tag_snapshot`, resize, DNS writes, protected tags and Spaces | Without it, task 2 can't exercise them | High | Each appears as PASS in a full live run |
| 4 | Confirm firewall writes live: the rule shape, and DELETE with a body for rules and targets | The rule invariant is documented but the requests are untested | High | Part of task 2 |
| 5 | Confirm snapshot provenance live: a snapshot's `resource_id` names its Droplet or volume | Provenance relies on it | High | `delete_snapshot` works on a snapshot that is only permitted through its source |
| 6 | Test Spaces live with a key, including whether a presigned upload with the wrong length or no ACL header is refused | The signer is proven against AWS's example, but `digitaloceanspaces.com` has never been called | High | Upload with the returned headers succeeds; with a different length, it fails |
| 7 | Find the minimal token scopes by removing them one at a time | The README's list comes from the spec | Medium | README scope list marked "verified" |
| 8 | Transfer the repository to the `vibe` org, then update URLs in `package.json`, the README and the Desktop config | It belongs with the AI-built projects | Medium | Old URL redirects, new URL used everywhere |
| 9 | Add CI (GitHub Actions running `npm test` and `npm run check`) on Node 22 and 24 | Nothing runs the suite automatically, and Node 20 is end-of-life | Medium | A green check on each push |
| 10 | Decide on Node 20: either run the suite on it, or raise `engines` to `>=22` | Node 20 is end-of-life but the owner's machine runs 20.19.4 | Medium | One of the two is done and the README matches |
| 11 | Decide whether `DO_MCP_VPC_UUID` becomes required | Without it, agent Droplets share the region's default VPC | Medium | Config enforces it, or the README says why not |
| 12 | Optional `DO_MCP_PROJECT_ID` so created resources land in a project | Keeps agent resources together and easy to clean up | Low | New resources appear in the project |
| 13 | Deny rules with the `all` protocol | DigitalOcean's docs allow it, its API spec doesn't list it | Low | Verified live, then added to the schema |
| 14 | Try other MCP clients (Claude Code, Cursor) and other systems (macOS, Windows) | Only Claude Desktop on Linux and the SDK client have been used | Low | Notes in the README |
| 15 | Test real failure modes live: timeouts, 429, 5xx | Only covered with mocks | Low | Messages match what the mocks produce |
