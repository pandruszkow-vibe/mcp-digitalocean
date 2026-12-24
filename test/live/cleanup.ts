// Deletes ONLY what the ledger recorded, dependants first. Needs a token with delete scopes; without them it
// reports what is left (use manifest.ts for that list).
import { ledger, raw, sleep, untrack, type ItemType } from "./lib.js";

const order: ItemType[] = ["snapshot", "droplet", "volume", "firewall", "project", "tag"];
const path = (t: ItemType, id: string | number) =>
  ({ droplet: "droplets", volume: "volumes", snapshot: "snapshots", firewall: "firewalls", project: "projects", tag: "tags" })[t] + "/" + encodeURIComponent(String(id));

let left = 0;
for (const type of order) {
  for (const r of ledger.filter(x => x.type === type).reverse()) {
    let ok = false;
    let last = { status: 0, json: undefined as { message?: string } | undefined };
    for (let i = 0; i < (type === "project" ? 12 : 3) && !ok; i++) {
      last = await raw("DELETE", "/" + path(type, r.id));
      ok = last.status === 204 || last.status === 404;
      if (!ok && last.status !== 403) await sleep(10_000);
      if (last.status === 403) break; // no point retrying a missing scope
    }
    console.log(`${ok ? "deleted" : "FAILED "} ${type} ${r.id}${ok ? "" : `  (HTTP ${last.status} ${last.json?.message ?? ""})`}`);
    if (ok) untrack(r);
    else left++;
  }
  if (type === "droplet") await sleep(8_000); // let volumes detach before deleting them
}
console.log(left ? `${left} item(s) left; run \`npm run live:manifest\`` : "ledger fully cleaned");
process.exit(left ? 1 : 0);
