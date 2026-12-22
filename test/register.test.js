// ERC-8004 registration, offline: step two right after step one, against an RPC that
// has not seen step one yet (seen live on Base 2026-10-09: "Execution reverted for an
// unknown reason", and a --resume a minute later worked).

import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import test from "node:test";
import { encodeAbiParameters, encodeEventTopics, keccak256 } from "viem";
import { NOTHING_HAPPENED, freshHome, jsonOf, raisesInForce } from "./helpers.js";

freshHome();
const { initWallet, addresses } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt); // raises take effect at once here; the 24-hour wait is tested in test/hardening.test.js
const { registerAgent, IDENTITY_REGISTRY, identityRegistryAbi } = await import("../src/base.js");

const { paths } = await import("../src/store.js");
const { entries, record } = await import("../src/ledger.js");
const { textOf } = await import("../src/errors.js");
const { findCommand } = await import("../src/commands.js");

const me = initWallet().base;
setPolicy({ chains: "base", perTx: "1", perDay: "2" });

/** The registry's event for the new agent, 99046. */
const registeredLog = () => ({
  address: IDENTITY_REGISTRY,
  topics: encodeEventTopics({ abi: identityRegistryAbi, eventName: "Registered", args: { agentId: 99046n, owner: me } }),
  data: encodeAbiParameters([{ type: "string" }], ["data:application/json;base64,e30="]),
});

/** A client whose node answers step two's check with a revert `staleCalls` times, then catches up. */
function staleClient({ staleCalls }) {
  const state = { sent: [], calls: 0, slept: 0 };
  const registered = registeredLog();
  const c = {
    account: { address: me },
    sleep: async () => {
      state.slept++;
    },
    wallet: {
      async prepareTransactionRequest(req) {
        state.sent.push(req);
        return { ...req, nonce: req.nonce ?? 7 };
      },
      async signTransaction(p) {
        return `0x${String(p.nonce).padStart(8, "0")}${keccak256(p.data).slice(2)}`;
      },
    },
    pub: {
      async simulateContract() {
        return {};
      },
      async readContract({ functionName }) {
        if (functionName === "ownerOf") return state.owner ?? me;
        throw new Error(`unexpected read ${functionName}`);
      },
      async getTransactionReceipt({ hash }) {
        return { transactionHash: hash, status: "success", logs: state.pendingLogs?.[hash] ?? [] };
      },
      async call() {
        state.calls++;
        if (state.calls <= staleCalls) throw Object.assign(new Error("Execution reverted for an unknown reason."), { shortMessage: "Execution reverted for an unknown reason." });
        return { data: "0x" };
      },
      async sendRawTransaction() {},
      async waitForTransactionReceipt({ hash }) {
        const first = state.sent.length === 1;
        return { transactionHash: hash, status: "success", logs: first ? [registered] : [] };
      },
    },
  };
  return { c, state };
}

test("step two waits for a node that has not seen the new agent, then sends with the next nonce", async () => {
  const { c, state } = staleClient({ staleCalls: 2 });
  const r = await registerAgent({ name: "Sato Base Agent", description: "test" }, c);
  assert.equal(r.agent_id, "99046");
  assert.equal(state.calls, 3, "the check was tried again while the node caught up");
  assert.equal(state.slept, 2);
  assert.equal(state.sent.length, 2, "register, then setAgentURI: nothing was sent twice");
  assert.equal(state.sent[1].nonce, 8, "step two takes the nonce after step one, not the node's view");
});

test("a node that never catches up: stops after a few tries with the --resume hint, having signed nothing more", async () => {
  freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "1", perDay: "2" });
  const { c, state } = staleClient({ staleCalls: 100 });
  await assert.rejects(registerAgent({ name: "Sato Base Agent", description: "test" }, c), /registered as agent 99046, but writing its registration file failed.*--resume 99046/s);
  assert.equal(state.sent.length, 1, "only step one was ever sent");
  assert.equal(state.calls, 6);
});

test("step two was signed but is not confirmed: the outcome is unknown, also on a --resume, which leaves no ledger row of its own", async () => {
  for (const resume of [undefined, 99046]) {
    freshHome();
    initWallet();
    setPolicy({ chains: "base", perTx: "1", perDay: "2" });
    const { c, state } = staleClient({ staleCalls: 0 });
    state.owner = addresses().base;
    c.account.address = state.owner;
    c.pub.sendRawTransaction = async () => {
      if (state.sent.at(-1).data.startsWith("0x0af28bd3")) throw new Error("socket hang up"); // setAgentURI(uint256,string)
    };
    const err = await registerAgent({ name: "Sato Base Agent", description: "test", resume }, c).catch((e) => e);
    assert.match(err.message, /registered as agent 99046.*not confirmed.*--resume 99046/s);
    const doc = jsonOf(["register"], err).sato_agent;
    assert.equal(doc.result, "unknown", `resume: ${resume}`);
    assert.deepEqual(doc.next.args, ["history", "--since", "24h", "--json"]);
  }
});

test("step two is confirmed and the ledger cannot be written: the error says it is confirmed, with the transaction, and never to finish or resume it", async () => {
  const { entries } = await import("../src/ledger.js");
  for (const resume of [undefined, 99046]) {
    freshHome();
    initWallet();
    setPolicy({ chains: "base", perTx: "1", perDay: "2" });
    const { c, state } = staleClient({ staleCalls: 0 });
    state.owner = addresses().base;
    c.account.address = state.owner;
    let hash;
    const wait = c.pub.waitForTransactionReceipt;
    c.pub.waitForTransactionReceipt = async (q) => {
      if (state.sent.at(-1).data.startsWith("0x0af28bd3")) {
        hash = q.hash; // setAgentURI is in a block, and the disk refuses the next line
        chmodSync(paths.ledger(), 0o400);
      }
      return wait(q);
    };
    const err = await registerAgent({ name: "Sato Base Agent", description: "test", resume }, c)
      .catch((e) => e)
      .finally(() => chmodSync(paths.ledger(), 0o600));
    assert.ok(!entries().some((e) => e.kind === "register_uri"), "the write really failed");
    assert.match(err.message, /^registered as agent 99046, and its registration file is confirmed onchain \(https:\/\/basescan\.org\/tx\/0x[0-9a-f]{64}\), but that could not be fully recorded/);
    assert.ok(err.message.includes(hash));
    assert.doesNotMatch(err.message, /failed|--resume|Finish with|not confirmed/);
    const doc = jsonOf(["register"], err).sato_agent;
    assert.deepEqual([doc.result, doc.exit_code], ["error", 1], `resume: ${resume}`);
    assert.match(doc.error.message, /confirmed onchain/);
    assert.deepEqual(doc.next.args, ["history", "--since", "24h", "--json"]);
    assert.equal(state.sent.length, resume === undefined ? 2 : 1, "nothing is sent again");
  }
});

/** A fresh home and a client that signs as its wallet. */
function freshClient() {
  freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "1", perDay: "2" });
  const { c, state } = staleClient({ staleCalls: 0 });
  state.owner = addresses().base;
  c.account.address = state.owner;
  return { c, state };
}

/** What the CLI prints for `err` without `--json`. */
const printed = (err) => textOf(err, err.message, { command: findCommand(["register"]) });

/** `registerAgent`'s error, with a ledger that no line can be added to from the moment `c[on][at]` is called. */
async function errorWithBrokenLedger({ c }, on, at, opts = {}) {
  const real = c[on][at];
  let refused = null;
  c[on][at] = async (q) => {
    chmodSync(paths.ledger(), 0o400); // the disk refuses the next line
    try {
      record({ kind: "check", status: "probe" });
    } catch (e) {
      refused = e.code;
    }
    return real(q);
  };
  try {
    const err = await registerAgent({ name: "Sato Base Agent", description: "test", ...opts }, c).catch((e) => e);
    assert.equal(refused, "EACCES", "the ledger really could not be written");
    return err;
  } finally {
    chmodSync(paths.ledger(), 0o600);
    c[on][at] = real;
  }
}

test("step one is confirmed and the ledger cannot be written: the error names the agent, the transaction and the --resume that finishes it, and step two is not started", async () => {
  const OWN = "sato:agt:exmpexmpexmp";
  for (const opts of [{}, { again: true }, { again: true, passport: OWN }]) {
    const { c, state } = freshClient();
    const err = await errorWithBrokenLedger({ c }, "pub", "waitForTransactionReceipt", opts);
    const [sent] = entries().filter((e) => e.kind === "register_sent");
    assert.ok(!entries().some((e) => e.kind === "register"), "the write that was meant to fail did fail");
    assert.equal(state.sent.length, 1, "step two was not signed");
    assert.equal(state.calls, 0, "nor simulated");
    const resume = `sato-agent register --resume 99046${opts.again ? " --again" : ""} --name ... --description ...${opts.passport ? ` --passport ${OWN}` : ""}`;
    assert.match(err.message, /^registered as agent 99046, and that is confirmed onchain \(https:\/\/basescan\.org\/tx\/0x[0-9a-f]{64}\), but it could not be recorded in this computer's ledger \(EACCES/);
    const doc = jsonOf(["register"], err).sato_agent;
    assert.deepEqual([doc.result, doc.exit_code], ["error", 1], "as for a confirmed step two");
    assert.deepEqual(doc.next.args, ["history", "--since", "24h", "--json"]);
    for (const text of [printed(err), doc.error.message]) {
      assert.ok(text.includes(sent.tx), text);
      assert.ok(text.includes(`finish with: ${resume}\n`), text);
      assert.match(text, /Do not run a plain `register` again/);
      assert.match(text, /This run had already signed the registration transaction\./);
      assert.doesNotMatch(text, NOTHING_HAPPENED);
      assert.doesNotMatch(text, /not confirmed|may have gone through/);
    }
    if (opts.again) continue;
    // The ledger can be written again: a plain register is refused, and the command from the text finishes it.
    await assert.rejects(registerAgent({ name: "Sato Base Agent", description: "test" }, c), /sent but never confirmed.*--resume/s);
    assert.equal(state.sent.length, 1, "no second registration");
    state.pendingLogs = { [sent.tx]: [registeredLog()] };
    const r = await registerAgent({ name: "Sato Base Agent", description: "test", resume: 99046 }, c);
    assert.equal(r.agent_id, "99046");
    assert.equal(entries().find((e) => e.kind === "register")?.tx, sent.tx, "recorded with step one's transaction");
  }
});

test("step one is confirmed but its Registered event cannot be read: the error says it is confirmed, keeps the link, and never leads to a plain rerun", async () => {
  for (const { logs, again } of [{ logs: [] }, { logs: undefined }, { logs: [], again: true }]) {
    const { c, state } = freshClient();
    c.pub.waitForTransactionReceipt = async ({ hash }) => ({ transactionHash: hash, status: "success", logs });
    const err = await registerAgent({ name: "Sato Base Agent", description: "test", again }, c).catch((e) => e);
    const [sent] = entries().filter((e) => e.kind === "register_sent");
    assert.equal(state.sent.length, 1, "step two was not signed");
    const doc = jsonOf(["register"], err).sato_agent;
    assert.deepEqual([doc.result, doc.exit_code], ["error", 1]);
    assert.deepEqual(doc.next.args, ["history", "--since", "24h", "--json"]);
    for (const text of [printed(err), doc.error.message]) {
      assert.ok(text.startsWith(`the registration transaction is confirmed onchain (https://basescan.org/tx/${sent.tx}), but the new agent id could not be read from it`), text);
      assert.match(text, /Do not run a plain `register` again/);
      assert.match(text, /if it shows none, stop and do not register again until you know why\./);
      assert.ok(text.includes(`finish with: sato-agent register --resume <agent id>${again ? " --again" : ""} --name ... --description ...\n`), text);
      assert.doesNotMatch(text, NOTHING_HAPPENED);
    }
  }
});

test("step one cannot be recorded before it is sent: it is not sent, and the error says so", async () => {
  const { c, state } = freshClient();
  let broadcast = 0;
  c.pub.sendRawTransaction = async () => {
    broadcast++;
  };
  const err = await errorWithBrokenLedger({ c }, "wallet", "signTransaction");
  assert.ok(!entries().some((e) => e.kind === "register_sent"), "the write that was meant to fail did fail");
  assert.equal(broadcast, 0, "the signed bytes never left this computer");
  assert.equal(state.sent.length, 1, "and nothing else was prepared");
  const doc = jsonOf(["register"], err).sato_agent;
  assert.deepEqual([doc.result, doc.exit_code], ["error", 1]);
  for (const text of [printed(err), doc.error.message]) {
    assert.match(text, /^the registration was not sent: it could not be recorded in this computer's ledger first \(EACCES.*Nothing was sent, so no agent was registered and no gas was spent\./s);
    assert.doesNotMatch(text, /already signed|may have gone through/);
  }
});

test("a reverted step one is told as that, and step two is not started", async () => {
  const { c, state } = freshClient();
  c.pub.waitForTransactionReceipt = async ({ hash }) => ({ transactionHash: hash, status: "reverted", logs: [] });
  await assert.rejects(registerAgent({ name: "Sato Base Agent", description: "test" }, c), /^Error: register reverted: https:\/\/basescan\.org\/tx\/0x[0-9a-f]{64}$/);
  assert.equal(state.sent.length, 1);
});

test("a --resume that finishes step two records the registration, so proof and a later register see it (Polygon, 2026-10-15)", async () => {
  const { entries } = await import("../src/ledger.js");
  const { registeredIds } = await import("../src/base.js");
  const { c } = staleClient({ staleCalls: 0 });
  const r = await registerAgent({ name: "Sato Base Agent", description: "test", resume: 4242 }, c);
  assert.equal(r.agent_id, "4242");
  const rows = entries().filter((e) => e.agent_id === "4242");
  assert.ok(rows.some((e) => e.kind === "register" && e.status === "registered"), "a register row was written");
  assert.ok(rows.some((e) => e.kind === "register_uri"), "and the registration file row");
  assert.ok(registeredIds("base").done.includes("4242"));
  await registerAgent({ name: "Sato Base Agent", description: "test", resume: 4242 }, c);
  assert.equal(entries().filter((e) => e.agent_id === "4242" && e.kind === "register").length, 1, "a second resume does not record it twice");
});

test("--resume refuses an agent this wallet does not own, before anything is signed", async () => {
  const { c, state } = staleClient({ staleCalls: 0 });
  state.owner = "0x9999999999999999999999999999999999999999";
  await assert.rejects(registerAgent({ name: "Sato Base Agent", description: "test", resume: 5151 }, c), /belongs to 0x9999.*not this wallet.*nothing was signed/s);
  assert.equal(state.sent.length, 0, "nothing prepared or sent");
});

test("--resume names step one's transaction only when that transaction registered this very id", async () => {
  const { record, entries } = await import("../src/ledger.js");
  const other = `0x${"77".repeat(32)}`;
  record({ kind: "register_sent", status: "signed", chain: "base", usd: 0, tx: other });
  const { c, state } = staleClient({ staleCalls: 0 });
  state.pendingLogs = { [other]: [{ address: IDENTITY_REGISTRY, topics: encodeEventTopics({ abi: identityRegistryAbi, eventName: "Registered", args: { agentId: 1n, owner: me } }), data: encodeAbiParameters([{ type: "string" }], ["x"]) }] };
  await registerAgent({ name: "Sato Base Agent", description: "test", resume: 6262 }, c);
  const row = entries().find((e) => e.kind === "register" && e.agent_id === "6262");
  assert.ok(row, "recorded");
  assert.equal(row.tx, undefined, "the pending transaction registered another id, so it is not attached");
});
