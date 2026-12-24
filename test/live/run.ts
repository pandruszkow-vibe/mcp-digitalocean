// Live tests against a real DigitalOcean account. See "Live tests" in the README.
//
//   DO_MCP_API_TOKEN=... npm run test:live                  read/write (the server's default): creates droplets, volumes, snapshots. THEY COST MONEY.
//   DO_MCP_API_TOKEN=... npm run test:live -- --read-only   starts the server with --read-only: reads, and checks that no write tool is exposed
//
// Everything it creates is named mcpdo-* or tagged mcpdo-*, and is recorded in the ledger as it appears. It never
// mutates pre-existing resources: the gate tests use "victims" it creates itself. Use a throwaway account or project.
import { check, skip, summary, track, ledger, own, raw, waitFor, sleep, startServer, type CallResult } from "./lib.js";

const REGION = process.env.LIVE_REGION ?? "nyc3";
const SIZE = process.env.LIVE_SIZE ?? "s-1vcpu-512mb-10gb";
const IMAGE = process.env.LIVE_IMAGE ?? "ubuntu-24-04-x64";
const PERMITTED = "mcpdo-livetest"; // the tag the server under test is allowed to mutate
const FOREIGN = "mcpdo-prod"; //      stands in for "production": a tag the server is NOT configured with
const READONLY = process.argv.includes("--read-only");
const WRITE_TOOLS = ["create_droplet", "delete_droplet", "reboot_droplet", "power_on_droplet", "power_off_droplet", "shutdown_droplet", "snapshot_droplet", "rebuild_droplet", "create_volume", "delete_volume", "attach_volume", "detach_volume", "snapshot_volume", "delete_snapshot", "add_tags", "remove_tags", "rename_droplet", "power_cycle_droplet", "enable_droplet_ipv6", "set_droplet_backups", "rename_snapshot", "copy_snapshot_to_region", "rename_firewall", "presign_download", "copy_object", "create_domain_record", "update_domain_record", "delete_domain_record", "put_object", "presign_upload", "delete_object", "create_bucket", "delete_bucket", "resize_droplet", "resize_volume", "create_firewall", "delete_firewall", "add_firewall_rules", "remove_firewall_rules", "add_firewall_targets", "remove_firewall_targets"];
const DENIED = /\b403\b|not authorized|Forbidden/i;
const passedGate = (r: CallResult) => !/Mutation rejected|Invalid arguments|Internal error/.test(r.text);

const acct = await raw("GET", "/account");
if (acct.status !== 200) {
  console.error(`Cannot read /account (HTTP ${acct.status}); is DO_MCP_API_TOKEN valid?`);
  process.exit(2);
}
console.log(READONLY ? "Mode: --read-only (creates nothing)\n" : "Mode: read/write (creates billable resources; pass --read-only to avoid that)\n");

const vpcId: string | undefined = (await raw("GET", "/vpcs")).json?.vpcs?.find((v: { default: boolean; region: string }) => v.default && v.region === REGION)?.id;
const srv = await startServer({ DO_MCP_MUTATION_TAGS: PERMITTED, ...(vpcId ? { DO_MCP_VPC_UUID: vpcId } : {}) }, READONLY ? ["--read-only"] : []);
const { call } = srv;
let x: CallResult;

try {
  // ---------------------------------------------------------------- reads
  const names = await srv.tools();
  check("tool list has none of the removed modules", names.length > 0 && !names.some(n => /database|kubernetes|load_balancer|vpc/.test(n)), `${names.length} tools`);
  x = await call("get_mutation_policy");
  check("get_mutation_policy reports the configured tag and read-only state", !x.isError && JSON.stringify(x.json?.mutation_tags) === JSON.stringify([PERMITTED]) && x.json?.read_only === READONLY && Array.isArray(x.json?.protected_tags), x.text.replace(/\s+/g, " "));
  for (const [tool, args] of [["get_account", {}], ["list_droplets", {}], ["list_volumes", {}], ["list_snapshots", {}], ["list_domains", {}], ["list_ssh_keys", {}], ["list_projects", {}], ["get_project", { id: "default" }], ["list_project_resources", { id: "default" }], ["list_firewalls", {}], ["list_reserved_ips", {}]] as const) {
    x = await call(tool, args);
    if (x.isError && DENIED.test(x.text)) skip(`read: ${tool}`, "token lacks the scope; DO's 403 was passed through cleanly");
    else check(`read: ${tool}`, !x.isError, x.isError ? x.text : "");
  }
  x = await call("list_droplets", { page: 2, per_page: 1 });
  check("read: list_droplets pagination parameters accepted", !x.isError, x.isError ? x.text : "");
  x = await call("get_droplet", { id: 999_999_999 });
  check("errors: unknown id gives a short DO error", x.isError && /^DigitalOcean API error 404: not_found/.test(x.text), x.text);

  const keys: Array<{ id: number; fingerprint: string }> = (await call("list_ssh_keys")).json?.ssh_keys ?? [];
  if (keys[0]) {
    x = await call("get_ssh_key", { id: keys[0].fingerprint });
    check("read: get_ssh_key by fingerprint (colons in the path)", !x.isError && x.json?.ssh_key?.id === keys[0].id, x.isError ? x.text : "");
    x = await call("get_ssh_key", { id: keys[0].id });
    check("read: get_ssh_key by id", !x.isError);
  } else skip("read: get_ssh_key", "account has no SSH keys");
  const domains: Array<{ name: string }> = (await call("list_domains")).json?.domains ?? [];
  if (domains[0]) {
    const d = domains[0].name;
    check("read: get_domain", !(x = await call("get_domain", { name: d })).isError, x.isError ? x.text : "");
    check("read: list_domain_records with type filter", !(x = await call("list_domain_records", { domain: d, type: "A" })).isError, x.isError ? x.text : "");
    const rec = (await call("list_domain_records", { domain: d })).json?.domain_records?.[0];
    if (rec) check("read: get_domain_record", !(await call("get_domain_record", { domain: d, record_id: rec.id })).isError);
  } else skip("read: domains", "account has no domains");

  // ---------------------------------------------------------------- input validation (no request may be sent)
  for (const [tool, args] of [["get_droplet", { id: "../account" }], ["get_domain", { name: "../../v2/account" }], ["get_project", { id: "../databases/x/users" }], ["get_ssh_key", { id: "../../account" }], ["get_snapshot", { id: "../account" }]] as const) {
    x = await call(tool, args);
    check(`validation: ${tool} ${JSON.stringify(args)} rejected`, x.isError && /Invalid arguments/.test(x.text));
  }

  if (READONLY) {
    check("--read-only: only read tools are listed", names.length === 32 && names.every(n => /^(list|get)_/.test(n)), `${names.length} tools`);
    for (const tool of WRITE_TOOLS) check(`--read-only: ${tool} is refused`, (x = await call(tool, {})).isError && /not available in read-only mode/.test(x.text), x.text);
    for (const what of ["tagged creates, lifecycle, volumes, snapshots, firewalls, deletes", "gate refusals (they need the write tools)"]) skip(what, "--read-only");
  } else {
    // ---------------------------------------------------------------- refusals that need no victim
    const dropletsBefore: Array<{ id: number }> = (await raw("GET", "/droplets?per_page=200")).json.droplets;
    const base = { name: "mcpdo-should-not-exist", region: REGION, size: SIZE, image: IMAGE };
    check("gate: foreign tag refused", (x = await call("create_droplet", { ...base, tags: [FOREIGN] })).isError && /not permitted/.test(x.text), x.text);
    check("gate: permitted + foreign tag refused", (x = await call("create_droplet", { ...base, tags: [PERMITTED, FOREIGN] })).isError && x.text.includes(FOREIGN), x.text);
    check("gate: caller-supplied vpc_uuid rejected", (x = await call("create_droplet", { ...base, tags: [PERMITTED], vpc_uuid: vpcId ?? "00000000-0000-0000-0000-000000000000" })).isError && /Unrecognized key/.test(x.text));
    check("gate: caller-supplied volumes rejected", (x = await call("create_droplet", { ...base, tags: [PERMITTED], volumes: ["x"] })).isError && /Unrecognized key/.test(x.text));
    const publicImage: number | undefined = (await raw("GET", "/images?type=distribution&per_page=1")).json?.images?.[0]?.id;
    if (publicImage) check("gate: numeric image without a permitted tag refused", (x = await call("create_droplet", { ...base, image: publicImage, tags: [PERMITTED] })).isError && /has no permitted tags/.test(x.text), x.text);
    if (publicImage) check("gate: image ID given as a string refused", (x = await call("create_droplet", { ...base, image: String(publicImage), tags: [PERMITTED] })).isError && /Invalid arguments/.test(x.text), x.text);
    check("gate: volume with a foreign tag refused", (await call("create_volume", { name: "mcpdo-should-not-exist", region: REGION, size_gigabytes: 1, tags: [PERMITTED, FOREIGN] })).isError);
    const rule = { protocol: "tcp", ports: "22", sources: { addresses: ["203.0.113.0/24"] } };
    check("gate: firewall selecting a foreign tag refused", (x = await call("create_firewall", { name: "mcpdo-fw", inbound_rules: [rule], tags: [FOREIGN] })).isError && /not permitted/.test(x.text), x.text);
    check("gate: firewall selecting nothing refused", (x = await call("create_firewall", { name: "mcpdo-fw", inbound_rules: [rule] })).isError && /selects no Droplets/.test(x.text), x.text);
    const dropletsAfter: Array<{ id: number; name: string }> = (await raw("GET", "/droplets?per_page=200")).json.droplets;
    check("gate: refusals created nothing", dropletsAfter.length === dropletsBefore.length && !dropletsAfter.some(d => d.name === base.name), `${dropletsAfter.length} vs ${dropletsBefore.length}`);

    await full();
  }
  console.log("\nserver stderr:", srv.stderr.join("").trim().slice(0, 300) || "(empty)");
} finally {
  await srv.close().catch(() => {});
}
process.exit(summary());

// ======================================================================================================
async function full() {
  // Setup. Reuses what an earlier run left in the ledger, because a token without delete scopes cannot clean up.
  let project = ledger.find(x => x.type === "project")?.id as string | undefined;
  if (!project) {
    const r = await raw("POST", "/projects", { name: "mcpdo-live-test", description: "live test of mcp-digitalocean", purpose: "Just trying out DigitalOcean", environment: "Development" });
    if (r.status === 201) track("project", (project = r.json.project.id));
    else skip("project", `create project: HTTP ${r.status}; resources stay in the default project`);
  }
  for (const t of [FOREIGN, PERMITTED]) if (!ledger.some(x => x.type === "tag" && x.id === t) && (await raw("POST", "/tags", { name: t })).status === 201) track("tag", t);

  let victim = own("droplet", "victim") as number | undefined;
  if (victim && (await raw("GET", `/droplets/${victim}`)).status !== 200) victim = undefined;
  if (!victim) {
    const r = await raw("POST", "/droplets", { name: "mcpdo-victim", region: REGION, size: SIZE, image: IMAGE, tags: [FOREIGN] });
    if (r.status === 202) track("droplet", (victim = r.json.droplet.id), "victim");
  }
  let victimVol = own("volume", "victim") as string | undefined;
  if (!victimVol) {
    const r = await raw("POST", "/volumes", { name: "mcpdo-victim-vol", region: REGION, size_gigabytes: 1, tags: [FOREIGN] });
    if (r.status === 201) track("volume", (victimVol = r.json.volume.id), "victim");
  }
  if (!victim || !victimVol) {
    skip("everything that needs victims", "could not create the victim droplet/volume (token scope?)");
    return;
  }
  await waitFor("victim active", async () => (await raw("GET", `/droplets/${victim}`)).json.droplet.status === "active");

  // create with user_data (on by default), pinned VPC
  const userData = "#cloud-config\nwrite_files:\n  - path: /root/mcpdo-live.txt\n    content: hello\n";
  x = await call("create_droplet", { name: "mcpdo-live-1", region: REGION, size: SIZE, image: IMAGE, tags: [PERMITTED], monitoring: false, user_data: userData });
  if (x.isError) {
    check("create_droplet (tagged, with user_data)", false, x.text);
    return;
  }
  const mine: number = x.json.droplet.id;
  track("droplet", mine, "mine");
  check("create_droplet (tagged, with user_data) accepted", true, `id ${mine}`);
  const get = async () => (await raw("GET", `/droplets/${mine}`)).json.droplet;
  check("created droplet carries exactly the permitted tag", JSON.stringify((await get()).tags) === JSON.stringify([PERMITTED]));
  if (vpcId) check("created droplet is in the pinned VPC", await waitFor("vpc_uuid", async () => (await get()).vpc_uuid === vpcId, 60_000, 3_000), `expected ${vpcId}`);
  skip("pinned VPC is a dedicated VPC", "only the region's default VPC was available; this shows the pin is sent and honoured, not that it moves a droplet");
  skip("user_data executed by cloud-init", "the API accepted it; nothing logged in to the droplet to confirm it ran");
  if (project) await raw("POST", `/projects/${project}/resources`, { resources: [`do:droplet:${mine}`, `do:droplet:${victim}`] });

  // refusals on the victim
  for (const t of ["delete_droplet", "reboot_droplet", "power_on_droplet", "power_off_droplet", "shutdown_droplet"]) {
    check(`gate: ${t} on the victim refused`, (x = await call(t, { id: victim })).isError && /has no permitted tags/.test(x.text), x.text);
  }
  check("victim droplet untouched (still active, tags intact, only its create action)", ((v) => v.status === "active" && JSON.stringify(v.tags) === JSON.stringify([FOREIGN]))((await raw("GET", `/droplets/${victim}`)).json.droplet) && ((await raw("GET", `/droplets/${victim}/actions`)).json.actions ?? []).length <= 1);

  // lifecycle on my droplet; a token without droplet:update gets DO's 403 AFTER our gate has passed it
  const status = async () => (await get()).status;
  await waitFor("active", async () => (await status()) === "active");
  const act = async (tool: string) => {
    const r = await call(tool, { id: mine });
    if (r.isError && DENIED.test(r.text)) {
      skip(tool, "token lacks droplet:update; our gate passed it and DO answered 403");
      return false;
    }
    return check(`${tool} accepted`, !r.isError, r.text.slice(0, 100));
  };
  if (await act("reboot_droplet")) { await sleep(20_000); await waitFor("active after reboot", async () => (await status()) === "active", 180_000); }
  if (await act("power_off_droplet")) check("droplet reaches 'off'", await waitFor("off", async () => (await status()) === "off", 180_000));
  if (await act("power_on_droplet")) check("droplet is active again", await waitFor("active", async () => (await status()) === "active", 180_000));
  skip("shutdown_droplet", "not exercised; power_off covers the same action path");

  // volumes
  x = await call("create_volume", { name: "mcpdo-live-vol", region: REGION, size_gigabytes: 1, tags: [PERMITTED], description: "live test", filesystem_type: "ext4" });
  if (x.isError) return void check("create_volume", false, x.text);
  const myVol: string = x.json.volume.id;
  track("volume", myVol, "mine");
  check("create_volume accepted", true, myVol);
  if (project) await raw("POST", `/projects/${project}/resources`, { resources: [`do:volume:${myVol}`, `do:volume:${victimVol}`] });
  const attached = async () => (await raw("GET", `/volumes/${myVol}`)).json.volume.droplet_ids as number[];
  x = await call("attach_volume", { id: myVol, droplet_id: mine });
  check("attach_volume accepted (region derived from the volume)", !x.isError && x.json?.action?.type === "attach_volume", x.text.slice(0, 100));
  check("volume reports attached", await waitFor("attached", async () => (await attached()).includes(mine), 90_000));
  x = await call("detach_volume", { id: myVol, droplet_id: mine });
  check("detach_volume accepted", !x.isError, x.text.slice(0, 100));
  check("volume reports detached", await waitFor("detached", async () => (await attached()).length === 0, 90_000));
  check("gate: attach to the victim droplet refused", (x = await call("attach_volume", { id: myVol, droplet_id: victim })).isError && x.text.includes(`Droplet ${victim} has no permitted tags`), x.text);
  check("gate: detach from the victim droplet refused", (await call("detach_volume", { id: myVol, droplet_id: victim })).isError);
  check("gate: attach the victim volume refused", (x = await call("attach_volume", { id: victimVol, droplet_id: mine })).isError && /Volume .* has no permitted tags/.test(x.text), x.text);
  check("gate: delete the victim volume refused", (await call("delete_volume", { id: victimVol })).isError);
  check("victim volume untouched", ((await raw("GET", `/volumes/${victimVol}`)).json.volume.droplet_ids as number[]).length === 0);

  // snapshots: DO rate-limits snapshot creation hard, so this part retries with backoff and then gives up loudly
  // The victim is a snapshot of the victim volume: a snapshot of my own volume would be mine, whatever its tag.
  const snapshot = async (source: string, name: string, tag: string, role: string) => {
    const known = own("snapshot", role) as string | undefined;
    if (known) return known;
    for (let i = 0; i < 4; i++) {
      const r = await raw("POST", `/volumes/${source}/snapshots`, { name, tags: [tag] });
      if (r.status === 201) { track("snapshot", r.json.snapshot.id, role); return r.json.snapshot.id as string; }
      if (r.status !== 429) return void skip(`create ${role} snapshot`, `HTTP ${r.status}`);
      await sleep(70_000);
    }
    skip(`create ${role} snapshot`, "rate-limited by DigitalOcean (HTTP 429) on every attempt");
  };
  const snapOk = await snapshot(myVol, "mcpdo-snap-permitted", PERMITTED, "permitted");
  const snapNo = await snapshot(victimVol, "mcpdo-snap-victim", FOREIGN, "victim");
  if (snapOk) {
    check("read: get_snapshot", !(x = await call("get_snapshot", { id: snapOk })).isError && x.json?.snapshot?.id === snapOk, x.text.slice(0, 100));
    check("read: list_snapshots resource_type filter", !(x = await call("list_snapshots", { resource_type: "volume" })).isError && x.json.snapshots.every((s: { resource_type: string }) => s.resource_type === "volume"));
    x = await call("create_volume", { name: "mcpdo-live-vol-from-snap", region: REGION, size_gigabytes: 1, tags: [PERMITTED], snapshot_id: snapOk });
    if (check("create_volume from a permitted snapshot accepted", !x.isError, x.isError ? x.text : "")) track("volume", x.json.volume.id, "from-snapshot");
  }
  if (snapNo) {
    check("gate: create_volume from a non-permitted snapshot refused", (x = await call("create_volume", { name: "mcpdo-should-not-exist", region: REGION, size_gigabytes: 1, tags: [PERMITTED], snapshot_id: snapNo })).isError && /Snapshot .* has no permitted tags/.test(x.text), x.text);
    check("gate: delete_snapshot on the victim refused", (x = await call("delete_snapshot", { id: snapNo })).isError && /Mutation rejected/.test(x.text), x.text);
    check("victim snapshot still exists", (await raw("GET", `/snapshots/${snapNo}`)).status === 200);
  } else skip("snapshot refusals against a real victim", "no foreign-tagged snapshot could be created");

  // firewalls
  x = await call("create_firewall", { name: "mcpdo-fw", inbound_rules: [sshRule()], block_outbound: true, tags: [PERMITTED] });
  if (x.isError && DENIED.test(x.text)) skip("create_firewall / delete_firewall with permitted selectors", "token lacks firewall scopes; the selector semantics are still unverified against a live firewall");
  else if (check("create_firewall (permitted selector) accepted", !x.isError, x.text.slice(0, 120))) {
    const id: string = x.json.firewall.id;
    track("firewall", id);
    skip("firewall selector semantics", "inspect the firewall in the control panel: does it apply to droplets tagged " + PERMITTED + "?");
    check("gate: delete_firewall with only permitted selectors passes the gate", passedGate((x = await call("delete_firewall", { id }))), x.text.slice(0, 100));
  }
  check("gate: create_firewall selecting the victim droplet refused", (x = await call("create_firewall", { name: "mcpdo-fw", inbound_rules: [sshRule()], droplet_ids: [victim] })).isError && /has no permitted tags/.test(x.text), x.text);

  // deletes: with delete scopes they must succeed; without, our gate must pass them and DO must answer 403
  for (const [tool, id, kind] of [["delete_volume", myVol, "volume"], ["delete_droplet", mine, "droplet"]] as const) {
    x = await call(tool, { id });
    if (!x.isError) check(`${tool} deleted it`, await waitFor("gone", async () => (await raw("GET", `/${kind}s/${id}`)).status === 404, 90_000));
    else if (DENIED.test(x.text)) skip(tool, "token lacks delete scope; our gate passed it and DO answered 403, so a real delete was never observed");
    else check(`${tool} passes the gate`, passedGate(x), x.text.slice(0, 120));
  }
  if (snapOk) {
    x = await call("delete_snapshot", { id: snapOk });
    if (x.isError && DENIED.test(x.text)) skip("delete_snapshot", "token lacks delete scope; our gate passed it and DO answered 403");
    else check("delete_snapshot (permitted) passes the gate", passedGate(x), x.text.slice(0, 100));
  }
  check("gate: delete_droplet on the victim still refused", (await call("delete_droplet", { id: victim })).isError);
  console.log(`\nResources are in ${process.env.LIVE_LEDGER ?? ".live-ledger.json"}. Run \`npm run live:manifest\` to list what is left, \`npm run live:cleanup\` to delete it.`);
}
function sshRule() {
  return { protocol: "tcp", ports: "22", sources: { addresses: ["203.0.113.0/24"] } };
}
