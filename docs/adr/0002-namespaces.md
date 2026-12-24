# ADR 0002: Namespaces own what the agent creates

- Status: accepted
- Date: 2026-12-24
- Applies to: version 0.7.0 and later
- Extends: ADR 0001

## Context
Tags and name prefixes say what an agent may change by how a resource looks. That relies on everyone labelling things correctly, and some resources can't be tagged. The owner wanted a mode where the agent has full write access to what it created itself, for as long as that exists, and to nothing else, with separate namespaces.

## Decision
A namespace, chosen by the operator with `--namespace` or `DO_MCP_NAMESPACE`, owns every Droplet, volume, volume snapshot, firewall and bucket created through the server. Ownership is one more allow-list next to those of ADR 0001: a resource is permitted if any of them matches. On its own it gives full isolation.

- **Ownership is recorded locally, by ID.** Tags on the resources would survive the loss of the machine, but firewalls and buckets can't carry them, and anyone with access to the account could hand out ownership by tagging. IDs aren't reused.
- **The record is an append-only file, read on every check.** MCP clients start several copies of a server. This way they agree without locks or a database.
- **The model can't choose the namespace.** Otherwise it could walk into another one.
- **Denials still win.** Protected tags, ceilings, foreign tags and the firewall exposure rule apply to owned resources.
- **Ownership ends only when this server deletes the resource.** A 404 isn't enough: a wrong token causes one, and so can a resource too new to be found.
- **Deleting a Droplet or volume first takes over its snapshots.** They were permitted only through it.
- **A bucket is owned only if its name was free.** S3 can answer "created" for a bucket the account already has.

## Consequences
- The file is the only proof. If it's lost, the agent loses its rights and the operator cleans up. Whoever can write to it can grant themselves anything.
- A create that times out but succeeded isn't owned.
- A bucket deleted and recreated elsewhere under the same name and region still counts as owned.
- DNS isn't covered: a new record changes an existing domain, so it stays with `DO_MCP_DNS_DOMAINS`.
