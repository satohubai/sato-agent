// A spend the owner released with `holds clear` and that went through after all counts again toward a unit cap in the spending
// authority too: an unpriced token is $0 in the ledger's dollar total, so the unit cap is the only thing that holds it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome } from "./helpers.js";

freshHome();
const { addresses, initWallet } = await import("../src/wallet.js");
const { loadPolicy, setPolicy } = await import("../src/policy.js");
const { read, record, reserve } = await import("../src/ledger.js");
const { paths } = await import("../src/store.js");
const { reconcile, releaseUnfinished } = await import("../src/reconcile.js");
const { createAuthority } = await import("../src/authority/index.js");
const { authorizeSend, peekJobs, standingCapCovers } = await import("../src/authority/send.js");
const { unitsUsed } = await import("../src/authority/grants.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = new URL("./approval-preload.js", import.meta.url).href;
const TO = "0x00000000000000000000000000000000000000bb";
const TOKEN = "0x00000000000000000000000000000000000000cc";
const CAP = { chain: "base", asset: TOKEN, payee: null, per_tx_units: null, per_24h_units: "1000" };
const HASH = `0x${"66".repeat(32)}`;
const mode = (m) => (m ? (process.env.SATO_AGENT_AUTHORITY = m) : delete process.env.SATO_AGENT_AUTHORITY);
const spend = (more = {}) => ({ kind: "send", chain: "base", asset: "TKN", asset_address: TOKEN, amount_units: "1000", usd: null, unpriced: true, to: TO, ...more });
const dollar = () => ({ kind: "send", chain: "base", asset: "USDC", usd: 1, to: TO });
const newFolder = async () => {
  freshHome();
  await initWallet();
  setPolicy({ chains: "base", perTx: "80", perDay: "100", unitCaps: [`base:${TOKEN}:none:1000`] });
};
const firstImport = async () => {
  const row = await reserve(loadPolicy(), dollar());
  record({ id: row.id, status: "confirmed" });
};
/** The line a command writes when it has signed: the outcome is not known from here on. */
const signed = (id) => record({ id, status: "signed", tx: HASH, tx_nonce: 9 });
const used = () => unitsUsed(createAuthority().jobs(), CAP, Date.now());

/** The owner's `holds clear`, as typed: asked, then approved with the code. */
function holdsClear(job_id) {
  const run = (...more) => spawnSync(process.execPath, ["--import", PRELOAD, BIN, "holds", "clear", job_id, ...more], { env: { ...process.env, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" }, encoding: "utf8" });
  const asked = run();
  assert.equal(asked.status, 5, asked.stderr);
  const done = run("--approve", /--approve (\S+)/.exec(asked.stdout + asked.stderr)[1].replace(/[`.]+$/, ""));
  assert.equal(done.status, 0, done.stderr);
}

/** A chain whose finalized block holds the transaction with this status. */
const chain = (status) => () => ({
  getChainId: async () => 8453,
  getBlock: async ({ blockTag, blockNumber }) => ({ number: blockTag === "finalized" ? 1000n : blockTag === "latest" ? 1050n : blockNumber, hash: `0x${"0".repeat(63)}b`, timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
  getTransactionReceipt: async () => ({ transactionHash: HASH, from: addresses().base, status, blockNumber: 900n, blockHash: `0x${"0".repeat(63)}b` }),
});
const prove = async (status) => {
  const res = await reconcile({ evm: chain(status) });
  assert.equal(res.released.length, 1, JSON.stringify(res));
  assert.equal(res.released[0].counts_again, status === "success");
};

/** A second 1,000 units the same day: not covered by the standing cap (the owner is asked), and refused by the authority. */
async function secondSendIsOverTheCap() {
  const policy = loadPolicy();
  assert.equal(standingCapCovers(policy, { chain: "base", asset: { address: TOKEN }, units: 1000n }, read().rows), false, "the owner is asked");
  await assert.rejects(reserve(loadPolicy(), spend()), (e) => e.refusals?.some((r) => r.rule === "unit_cap_per_day"));
}

async function countsOnce(id) {
  await secondSendIsOverTheCap();
  assert.equal(used(), 1000n, "counted once, not twice");
  const counted = createAuthority().jobs().filter((j) => j.terms.amount_units === "1000" && j.state === "settled");
  assert.equal(counted.length, 1);
  assert.equal(counted[0].counted_at, read().rows.find((r) => r.id === id).ts, "from the time of the spend");
  assert.equal(createAuthority().adopt(read().rows), 0, "and not written again");
  assert.equal(unitsUsed(peekJobs(read().rows), CAP, Date.now()), 1000n);
}

test("send, `holds clear`, then found to have landed: the job under its own id counts again", async () => {
  await newFolder();
  mode("on");
  await firstImport();
  const { id } = await reserve(loadPolicy(), spend({ job_id: "units-1" }));
  signed(id);
  assert.equal(used(), 1000n);
  holdsClear("units-1");
  assert.equal(used(), 0n);
  await prove("success");
  await countsOnce(id);
  assert.equal(createAuthority().jobs().filter((j) => j.job_id === "units-1" || j.job_id === `ledger:${id}`).length, 1, "one record for the spend");
  assert.equal(createAuthority().get("units-1").state, "settled");
  mode(undefined);
});

test("send, `holds clear`, then found to have landed: the job stored as `ledger:<row id>` counts again", async () => {
  await newFolder();
  mode("on");
  await firstImport();
  const { id } = record({ ...spend(), status: "submitted" });
  signed(id);
  createAuthority().adopt(read().rows);
  assert.equal(createAuthority().get(`ledger:${id}`).state, "held");
  holdsClear(`ledger:${id}`);
  assert.equal(used(), 0n);
  await prove("success");
  await countsOnce(id);
  assert.equal(createAuthority().get(`ledger:${id}`).state, "settled");
  mode(undefined);
});

test("released and landed before the authority was ever on: the first import counts it", async () => {
  await newFolder();
  mode(undefined);
  const { id } = record({ ...spend(), status: "submitted", job_id: "early-1" });
  signed(id);
  releaseUnfinished(id);
  await prove("success");
  mode("on");
  // The history is taken over at this send.
  authorizeSend({ spend: dollar(), policyText: fs.readFileSync(paths.policy(), "utf8"), ledgerRefusals: [], rows: read().rows });
  assert.equal(createAuthority().get("early-1").state, "settled");
  await countsOnce(id);
  mode(undefined);
});

test("control: a released spend proven never to go through frees the units", async () => {
  await newFolder();
  mode("on");
  await firstImport();
  const { id } = await reserve(loadPolicy(), spend({ job_id: "units-2" }));
  signed(id);
  holdsClear("units-2");
  await prove("reverted");
  assert.equal(standingCapCovers(loadPolicy(), { chain: "base", asset: { address: TOKEN }, units: 1000n }, read().rows), true);
  await reserve(loadPolicy(), spend());
  assert.equal(used(), 1000n, "the new send only");
  assert.equal(createAuthority().get("units-2").state, "failed");
  mode(undefined);
});
