// The K2 gate: one writer across processes, job ids, unresolved spends across time, restarts, a torn journal, and stop.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { freshHome } from "./helpers.js";
import { createAuthority, AuthorityDamaged } from "../src/authority/index.js";
import { journalFile, snapshotFile } from "../src/authority/journal.js";
import { setStop } from "../src/stop.js";
import { paths } from "../src/store.js";

const run = promisify(execFile);
const WORKER = fileURLToPath(new URL("./authority-worker.js", import.meta.url));
const HOUR = 3_600_000;
const START = Date.parse("2027-03-10T23:30:00Z");

const GRANT = { chains: ["base"], operations: ["send", "swap"], max_usd_per_tx: 100, max_usd_per_day: 100 };
const send = (usd, more = {}) => ({ operation: "send", chain: "base", asset: "USDC", usd, payee: "0xabc", ...more });

/** A fresh home with a grant, and an authority with a clock the test moves. */
function setup(grant = GRANT, options = {}) {
  const dir = freshHome();
  const clock = { t: START };
  const authority = createAuthority({ now: () => clock.t, ...options });
  if (grant) authority.setGrant(grant, { by: "owner" });
  return { dir, clock, authority, again: () => createAuthority({ now: () => clock.t, ...options }) };
}
const reserve = (authority, job_id, terms, client = "cli") => authority.reserve({ job_id, client, terms });
const lines = () => fs.readFileSync(journalFile(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** A real second process against the same kit home. */
async function client(args) {
  try {
    const { stdout } = await run(process.execPath, [WORKER, JSON.stringify(args)], { env: process.env });
    return JSON.parse(stdout);
  } catch (err) {
    if (err.signal === "SIGKILL") return JSON.parse(err.stdout);
    throw err;
  }
}

test("two processes each ask for 60 under a cap of 100: exactly one reserves", async () => {
  for (let round = 0; round < 3; round++) {
    setup(null);
    createAuthority().setGrant(GRANT, { by: "owner" });
    const at = Date.now() + 700;
    const got = await Promise.all([client({ job_id: "a", usd: 60, at }), client({ job_id: "b", usd: 60, at })]);
    assert.deepEqual(got.map((g) => g.decision).sort(), ["allow", "refuse"]);
    assert.deepEqual(got.find((g) => g.decision === "refuse").refusals.map((r) => r.rule), ["max_usd_per_day"]);
    assert.equal(createAuthority().spent().usd, 60);
  }
});

test("six processes ask for the same job at once: one reserves, five get that job", async () => {
  setup(null);
  createAuthority().setGrant(GRANT, { by: "owner" });
  const at = Date.now() + 900;
  const got = await Promise.all([1, 2, 3, 4, 5, 6].map(() => client({ job_id: "same", usd: 60, at })));
  assert.equal(got.filter((g) => g.decision === "allow").length, 1);
  assert.equal(got.filter((g) => g.decision === "existing").length, 5);
  assert.equal(createAuthority().spent().usd, 60);
});

test("a third client retrieves the job by id, altered terms conflict, another owner's id is another job", async () => {
  const { authority } = setup();
  const first = reserve(authority, "order-1", send(60));
  assert.equal(first.decision, "allow");
  assert.equal(first.owner_approval, false);
  assert.equal(first.job.grant_revision, 1);

  const seen = await client({ action: "get", job_id: "order-1" });
  assert.equal(seen.state, "reserved");
  assert.equal(seen.terms_digest, first.job.terms_digest);

  const again = reserve(authority, "order-1", send(60), "mcp");
  assert.equal(again.decision, "existing");
  assert.equal(again.job.client, "cli");
  for (const other of [send(61), send(60, { payee: "0xdef" }), send(60, { chain: "solana" }), send(60, { asset: "WETH" }), send(60, { operation: "swap" })]) {
    const r = reserve(authority, "order-1", other, "library");
    assert.equal(r.decision, "conflict");
    assert.equal(r.job.terms.usd, 60);
  }
  assert.equal(authority.spent().usd, 60, "nothing was reserved twice");
  assert.equal(authority.reserve({ job_id: "order-1", owner_scope: "other", client: "mcp", terms: send(40) }).decision, "allow");

  const made = authority.reserve({ client: "library", terms: send(0.5) });
  assert.equal(made.decision, "refuse", "the cap is used up");
  assert.match(made.job.job_id, /^[0-9a-f-]{36}$/);
});

test("one step per journal line, and the record is on disk before the answer", () => {
  const { authority } = setup();
  reserve(authority, "j", send(10));
  assert.equal(lines().at(-1).type, "reserved");
  assert.equal(authority.dispatch("j").ok, true);
  assert.equal(authority.progress("j", { note: "approval sent", provider_ref: "0x1" }).ok, true);
  assert.equal(authority.settle("j", { proof: "receipt", receipt: { tx: "0x2" } }).ok, true);
  assert.deepEqual(lines().map((l) => l.type), ["grant", "reserved", "dispatched", "progress", "settled"]);
  const job = authority.get("j");
  assert.deepEqual(job.steps.map((s) => s.state), ["reserved", "dispatched", "dispatched", "settled"]);
  assert.equal(job.provider_ref, "0x1");
  const existing = reserve(authority, "j", send(10));
  assert.equal(existing.decision, "existing");
  assert.deepEqual(existing.job.receipt, { tx: "0x2" });
  assert.equal(fs.statSync(journalFile()).mode & 0o777, 0o600);
  assert.equal(fs.statSync(snapshotFile()).mode & 0o777, 0o600);
});

test("only one caller may send a job, and a finished or unknown one is never sent again", () => {
  const { authority } = setup();
  reserve(authority, "j", send(10));
  assert.equal(authority.dispatch("j", { terms: send(11) }).reason, "job_conflict");
  assert.equal(authority.dispatch("j").ok, true);
  assert.deepEqual([authority.dispatch("j").ok, authority.dispatch("j").reason], [false, "the job is dispatched"]);
  assert.equal(authority.fail("j", { proof: "not_sent" }).ok, false, "after dispatch, not_sent can no longer be claimed");
  assert.equal(authority.unknown("j", { reason: "timeout" }).ok, true);
  assert.equal(authority.dispatch("j").ok, false);
  assert.equal(reserve(authority, "j", send(10)).decision, "existing", "an unknown result never allows a plain retry");
  assert.throws(() => authority.fail("j", {}), /proof/);
  assert.equal(authority.fail("j", { proof: "cannot_settle", reason: "nonce used by another final transaction" }).ok, true);
  assert.equal(authority.spent().usd, 0);
  assert.equal(authority.settle("j").ok, false);
  assert.equal(reserve(authority, "j", send(10)).decision, "existing");
  assert.equal(authority.dispatch("nothing").reason, "no_such_job");
});

test("an unresolved spend is still counted across midnight, after 25 hours and after 100 days; settling counts it once", () => {
  const { authority, clock } = setup({ ...GRANT, max_usd_per_day: 10 });
  reserve(authority, "j", send(8));
  authority.dispatch("j");
  authority.unknown("j", { reason: "no answer" });
  for (const hours of [1, 23, 25, 2400]) {
    clock.t = START + hours * HOUR;
    assert.equal(reserve(authority, `n${hours}`, send(4)).decision, "refuse", `after ${hours} hours`);
    assert.equal(authority.spent().usd, 8);
  }
  assert.equal(authority.spent().held_usd, 8);
  // Proven at last, and it happened 30 hours ago: counted at that time, so already out of the window.
  clock.t = START + 30 * HOUR;
  const done = authority.settle("j", { settled_at: new Date(START + HOUR).toISOString(), proof: "receipt" });
  assert.equal(done.job.counted_at, new Date(START + HOUR).toISOString());
  assert.equal(authority.spent().usd, 0);
});

test("settling a held spend without a time counts it from now: the budget is not reset", () => {
  const { authority, clock } = setup({ ...GRANT, max_usd_per_day: 10 });
  reserve(authority, "j", send(8));
  authority.dispatch("j");
  authority.unknown("j");
  clock.t = START + 30 * HOUR;
  assert.equal(authority.settle("j").ok, true);
  assert.equal(authority.spent().usd, 8);
  assert.equal(authority.spent().held_usd, 0);
  clock.t += 23 * HOUR;
  assert.equal(authority.spent().usd, 8);
  clock.t += HOUR;
  assert.equal(authority.spent().usd, 0);
});

test("only the owner clears a hold, with a note, and it is written down", () => {
  const { authority } = setup();
  reserve(authority, "j", send(60));
  authority.dispatch("j");
  authority.unknown("j");
  assert.throws(() => authority.clearHold("j", { by: "agent", note: "x" }), /owner/);
  assert.throws(() => authority.clearHold("j", { by: "owner", note: " " }), /note/);
  assert.equal(authority.clearHold("j", { by: "owner", note: "checked the explorer: not there" }).ok, true);
  assert.deepEqual([lines().at(-1).type, lines().at(-1).by, lines().at(-1).note], ["hold_cleared", "owner", "checked the explorer: not there"]);
  assert.equal(authority.get("j").state, "failed");
  assert.equal(authority.spent().usd, 0);
});

test("restart between reserve and dispatch: the same job comes back, sent once, never reserved twice", async () => {
  setup(null);
  createAuthority().setGrant(GRANT, { by: "owner" });
  const first = await client({ job_id: "j", usd: 60, crash: true });
  assert.equal(first.decision, "allow");
  const authority = createAuthority();
  const again = authority.reserve({ job_id: "j", client: "cli", terms: send(60) });
  assert.deepEqual([again.decision, again.job.state], ["existing", "reserved"]);
  assert.equal(authority.spent().usd, 60);
  assert.equal(authority.dispatch("j").ok, true);
  assert.equal(authority.dispatch("j").ok, false);
});

test("restart between dispatch and result: still counted, not sendable again", async () => {
  setup(null);
  createAuthority().setGrant(GRANT, { by: "owner" });
  createAuthority().reserve({ job_id: "j", client: "cli", terms: send(60) });
  const sent = await client({ action: "dispatch", job_id: "j", crash: true });
  assert.equal(sent.ok, true);
  const authority = createAuthority({ now: () => Date.now() + 72 * HOUR });
  assert.deepEqual([authority.get("j").state, authority.spent().usd, authority.dispatch("j").ok], ["dispatched", 60, false]);
});

test("a torn last line is dropped and cut off; nothing is lost and nothing doubled", () => {
  for (const tail of ['{"seq":4,"prev":"', "{half a line}\n", "\u0000\u0000\u0000\n"]) {
    const { authority, again } = setup();
    reserve(authority, "j", send(60));
    authority.dispatch("j");
    authority.unknown("j");
    fs.appendFileSync(journalFile(), tail);
    const after = again();
    assert.deepEqual([after.get("j").state, after.spent().usd], ["held", 60]);
    assert.equal(reserve(after, "j", send(60)).decision, "existing");
    assert.equal(reserve(after, "k", send(40)).decision, "allow");
    fs.rmSync(snapshotFile());
    assert.equal(again().spent().usd, 100, "the journal alone rebuilds the state");
    assert.deepEqual(lines().map((l) => l.seq), [1, 2, 3, 4, 5], "the torn tail is gone: every line is whole and in order");
  }
});

test("a snapshot that is stale, missing or damaged is rebuilt from the journal", () => {
  const { authority, again } = setup();
  reserve(authority, "a", send(10));
  const stale = fs.readFileSync(snapshotFile());
  reserve(authority, "b", send(20));
  fs.writeFileSync(snapshotFile(), stale);
  assert.equal(again().spent().usd, 30);
  fs.writeFileSync(snapshotFile(), fs.readFileSync(snapshotFile(), "utf8").replace('"usd_micro":10000000', '"usd_micro":1'));
  assert.equal(again().spent().usd, 30);
  fs.writeFileSync(snapshotFile(), "not json");
  assert.equal(again().spent().usd, 30);
});

test("a journal that was cut, edited or reordered allows nothing", () => {
  for (const damage of [
    (l) => l.slice(0, -1),
    (l) => [l[0], l[2], l[1], ...l.slice(3)],
    (l) => l.map((x) => x.replace('"usd":10', '"usd":1')),
    (l) => ["rubbish", ...l.slice(1)],
  ]) {
    const { authority, again } = setup();
    reserve(authority, "a", send(10));
    reserve(authority, "b", send(10));
    reserve(authority, "c", send(10));
    const l = fs.readFileSync(journalFile(), "utf8").split("\n").filter(Boolean);
    const out = damage(l);
    fs.writeFileSync(journalFile(), out.join("\n") + "\n");
    if (out.length === l.length) fs.rmSync(snapshotFile());
    assert.throws(() => reserve(again(), "d", send(1)), AuthorityDamaged);
  }
});

test("a writer that died holding the lock does not block the next one", () => {
  const { authority } = setup();
  const lock = paths.lock("authority");
  fs.writeFileSync(lock, `999999999 ${new Date(Date.now() - 60_000).toISOString()}`);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  assert.equal(reserve(authority, "j", send(10)).decision, "allow");
});

test("stop refuses new work for every client at once; the delegated exits go on", () => {
  const { authority, again } = setup();
  reserve(authority, "before", send(10));
  authority.stop({ by: "agent", reason: "something looks wrong" });
  const other = again();
  assert.deepEqual(reserve(other, "after", send(10), "mcp").refusals.map((r) => r.rule), ["kit_stopped"]);
  const sent = other.dispatch("before");
  assert.deepEqual([sent.ok, sent.reason, sent.job.state], [false, "refused", "refused"]);
  assert.equal(other.spent().usd, 0);
  for (const operation of ["perps close", "perps close-all", "perps revoke", "passport cancel-claim"]) {
    assert.equal(reserve(other, operation, { operation }).decision, "allow", operation);
    assert.equal(other.dispatch(operation).ok, true);
  }
  assert.equal(reserve(other, "open", { operation: "perps open" }).decision, "refuse");
  assert.throws(() => other.resume({ by: "agent" }), /owner/);
  other.resume({ by: "owner" });
  assert.equal(reserve(other, "after", send(10)).decision, "allow", "a refused job is judged again");
});

test("the kit's own stop is honoured", () => {
  const { authority } = setup();
  setStop();
  assert.deepEqual(reserve(authority, "j", send(10)).refusals.map((r) => r.rule), ["kit_stopped"]);
});

test("the authority a test or a library gets can name its own exits", () => {
  const { authority } = setup(GRANT, { riskReducing: [], kitStopped: () => true });
  assert.equal(reserve(authority, "x", { operation: "perps close" }).decision, "refuse");
});

test("an asset with no price is reserved only under a unit cap", () => {
  const meme = (amount_units) => ({ operation: "send", chain: "base", asset: "0xmeme", amount_units, payee: "0xabc" });
  const plain = setup();
  assert.deepEqual(reserve(plain.authority, "j", meme("5")).refusals.map((r) => r.rule), ["no_price"]);
  const capped = setup({ ...GRANT, unit_caps: [{ chain: "base", asset: "0xmeme", per_24h_units: "8" }] });
  assert.equal(reserve(capped.authority, "j", meme("5")).decision, "allow");
  assert.deepEqual(reserve(capped.authority, "k", meme("5")).refusals.map((r) => r.rule), ["unit_cap_per_day"]);
  assert.equal(capped.authority.spent().usd, 0);
  // Sent and settled, it counts for 24 hours; after them the cap is free again.
  capped.authority.dispatch("j");
  capped.authority.settle("j", { proof: "confirmed" });
  capped.clock.t += 23 * HOUR;
  assert.deepEqual(reserve(capped.authority, "l", meme("5")).refusals.map((r) => r.rule), ["unit_cap_per_day"]);
  capped.clock.t += 2 * HOUR;
  assert.equal(reserve(capped.authority, "m", meme("5")).decision, "allow");
  // With no known outcome it is held, and keeps counting however old.
  capped.authority.dispatch("m");
  capped.authority.unknown("m", { reason: "no answer" });
  capped.clock.t += 900 * HOUR;
  assert.deepEqual(reserve(capped.authority, "n", meme("5")).refusals.map((r) => r.rule), ["unit_cap_per_day"]);
});

test("the owner's ask mode is repeated to the client, per kind of spend; only the owner sets a grant", () => {
  const { authority } = setup({ ...GRANT, operations: ["send", "checkout"], approval: "ask", purchase_approval: "auto" });
  assert.equal(reserve(authority, "a", send(1)).owner_approval, true);
  assert.equal(reserve(authority, "b", { operation: "checkout", chain: "base", usd: 1, payee: "0xabc" }).owner_approval, false);
  assert.throws(() => authority.setGrant(GRANT), /owner/);
  assert.throws(() => authority.reserve({ client: "web", terms: send(1) }), /client/);
});
