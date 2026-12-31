// A spend with no proven outcome counts against the limits until it is resolved, however old it is (audit finding B1).
// Practice folder, a seller on this computer that drops the paid request, and a child process whose clock is moved forward.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { freshHome, raisesInForce } from "./helpers.js";

freshHome();
const { read, record, reserve, spentLast24h } = await import("../src/ledger.js");
const readRows = () => read().rows;
const { loadPolicy, setPolicy } = await import("../src/policy.js");
const { addresses, initWallet } = await import("../src/wallet.js");
initWallet();
const { reconcile, reconcileLines, releaseUnfinished } = await import("../src/reconcile.js");
const { usdInDay } = await import("../src/automation/runner.js");

const root = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(root, "bin/sato-agent.js");
const scratch = mkdtempSync(join(tmpdir(), "sato-unresolved-"));
const folder = join(scratch, "home");
const TO = "0x1111111111111111111111111111111111111111";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let server;
let origin;

/** `--import` that moves a child's clock forward by `hours`, as the audit did. */
const clock = (hours) => {
  const body = `const N=Date;const o=${hours * HOUR};globalThis.Date=class extends N{static now(){return N.now()+o}constructor(...v){super(...(v.length?v:[N.now()+o]))}};`;
  return `--import=data:text/javascript;base64,${Buffer.from(body).toString("base64")}`;
};
const childEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SATO_") || k === "SATO_AGENT_AUTHORITY")), HOME: scratch, SATO_AGENT_HOME: folder, SATO_AGENT_KEYSTORE: "file", SATO_AGENT_APPROVAL_WAIT: "0" });

function cli(args, hours = 0) {
  const argv = [...(hours ? [clock(hours)] : []), BIN, ...args];
  return new Promise((resolve) => {
    execFile(process.execPath, argv, { cwd: root, env: childEnv(), timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr, text: stdout + stderr }));
  });
}
const json = async (args, hours = 0) => {
  const r = await cli([...args, "--practice", "--json"], hours);
  return { ...r, doc: JSON.parse(r.stdout) };
};
/** A command the owner approves with the one-time code it prints. */
async function owner(args, hours = 0) {
  let r = await cli(args, hours);
  if (r.code === 5) r = await cli([...args, "--approve", /--approve ([0-9a-f]{8})/.exec(r.stderr)[1]], hours);
  assert.equal(r.code, 0, r.text);
  return r;
}
const send = (job, hours = 0) => json(["send", "--chain", "base", "--to", TO, "--amount", "60", "--job-id", job], hours);
const refusedForDay = (r, label) => {
  assert.equal(r.code, 3, `${label}: ${r.text}`);
  assert.match(r.stdout, /max_usd_per_day/, label);
};

before(async () => {
  server = createServer((req, res) => {
    const accepts = [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "60000000", payTo: TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
    if (!req.headers["payment-signature"]) {
      res.writeHead(402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: `${origin}${req.url}` }, accepts }) });
      return res.end("{}");
    }
    req.socket.destroy(); // the seller takes the signed payment and drops the connection
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

test("an unfinished payment keeps counting at 23, 24, 25 and 49 hours, from the CLI and the MCP action tools; status, overview and holds agree", async (t) => {
  await owner(["practice", "start"]);
  await owner(["policy", "set", "--chains", "base", "--per-tx", "100", "--per-day", "100", "--check-gate", "off", "--practice"]);
  const paid = await json(["pay", `${origin}/lost`, "--chain", "base", "--job-id", "floating"]);
  assert.equal(paid.code, 4, paid.text);

  for (const h of [0, 23, 24, 25, 49]) refusedForDay(await send(`second-${h}`, h), `+${h}h`);

  for (const h of [0, 25]) {
    const status = (await json(["status"], h)).doc;
    assert.equal(status.spent_24h_usd, 60, `status at +${h}h`);
    assert.equal(status.unfinished.counted_24h_usd, 60);
    const overview = (await json(["overview"], h)).doc;
    assert.equal(overview.spending.used_24h_usd, 60, `overview at +${h}h`);
    assert.equal(overview.spending.remaining_24h_usd, 40);
    const holds = (await json(["holds"], h)).doc;
    assert.equal(holds.unfinished_usd, 60, `holds at +${h}h`);
    assert.equal(holds.holds.length, 1, JSON.stringify(holds.holds));
    const [hold] = holds.holds;
    assert.deepEqual([hold.job_id, hold.usd, hold.kind, hold.chain], ["floating", 60, "x402", "base"]);
    assert.equal(typeof hold.ledger_id, "string");
    assert.ok(hold.resolve_with.includes("sato-agent reconcile --practice"), hold.resolve_with.join());
    // Signed moments ago, the payment can still be used: `holds clear` is offered only once it cannot.
    assert.equal(hold.resolve_with.includes("sato-agent holds clear --practice floating"), h === 25, hold.resolve_with.join());
    assert.equal(hold.clearable_after === null, h === 25);
  }
  const text = await cli(["holds", "--practice"], 25);
  assert.match(text.stdout, /floating {2}x402 on base {2}\$60 {2}25h old/);

  // The MCP action path, in a server whose clock is 25 hours on.
  await owner(["mcp", "actions", "on", "--practice"]);
  const transport = new StdioClientTransport({ command: process.execPath, args: [clock(25), BIN, "mcp", "--practice"], env: childEnv(), stderr: "pipe" });
  transport.stderr.on("data", () => {});
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));
  const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent;
  const dry = await call("send", { chain: "base", to: TO, amount: "60" });
  assert.equal(dry.sato_agent.ok, false, JSON.stringify(dry));
  assert.match(JSON.stringify(dry), /max_usd_per_day/);
  const go = await call("send", { chain: "base", to: TO, amount: "60", dry_run: false, job_id: "from-mcp" });
  assert.equal(go.sato_agent.ok, false, JSON.stringify(go));
  assert.match(JSON.stringify(go), /max_usd_per_day/);
  assert.equal((await call("overview")).spending.used_24h_usd, 60);
  assert.equal((await call("holds")).holds.length, 1);
  const limits = (await call("mcp_status")).limits;
  assert.deepEqual([limits.used_usd_24h, limits.left_usd_24h], [60, 40]);
});

test("`reconcile` with no proof leaves it counted; the owner's `holds clear` stops it counting, in the ledger", async () => {
  // A practice chain cannot say whether an authorization was used, so there is no proof either way.
  await json(["reconcile"], 26);
  assert.equal((await json(["status"], 26)).doc.spent_24h_usd, 60);
  const asked = await cli(["holds", "clear", "floating", "--practice"], 90);
  assert.equal(asked.code, 5, asked.text);
  assert.match(asked.stdout, /does not prove the spend failed/);
  refusedForDay(await send("still-blocked", 90), "asked, not approved");
  await owner(["holds", "clear", "floating", "--practice"], 90);
  assert.deepEqual((await json(["holds"], 90)).doc.holds, []);
  assert.equal((await json(["status"], 90)).doc.spent_24h_usd, 0);
  const next = await send("cleared", 90);
  assert.equal(next.code, 0, next.text);
});

const at = (ms) => new Date(ms).toISOString();
const reserved = (kind, more = {}) => record({ kind, status: "submitted", chain: "base", asset: "USDC", usd: 60, to: TO, ...more });

test("a confirmed spend ages out at 24 hours exactly, as before", () => {
  const t0 = Date.parse("2026-01-10T00:00:00Z");
  const { id } = reserved("send", { ts: at(t0) });
  record({ id, status: "confirmed", tx: "0x1" });
  assert.equal(spentLast24h(t0 + DAY - 1).usd, 60);
  assert.equal(spentLast24h(t0 + DAY).usd, 0);
});

test("a swap and a payment with no outcome count at any age, once; proof settles each from its own time", async () => {
  const t0 = Date.now() - 80 * HOUR;
  const swap = reserved("swap", { ts: at(t0), usd: 30, sato_fee_bps: 0, job_id: "auto:r1:a" });
  record({ id: swap.id, status: "signed", tx: `0x${"11".repeat(32)}`, tx_nonce: 4 });
  const pay = reserved("x402", { ts: at(t0), usd: 20 });
  record({ id: pay.id, status: "signed_unconfirmed" });
  const now = spentLast24h();
  assert.deepEqual([now.usd, now.swaps], [50, 1], "an unfinished swap still counts toward the swaps a day");
  assert.deepEqual([now.older_unfinished_usd, now.older_unfinished_swaps], [50, 1]);
  assert.equal(spentLast24h(t0 + 1000 * DAY).usd, 50);
  assert.equal(usdInDay([], "r1", Date.now()), 30, "a rule's daily cap counts its unfinished run too");

  record({ id: swap.id, status: "confirmed", tx: `0x${"11".repeat(32)}` });
  assert.equal(spentLast24h().usd, 20, "confirmed 80 hours after it was made: out of the total, not counted afresh");
  assert.equal(usdInDay([], "r1", Date.now()), 0);
  record({ id: pay.id, status: "failed", reason: "test" });
  assert.equal(spentLast24h().usd, 0);

  const recent = reserved("send", { ts: at(Date.now() - HOUR) });
  record({ id: recent.id, status: "submitted", tx: "0x2" });
  record({ id: recent.id, status: "confirmed", tx: "0x2" });
  assert.equal(spentLast24h().usd, 60, "one spend, however many lines it has");
  await reconcile();
  assert.equal(spentLast24h().usd, 60);
});

/** A chain that answers only what reconcile asks of it, with a finalized block. */
const chain = (more) => () => ({
  getChainId: async () => 8453,
  getBlock: async ({ blockTag, blockNumber }) => {
    const number = blockTag === "finalized" ? 1000n : blockTag === "latest" ? 1050n : blockNumber;
    return { number, hash: `0x${"0".repeat(63)}b`, timestamp: BigInt(Math.floor(Date.now() / 1000)) };
  },
  ...more,
});

test("`reconcile` proving an old spend can never go through frees it, and the next $60 is reserved; proof that it did go through counts it from its own time", async () => {
  raisesInForce(setPolicy)({ chains: ["base"], perTx: "100", perDay: "100" });
  const spend = { kind: "send", chain: "base", asset: "USDC", usd: 60, to: TO };
  const refused = () => assert.rejects(reserve(loadPolicy(), spend), (e) => e.refusals.some((r) => r.rule === "max_usd_per_day"));
  const receipt = (status, hash) => async () => ({ transactionHash: hash, from: addresses().base, status, blockNumber: 900n, blockHash: `0x${"0".repeat(63)}b` });
  const old = (hash) => {
    const { id } = reserved("send", { ts: at(Date.now() - 25 * HOUR) });
    record({ id, status: "signed", tx: hash, tx_nonce: 7 });
    return id;
  };
  // The test before left one confirmed $60 from an hour ago: release it for a clean total.
  for (const r of [...new Set(readRows().map((x) => x.id))]) record({ id: r, status: "failed", reason: "test" });

  const reverted = `0x${"22".repeat(32)}`;
  old(reverted);
  await refused();
  await reconcile({ evm: chain({ getTransactionReceipt: receipt("reverted", reverted) }) });
  assert.equal(spentLast24h().usd, 0);
  const passed = await reserve(loadPolicy(), spend);
  record({ id: passed.id, status: "failed", reason: "test" });

  const landed = `0x${"33".repeat(32)}`;
  const id = old(landed);
  await refused();
  await reconcile({ evm: chain({ getTransactionReceipt: receipt("success", landed) }) });
  assert.equal(readRows().filter((r) => r.id === id).at(-1).status, "confirmed");
  assert.equal(spentLast24h().usd, 0, "made 25 hours ago: not counted for another 24");
  await reserve(loadPolicy(), spend);
});

const startOver = () => {
  for (const id of new Set(readRows().map((x) => x.id))) record({ id, status: "failed", reason: "test" });
};
/** The owner's `holds clear`, in this process's folder. */
const release_ = async (id) => releaseUnfinished(id);

test("`holds clear` refuses a signed x402 payment until it can no longer be used, its own expiry when that is later", async () => {
  const home = process.env.SATO_AGENT_HOME;
  // A payment signed now whose authorization lasts an hour, written to the ledger the children read.
  const out = await new Promise((resolve) => {
    const script = `const { record } = await import("./src/ledger.js"); const { id } = record({ kind: "x402", status: "submitted", chain: "base", asset: "USDC", usd: 5, to: "${TO}", job_id: "long-auth" }); record({ id, status: "signed", auth_valid_before: Math.floor(Date.now() / 1000) + 3600 });`;
    execFile(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env: { ...childEnv(), SATO_AGENT_PRACTICE: "1" }, timeout: 30_000 }, (err, stdout, stderr) => resolve({ err, stderr }));
  });
  assert.equal(out.err, null, out.stderr);
  assert.equal(process.env.SATO_AGENT_HOME, home);
  for (const h of [0, 0.75]) {
    const refused = await cli(["holds", "clear", "long-auth", "--practice"], h);
    assert.equal(refused.code, 3, `+${h}h: ${refused.text}`);
    assert.match(refused.text, /payment_still_redeemable|can still be used/);
    assert.match(refused.text, /reconcile/);
    const { doc } = await json(["holds"], h);
    const hold = doc.holds.find((x) => x.job_id === "long-auth");
    assert.equal(typeof hold.clearable_after, "string", "when it can be cleared");
    assert.ok(!hold.resolve_with.some((c) => c.includes("holds clear")), hold.resolve_with.join());
  }
  await owner(["holds", "clear", "long-auth", "--practice"], 1.1);
  assert.ok(!(await json(["holds"], 1.1)).doc.holds.some((x) => x.job_id === "long-auth"));
});

test("a payment with no recorded expiry is held back from `holds clear` for 30 minutes from its own time", async () => {
  const { redeemableUntil } = await import("../src/x402-unfinished.js");
  const t0 = Date.parse("2026-01-10T00:00:00Z");
  const line = { kind: "x402", status: "signed_unconfirmed", ts: at(t0) };
  assert.equal(redeemableUntil([line], t0), t0 + HOUR / 2);
  assert.equal(redeemableUntil([line], t0 + HOUR / 2 - 1), t0 + HOUR / 2);
  assert.equal(redeemableUntil([line], t0 + HOUR / 2), null);
  // A later line has a later time of its own; it is counted from the signing.
  assert.equal(redeemableUntil([{ ...line, status: "signed" }, { ...line, ts: at(t0 + HOUR) }], t0 + HOUR), null);
  assert.equal(redeemableUntil([line, { ...line, status: "signed_not_sent" }], t0), null, "never handed out");
});

test("released by `holds clear`, then found to have gone through: `reconcile` counts it once, from its own time", async () => {
  startOver();
  const hash = `0x${"55".repeat(32)}`;
  const made = Date.now() - 2 * HOUR;
  const { id } = reserved("send", { ts: at(made) });
  record({ id, status: "signed", tx: hash, tx_nonce: 9 });
  await release_(id);
  assert.equal(spentLast24h().usd, 0);

  // No proof yet: it stays released and is not reported.
  const none = await reconcile({ evm: chain({ getTransactionReceipt: async () => Promise.reject(Object.assign(new Error("not found"), { name: "TransactionReceiptNotFoundError" })), getTransactionCount: async () => 9, getTransaction: async () => Promise.reject(Object.assign(new Error("not found"), { name: "TransactionNotFoundError" })) }) });
  assert.deepEqual([none.released, none.released_still_unknown, spentLast24h().usd], [[], 1, 0]);

  const landed = chain({ getTransactionReceipt: async () => ({ transactionHash: hash, from: addresses().base, status: "success", blockNumber: 900n, blockHash: `0x${"0".repeat(63)}b` }) });
  const found = await reconcile({ evm: landed });
  assert.deepEqual(found.released.map((r) => [r.id, r.status, r.counts_again]), [[id, "confirmed", true]]);
  assert.match(reconcileLines(found).join("\n"), /released earlier with `holds clear`, but it went through, so it counts again/);
  assert.deepEqual([spentLast24h().usd, spentLast24h().swaps], [60, 0]);
  assert.equal(spentLast24h(made + DAY - 1).usd, 60);
  assert.equal(spentLast24h(made + DAY).usd, 0, "from the time it was made, not from the proof");

  const again = await reconcile({ evm: landed });
  assert.deepEqual([again.released, again.released_still_unknown], [[], 0]);
  assert.equal(spentLast24h().usd, 60, "once");
});

test("a released payment reads as unknown, not as unpaid", async () => {
  const { x402Facts } = await import("../src/x402-unfinished.js");
  startOver();
  const { id } = reserved("x402", { ts: at(Date.now() - HOUR) });
  record({ id, status: "signed_unconfirmed" });
  await release_(id);
  const row = Object.assign({}, ...readRows().filter((r) => r.id === id));
  assert.equal(x402Facts(row).payment, "unknown");
});

test("the spending authority counts a spend confirmed days later from the ledger's time too", async () => {
  const { createAuthority } = await import("../src/authority/index.js");
  const { syncJobs } = await import("../src/authority/send.js");
  const made = Date.now() - 80 * HOUR;
  const { id } = reserved("send", { ts: at(made), usd: 5, job_id: "old-held" });
  record({ id, status: "signed", tx: `0x${"44".repeat(32)}`, tx_nonce: 8 });
  const rows = () => readRows().filter((r) => r.id === id);
  const authority = createAuthority();
  authority.importFromLedger(); // the first import, which holds what the ledger already has unfinished
  authority.adopt(rows());
  const job = () => authority.jobs().find((j) => j.job_id === "old-held");
  assert.equal(job().state, "held");
  record({ id, status: "confirmed", tx: `0x${"44".repeat(32)}` });
  syncJobs(authority, rows());
  assert.equal(job().state, "settled");
  // Counted from the time the spend was made, as the ledger counts it, not from when it was proven.
  assert.equal(job().counted_at, at(made));
});
