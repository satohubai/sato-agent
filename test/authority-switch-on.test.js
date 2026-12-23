// SATO_AGENT_AUTHORITY turned on after spends it did not record (made with the switch off or in shadow mode, or of a kind it
// does not decide): the sealed ledger's spends of the last 24 hours count in the authority's totals too, each one once.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome } from "./helpers.js";

freshHome();
const { initWallet } = await import("../src/wallet.js");
const { loadPolicy, setPolicy } = await import("../src/policy.js");
const { read, record, reserve } = await import("../src/ledger.js");
const { paths } = await import("../src/store.js");
const { Refused } = await import("../src/errors.js");
const { createAuthority } = await import("../src/authority/index.js");
const { authorizeSend, peekJobs, standingCapCovers } = await import("../src/authority/send.js");
const { journalFile } = await import("../src/authority/journal.js");

const { unitsUsed } = await import("../src/authority/grants.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = new URL("./approval-preload.js", import.meta.url).href;
const TO = "0x00000000000000000000000000000000000000bb";
const mode = (m) => (m ? (process.env.SATO_AGENT_AUTHORITY = m) : delete process.env.SATO_AGENT_AUTHORITY);
const spend = (usd, more = {}) => ({ kind: "send", chain: "base", asset: "USDC", usd, to: TO, ...more });
const newFolder = async () => {
  freshHome();
  await initWallet();
  setPolicy({ chains: "base", perTx: "80", perDay: "100" });
};
async function sent(usd, { final = "confirmed", ...more } = {}) {
  const row = await reserve(loadPolicy(), spend(usd, more));
  if (final) record({ id: row.id, status: final });
  return row;
}
const usdOf = () => createAuthority().spent().usd;
const journal = () => fs.readFileSync(journalFile(), "utf8");
const judge = (usd) => authorizeSend({ spend: spend(usd), policyText: fs.readFileSync(paths.policy(), "utf8"), ledgerRefusals: [], rows: read().rows }).refusals.map((r) => r.rule);

for (const before of [undefined, "shadow"]) {
  test(`a send made ${before ?? "with the switch off"} counts in the authority's 24-hour total once it is on again`, async () => {
    await newFolder();
    mode("on");
    await sent(10); // the authority takes over the history here
    mode(before);
    await sent(60);
    assert.equal(usdOf(), 10, "the gap: its own record does not have the send made meanwhile");
    mode("on");
    await sent(5);
    assert.equal(usdOf(), 75);
    assert.deepEqual(judge(30), ["max_usd_per_day"], "the authority by itself refuses over the combined total");
    await assert.rejects(reserve(loadPolicy(), spend(30)), (e) => e instanceof Refused && e.refusals.some((r) => r.rule === "max_usd_per_day"));
    mode(undefined);
  });
}

test("a spend both records hold counts once, however often the totals are taken", async () => {
  await newFolder();
  mode(undefined);
  await sent(10); // in the history taken over at the first send with the switch on
  mode("on");
  await sent(11); // reserved by the authority itself
  mode(undefined);
  await sent(12); // ledger only
  await sent(13, { job_id: "mine-1" }); // ledger only, under the caller's job id
  mode("on");
  await sent(1);
  await sent(2);
  assert.equal(usdOf(), 49);
  const jobs = createAuthority().jobs();
  assert.equal(jobs.length, 6);
  assert.equal(jobs.filter((j) => j.job_id === "mine-1").length, 1);
  assert.equal(peekJobs(read().rows).length, 6);
  assert.equal(createAuthority().adopt(read().rows), 0);
  mode(undefined);
});

test("an unfinished spend made with the switch off counts as spent, a released one does not, and a cleared hold stays cleared", async () => {
  await newFolder();
  mode("on");
  await sent(1);
  mode(undefined);
  await sent(40, { final: null, job_id: "open-1" });
  await sent(30, { final: "failed" });
  mode("on");
  assert.equal(peekJobs(read().rows).find((j) => j.job_id === "open-1")?.state, "held", "listed before the next send writes it");
  await sent(2);
  assert.equal(usdOf(), 43);
  assert.equal(createAuthority().clearHold("open-1", { by: "owner", note: "test" }).ok, true);
  await sent(3);
  assert.equal(usdOf(), 6, "the owner's clearHold is not undone");
  mode(undefined);
});

test("a standing cap in the token's own units counts what was sent with the switch off", async () => {
  await newFolder();
  const token = "0x00000000000000000000000000000000000000cc";
  setPolicy({ chains: "base", perTx: "80", perDay: "100", unitCap: [`base:${token}:none:10`] });
  const policy = loadPolicy();
  const cap = { chain: "base", asset: token, per_tx_units: null, per_24h_units: "10" };
  const withCap = { ...policy, unit_caps: [cap] };
  const plan = { chain: "base", asset: { address: token }, units: 5n };
  mode("on");
  await sent(1);
  assert.equal(standingCapCovers(withCap, plan, read().rows), true);
  record({ kind: "send", status: "submitted", chain: "base", asset_address: token, amount_units: "8", usd: null, unpriced: true, to: TO });
  assert.equal(standingCapCovers(withCap, plan, read().rows), false);
  mode(undefined);
});

for (const [name, damage, rule] of [
  ["changed", (text) => text.replace('"usd":60', '"usd":1'), /ledger/],
  ["unreadable", (text) => `${text}not json\n`, /ledger/],
]) {
  test(`a ledger that is ${name} still refuses the send, and nothing from it is written into the authority's record`, async () => {
    await newFolder();
    mode("on");
    await sent(1);
    mode(undefined);
    await sent(60);
    fs.writeFileSync(paths.ledger(), damage(fs.readFileSync(paths.ledger(), "utf8")));
    mode("on");
    await assert.rejects(reserve(loadPolicy(), spend(1)), (e) => e instanceof Refused && e.refusals.some((r) => rule.test(r.rule)));
    assert.equal(journal().includes('"adopted"'), false);
    mode(undefined);
  });
}

test("a journal job that takes less than the ledger row with its job id does not cover it: both count", async () => {
  await newFolder();
  const token = "0x00000000000000000000000000000000000000cc";
  const units = (n) => ({ asset_address: token, amount_units: String(n), job_id: "same-1" });
  mode("on");
  await sent(2); // the authority takes over the history here
  // Killed after the journal write and before the ledger row.
  assert.deepEqual(authorizeSend({ spend: spend(1, units(1)), policyText: fs.readFileSync(paths.policy(), "utf8"), ledgerRefusals: [], rows: read().rows }).refusals, []);
  mode(undefined);
  await sent(50, units(50));
  mode("on");
  assert.equal(peekJobs(read().rows).length, 3);
  assert.equal(createAuthority().adopt(read().rows), 1);
  assert.equal(usdOf(), 53);
  assert.equal(unitsUsed(createAuthority().jobs(), { chain: "base", asset: token, payee: null }, Date.now()), 51n);
  assert.equal(createAuthority().adopt(read().rows), 0, "once");
  assert.equal(usdOf(), 53);
  mode(undefined);
});

test("`holds clear` writes nothing from a ledger that does not match its seal", async () => {
  await newFolder();
  mode("on");
  await sent(1, { final: null, job_id: "held-1" });
  createAuthority().unknown("held-1", { reason: "test" });
  mode(undefined);
  await sent(60);
  fs.writeFileSync(paths.ledger(), fs.readFileSync(paths.ledger(), "utf8").replace('"usd":60', '"usd":1'));
  const clear = (...more) => spawnSync(process.execPath, ["--import", PRELOAD, BIN, "holds", "clear", "held-1", ...more], { env: { ...process.env, SATO_AGENT_AUTHORITY: "on", SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" }, encoding: "utf8" });
  const asked = clear();
  assert.equal(asked.status, 5, asked.stderr);
  const done = clear("--approve", /--approve (\S+)/.exec(asked.stdout + asked.stderr)[1].replace(/[`.]+$/, ""));
  assert.equal(done.status, 0, done.stderr);
  assert.equal(journal().includes('"adopted"'), false);
  assert.equal(journal().includes('"hold_cleared"'), true, "the hold already in the authority's record is still cleared");
});

// A line added by hand says a held send failed (the hold would be gone) or went through (it would stop counting after 24 hours).
for (const forged of ["failed", "confirmed"]) {
  test(`a forged "${forged}" line in the ledger changes no job in the authority's record, on a send or on holds clear`, async () => {
    await newFolder();
    mode("on");
    await sent(1, { final: null, job_id: "held-x" });
    const y = await sent(2, { final: null, job_id: "held-y" });
    for (const id of ["held-x", "held-y"]) createAuthority().unknown(id, { reason: "test" });
    const jobY = () => createAuthority().jobs().find((j) => j.job_id === "held-y");
    const before = jobY();
    fs.appendFileSync(paths.ledger(), `${JSON.stringify({ id: y.id, status: forged, ts: new Date().toISOString() })}\n`);

    await assert.rejects(reserve(loadPolicy(), spend(1)), (e) => e instanceof Refused && e.refusals.some((r) => r.rule === "ledger_tampered"));
    assert.deepEqual(jobY(), before, "a refused send writes nothing from it");

    const clear = (...more) => spawnSync(process.execPath, ["--import", PRELOAD, BIN, "holds", "clear", "held-x", ...more], { env: { ...process.env, SATO_AGENT_AUTHORITY: "on", SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" }, encoding: "utf8" });
    const asked = clear();
    assert.equal(asked.status, 5, asked.stderr);
    const done = clear("--approve", /--approve (\S+)/.exec(asked.stdout + asked.stderr)[1].replace(/[`.]+$/, ""));
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(jobY(), before, "`holds clear` writes nothing from it");
    mode(undefined);
  });
}
