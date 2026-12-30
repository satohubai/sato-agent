// ERC-8004 registration, offline: step two right after step one, against an RPC that
// has not seen step one yet (seen live on Base 2026-10-09: "Execution reverted for an
// unknown reason", and a --resume a minute later worked).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, encodeEventTopics, keccak256 } from "viem";
import { NOTHING_HAPPENED, freshHome, jsonOf, raisesInForce, raisesTakeEffect } from "./helpers.js";

freshHome();
const { initWallet, addresses } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { noCarriedLimits } = await import("../src/carried-limits.js");
const { registerAgent, IDENTITY_REGISTRY, identityRegistryAbi } = await import("../src/base.js");

const { paths } = await import("../src/store.js");
const { entries, record, spentLast24h } = await import("../src/ledger.js");
const { unfinishedSummary } = await import("../src/reconcile.js");
const { Pending, textOf } = await import("../src/errors.js");
const { savePassport } = await import("../src/passport.js");
const { findCommand } = await import("../src/commands.js");
const { filled, realSign } = await import("./evm-fake-sign.js");

// The wallet in force: a test that makes a new one says so here, because the signed bytes must come from the account the client names.
let me = initWallet().base;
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
        return { ...req, ...filled(req), nonce: req.nonce ?? 7 };
      },
      signTransaction: realSign,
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

test("the owner's stop, at every moment of register: before and after step one, and between its two transactions", async (t) => {
  const { inACopy, signedFirst, sweep, stoppedThenResumed } = await import("./stop-helpers.js");
  const world = async () => {
    const { c, state } = staleClient({ staleCalls: 0 });
    let signed = 0;
    let sent = 0;
    const sign = c.wallet.signTransaction;
    c.wallet.signTransaction = async (p) => ((signed += 1), sign(p));
    c.pub.sendRawTransaction = async () => void (sent += 1);
    // again: a registration that an earlier run left unknown stops the next one (tested further down).
    return { run: () => registerAgent({ name: "Sato Base Agent", description: "test", again: true }, c), signed: () => signed, sent: () => sent };
  };
  inACopy(t);
  const { list, runs } = await sweep(world);
  // "error": how register answers any unknown result of step two, because the agent exists by then (exit 1, with what finishes it).
  assert.deepEqual(list, ["refused 0/0", "pending 1/0", "refused 1/1", "error 2/1", "ok 2/2"]);
  assert.match(runs[3].err.message, /was signed, and the kit was stopped before it was sent\. It was not sent\./);
  assert.match(runs[2].err.message, /Its registration file was not signed or sent/);
  assert.match(printed(runs[2].err), /Agent 99046 is registered and confirmed onchain/, "between the steps: what step one did");
  assert.match(printed(runs[2].err), /--resume 99046/);
  assert.match(runs[3].err.message, /99046/);
  // Step two signed and not sent: nothing says that it could still land or is waiting for a confirmation.
  const unsent = printed(runs[3].err);
  assert.match(unsent, /the transaction that writes its registration file was signed and not sent/);
  assert.match(unsent, /Once the owner has ended the stop, finish with: .*--resume 99046/);
  assert.match(unsent, /The registration is confirmed onchain .* the one that writes the file was not sent, so the file was not changed\./);
  assert.doesNotMatch(unsent, /is not confirmed|may still land|may have gone through|Only if it did not go through/);
  await stoppedThenResumed(world);
  await signedFirst(world, [0, 1]);
});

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
  me = initWallet().base;
  setPolicy({ chains: "base", perTx: "1", perDay: "2" });
  const { c, state } = staleClient({ staleCalls: 100 });
  await assert.rejects(registerAgent({ name: "Sato Base Agent", description: "test" }, c), /registered as agent 99046, but writing its registration file failed.*--resume 99046/s);
  assert.equal(state.sent.length, 1, "only step one was ever sent");
  assert.equal(state.calls, 6);
});

/** The ledger lines of the registration files, in the order they were written. */
const files = () => {
  const ids = new Set(entries().filter((e) => e.kind === "register_uri").map((e) => e.id));
  return entries().filter((e) => ids.has(e.id));
};
const isFile = (state) =>state.sent.at(-1).data.startsWith("0x0af28bd3"); // setAgentURI(uint256,string)

test("step two was signed but is not confirmed: the outcome is unknown, its signed line is in the ledger, and the error says how to look, also on a --resume", async () => {
  for (const resume of [undefined, 99046]) {
    freshHome();
    me = initWallet().base;
    setPolicy({ chains: "base", perTx: "1", perDay: "2" });
    const { c, state } = staleClient({ staleCalls: 0 });
    state.owner = addresses().base;
    c.account.address = state.owner;
    c.pub.sendRawTransaction = async () => {
      if (state.sent.at(-1).data.startsWith("0x0af28bd3")) throw new Error("socket hang up"); // setAgentURI(uint256,string)
    };
    const err = await registerAgent({ name: "Sato Base Agent", description: "test", resume }, c).catch((e) => e);
    assert.match(err.message, /registered as agent 99046.*not confirmed.*--resume 99046/s);
    assert.ok(err instanceof Pending, "unknown, never a failure");
    const [file, ...more] = files();
    assert.deepEqual([file.kind, file.status, file.usd, file.agent_id, file.tx, file.tx_nonce, more], ["register_uri", "signed", 0, "99046", err.details.tx, resume ? 7 : 8, []], `resume: ${resume}`);
    assert.match(err.message, /It may still land\. Do NOT retry; check https:\/\/basescan\.org\/tx\/0x[0-9a-f]{64} first\./);
    assert.match(err.message, /`sato-agent reconcile` looks up what became of it \(it signs and sends nothing\)\./);
    assert.match(err.message, /Only if it did not go through, finish with: sato-agent register --resume 99046 /);
    assert.equal(/Do not run a plain `register` again/.test(err.message), resume === undefined);
    assert.doesNotMatch(err.message, /failed/);
    const doc = jsonOf(["register"], err).sato_agent;
    assert.deepEqual([doc.result, doc.exit_code], ["unknown", 4], `resume: ${resume}`);
    assert.deepEqual(doc.next.args, ["history", "--since", "24h", "--json"]);
    // It moves no money: not in the 24-hour total, and not one of the unfinished spends. It is still told as open.
    assert.equal(spentLast24h().usd, 0);
    const u = unfinishedSummary();
    assert.deepEqual([u.count, u.usd, u.counted_24h_usd, u.spends, u.registration_files, u.run], [0, 0, 0, [], 1, ["reconcile"]]);
  }
});

test("step two's signed line cannot be written: nothing is sent, on a --resume too, and the error says so", async () => {
  for (const resume of [undefined, 99046]) {
    const { c, state } = freshClient();
    const sign = c.wallet.signTransaction;
    c.wallet.signTransaction = async (p) => {
      if (isFile(state)) chmodSync(paths.ledger(), 0o400);
      return sign(p);
    };
    let sent = 0;
    c.pub.sendRawTransaction = async () => void (sent += 1);
    const err = await registerAgent({ name: "Sato Base Agent", description: "test", resume }, c)
      .catch((e) => e)
      .finally(() => chmodSync(paths.ledger(), 0o600));
    assert.equal(sent, resume ? 0 : 1, "step two never left this computer");
    assert.equal(state.sent.length, resume ? 1 : 2, "and was not signed again");
    assert.deepEqual(files(), []);
    const doc = jsonOf(["register"], err).sato_agent;
    assert.deepEqual([doc.result, doc.exit_code], ["error", 1]);
    for (const text of [printed(err), doc.error.message]) {
      assert.match(text, /^registered as agent 99046; the transaction that writes its registration file was signed and not sent, because it could not be recorded in this computer's ledger first \(EACCES/);
      assert.match(text, /Once the ledger can be written, finish with: sato-agent register --resume 99046 /);
      assert.match(text, /was not sent, so the file was not changed\./);
      assert.doesNotMatch(text, /may have gone through|may still land|not confirmed/);
    }
  }
});

test("step two refused by the node, and landed all the same: the run goes on as with any other", async () => {
  const { c, state } = freshClient();
  c.pub.sendRawTransaction = async () => {
    if (isFile(state)) throw new Error("nonce too low");
  };
  const r = await registerAgent({ name: "Sato Base Agent", description: "test" }, c);
  assert.deepEqual(files().map((e) => [e.status, e.tx]), [["signed", r.tx], ["confirmed", r.tx]]);
});

test("step two's transaction can never land, as the chain itself shows: told as not gone through, and its line is closed", async () => {
  const { c, state } = freshClient();
  const other = `0x${"ab".repeat(32)}`;
  let mine;
  const wait = c.pub.waitForTransactionReceipt;
  c.pub.waitForTransactionReceipt = async (q) => (isFile(state) ? ((mine = q.hash), { transactionHash: other, status: "success", logs: [] }) : wait(q));
  c.pub.getChainId = async () => 8453;
  c.pub.getTransactionReceipt = async ({ hash }) => {
    if (hash === mine) throw Object.assign(new Error("not found"), { name: "TransactionReceiptNotFoundError" });
    return { transactionHash: hash, from: state.owner, status: "success", blockNumber: 90n, blockHash: tx(5), logs: [] };
  };
  c.pub.getTransaction = async ({ hash }) => ({ hash, from: state.owner, nonce: 8 });
  c.pub.getBlock = async ({ blockNumber = 100n }) => ({ number: blockNumber, hash: tx(5), timestamp: 1n });
  const err = await registerAgent({ name: "Sato Base Agent", description: "test" }, c).catch((e) => e);
  assert.match(err.message, /^registered as agent 99046, but writing its registration file failed \(the transaction can never land: 0xab/);
  const last = files().at(-1);
  assert.deepEqual([last.status, last.proof, last.replaced_by], ["failed", "nonce_used_by_another", other]);
  const text = printed(err);
  assert.match(text, /the one that writes the file did not go through, so the file was not changed\.\nDo not run the same command again: it could register a second agent\. The command above finishes this one\./);
  assert.doesNotMatch(text, /not confirmed|may have gone through|was not sent/);
});

test("step two is confirmed and the ledger cannot be written: the error says it is confirmed, with the transaction, and never to finish or resume it", async () => {
  const { entries } = await import("../src/ledger.js");
  for (const resume of [undefined, 99046]) {
    freshHome();
    me = initWallet().base;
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
    assert.deepEqual(files().map((e) => e.status), ["signed"], "the write really failed");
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
  me = initWallet().base;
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
    assert.ok(Number.isSafeInteger(sent.tx_nonce), "its line says which nonce it holds, so no later transaction outbids it");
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

/**
 * The real `register` command in a fresh home, against a Base node on this computer. When the receipt of transaction number `at` is asked
 * for, the ledger breaks: no line can be added any more ("readonly"), or it cannot be read either ("gone"). `lose`: the node drops the
 * connection when that transaction is sent. `step2`: step two fails, because its check reverts ("check") or because it reverts onchain
 * ("onchain"). `home`: go on in the home there is, with its ledger and settings; `seed` fills a fresh one. `words`: the whole command, in
 * place of the usual one with `args`. `during(method, sent)`: called for every request, with how many transactions were sent before it.
 * Returns what the command printed, its hashes, every request the node got and the ledger's rows.
 */
async function registerCli(args, { at = null, how, lose = null, step2 = null, home = false, seed = null, during = null,chains = "base", words = ["register", "--name", "Sato Base Agent", "--description", "test", ...args] } = {}) {
  if (!home) {
    freshHome();
    me = initWallet().base;
    setPolicy({ chains, perTx: "1", perDay: "2" });
    seed?.();
  }
  const owner = addresses().base;
  const ledger = paths.ledger();
  const asks = [];
  const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
  const block = { number: "0x64", hash: word(1), parentHash: word(2), baseFeePerGas: "0x1", timestamp: "0x1", transactions: [] };
  const hashes = [];
  const receipt = (hash) => {
    const n = hashes.indexOf(hash) + 1;
    if (!n) return null;
    if (n === at && how === "readonly") chmodSync(ledger, 0o400);
    if (n === at && how === "gone" && !existsSync(`${ledger}.aside`)) {
      renameSync(ledger, `${ledger}.aside`);
      mkdirSync(ledger);
    }
    const event = { ...registeredLog(), topics: encodeEventTopics({ abi: identityRegistryAbi, eventName: "Registered", args: { agentId: 99046n, owner } }), blockNumber: "0x64", blockHash: word(1), transactionHash: hash, transactionIndex: "0x0", logIndex: "0x0", removed: false };
    return { transactionHash: hash, status: n === (words.includes("--resume") ? 1 : 2) && step2 === "onchain" ? "0x0" : "0x1", blockNumber: "0x64", blockHash: word(1), transactionIndex: "0x0", from: owner, to: IDENTITY_REGISTRY, contractAddress: null, cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", logsBloom: "0x", type: "0x2", logs: n === 1 ? [event] : [] };
  };
  const answers = {
    eth_chainId: () => "0x2105",
    eth_call: ([{ data }]) => word(data.startsWith("0x6352211e") ? owner : 99046), // ownerOf(uint256), else the new agent's id
    eth_getCode: () => "0x",
    eth_getBalance: () => "0x16345785d8a0000",
    eth_blockNumber: () => "0x64",
    eth_getTransactionCount: () => "0x7",
    eth_estimateGas: () => "0xfde8",
    eth_maxPriorityFeePerGas: () => "0x1",
    eth_getBlockByNumber: () => block,
    eth_sendRawTransaction: ([raw]) => {
      hashes.push(keccak256(raw));
      return hashes.at(-1);
    },
    eth_getTransactionReceipt: ([hash]) => receipt(hash),
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const one = ({ id, method, params }) => {
      asks.push(method);
      during?.(method, hashes.length);
      if (step2 === "check" && method === "eth_call" && params[0].data.startsWith("0x0af28bd3")) return { jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: "0x" } }; // setAgentURI(uint256,string)
      return answer1(id, method, params);
    };
    const answer1 = (id, method, params) => (answers[method] ? { jsonrpc: "2.0", id, result: answers[method](params) } : { jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method} here` } });
    const asked = JSON.parse(body);
    const answer = Array.isArray(asked) ? asked.map(one) : one(asked);
    if (lose !== null && asked.method === "eth_sendRawTransaction" && hashes.length === lose) return void req.socket.destroy();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const env = { PATH: process.env.PATH, HOME: dirname(process.env.SATO_AGENT_HOME), TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: process.env.SATO_AGENT_HOME, SATO_AGENT_BASE_RPC: `http://127.0.0.1:${server.address().port}`, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable" };
  const child = spawn(process.execPath, ["--import", new URL("./stubs/only-local.mjs", import.meta.url).href, fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url)), ...words], { env });
  const out = { stdout: "", stderr: "" };
  for (const s of ["stdout", "stderr"]) child[s].setEncoding("utf8").on("data", (t) => (out[s] += t));
  const [status] = await once(child, "close");
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  if (existsSync(`${ledger}.aside`)) {
    rmdirSync(ledger);
    renameSync(`${ledger}.aside`, ledger);
  }
  chmodSync(ledger, 0o600);
  return { status, ...out, hashes, asks, rows: entries().filter((e) => e.kind?.startsWith("register")) };
}

test("the CLI: a step that is confirmed and could not be recorded is told as confirmed, in text and in JSON, and never as something that may have gone through", async () => {
  const runs = [1, 2].flatMap((at) => ["readonly", "gone"].flatMap((how) => [[], ["--json"]].map((mode) => ({ at, how, mode }))));
  for (const { at, how, mode } of runs) {
    const label = `step ${at}, ledger ${how}${mode.length ? ", --json" : ""}`;
    const r = await registerCli(mode, { at, how });
    assert.equal(r.status, 1, `${label}: ${r.stderr}`);
    assert.equal(r.hashes.length, at, `${label}: nothing was sent after it`);
    assert.deepEqual(r.rows.map((e) => [e.kind, e.status]), [["register_sent", "signed"], ["register", "registered"], ["register_uri", "signed"]].slice(0, at === 1 ? 1 : 3), `${label}: its record really could not be written`);
    const doc = mode.length ? JSON.parse(r.stdout).sato_agent : null;
    const text = doc ? doc.error.message : r.stderr;
    assert.ok(text.includes(`confirmed onchain (https://basescan.org/tx/${r.hashes.at(-1)})`), `${label}: ${text}`);
    // A ledger that cannot be read: `history` would fail too, so the owner is told instead.
    if (!doc) assert.match(text, how === "gone" ? /This run had already signed the [a-z ]+\. It is confirmed onchain\.\n.*Do not run it again\. This agent's ledger cannot be read, so no command here can show what happened\. Stop and tell the owner\./ : /This run had already signed the [a-z ]+\. It is confirmed onchain\.\nDo not run it again before you look: `sato-agent history --since 24h`/, label);
    if (how === "gone") assert.doesNotMatch(text, /`sato-agent history/, label);
    assert.doesNotMatch(text, /may have gone through|with the status|cannot say what this run sent/, label);
    assert.doesNotMatch(text, NOTHING_HAPPENED, label);
    if (doc) assert.deepEqual([doc.result, doc.exit_code, doc.next.args], ["error", 1, how === "gone" ? null : ["history", "--since", "24h", "--json"]], label);
  }
});

test("the CLI: a step two that was sent and never answered stays unknown, though step one is confirmed", async () => {
  for (const [args, lose] of [[[], 2], [["--resume", "99046"], 1]]) {
    const text = await registerCli(args, { lose });
    assert.equal(text.status, 4, text.stderr);
    assert.match(text.stderr, /^registered as agent 99046; the transaction that writes its registration file was signed and is not confirmed: /);
    assert.match(text.stderr, /It may still land\. .*`sato-agent reconcile` looks up what became of it/s);
    assert.doesNotMatch(text.stderr, /file failed|did not go through[,.] so/);
    assert.deepEqual(text.rows.filter((e) => e.kind === "register_uri").map((e) => [e.status, e.tx]), [["signed", text.hashes.at(-1)]]);
    const doc = JSON.parse((await registerCli([...args, "--json"], { lose })).stdout).sato_agent;
    assert.deepEqual([doc.result, doc.exit_code, doc.next.args], ["unknown", 4, ["history", "--since", "24h", "--json"]]);
  }
});

test("the CLI: a second agent's step one that was sent and never answered prints how to finish it as another agent (exit 4)", async () => {
  for (const mode of [[], ["--json"]]) {
    const r = await registerCli(["--again", ...mode], { lose: 1 });
    assert.equal(r.status, 4, r.stderr);
    const text = mode.length ? JSON.parse(r.stdout).message : r.stderr;
    assert.match(text, /Then finish with: sato-agent register --resume <agent id> --again --name \.\.\. --description \.\.\./);
    if (mode.length) assert.equal(JSON.parse(r.stdout).sato_agent.result, "unknown");
  }
});

test("the CLI: step one is confirmed and step two fails: the output says that step one went through and names the command that finishes it, in text and in JSON", async () => {
  // "check": the check before step two reverts every time, so nothing more is signed. "onchain": step two is in a block and reverted.
  for (const step2 of ["check", "onchain"]) {
    for (const mode of [[], ["--json"]]) {
      const label = `${step2} ${mode}`;
      const r = await registerCli([...mode, "--x402-support"], { step2 });
      const link = (n) => `https://basescan.org/tx/${r.hashes[n]}`;
      assert.equal(r.status, 1, `${label}: ${r.stderr}`);
      assert.equal(r.hashes.length, step2 === "check" ? 1 : 2, label);
      assert.deepEqual(r.rows.map((e) => [e.kind, e.agent_id]), [["register_sent", undefined], ["register", "99046"], ...(step2 === "check" ? [] : [["register_uri", "99046"]])], label);
      assert.deepEqual(files().map((e) => e.status), step2 === "check" ? [] : ["signed", "failed"], label);
      const reason = step2 === "check" ? "Execution reverted for an unknown reason\\." : `setAgentURI reverted: ${link(1)}`;
      const first = new RegExp(`^(error: )?registered as agent 99046, but writing its registration file failed \\(${reason}\\)\\. Finish with: sato-agent register --resume 99046 --name \\.\\.\\. --description \\.\\.\\. --x402-support$`);
      const signed = step2 === "check"
        ? `This run had already signed the registration transaction. The registration is confirmed onchain (${link(0)}); its registration file was not sent.`
        : `This run had already signed the registration transaction and the transaction that writes the registration file. The registration is confirmed onchain (${link(0)}); the one that writes the file reverted, so the file was not changed.`;
      const look = "Do not run the same command again: it could register a second agent. The command above finishes this one.";
      const doc = mode.length ? JSON.parse(r.stdout).sato_agent : null;
      const lines = (doc ? doc.error.message : r.stderr).trim().split("\n");
      assert.match(lines[0], first, label);
      assert.deepEqual(lines.slice(1), [signed, look], label);
      assert.doesNotMatch(lines.join("\n"), /may have gone through|not run it again before you look|not confirmed/, label);
      assert.doesNotMatch(lines.join("\n"), NOTHING_HAPPENED, label);
      if (doc) assert.deepEqual([doc.result, doc.exit_code, doc.next.action, doc.next.args], ["error", 1, "check_outcome", ["history", "--since", "24h", "--json"]], label);
    }
  }
  // And the command does finish it, in the same home: one transaction, and no second agent.
  const done = await registerCli(["--resume", "99046", "--x402-support"], { home: true });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.hashes.length, 1);
  assert.deepEqual(done.rows.map((e) => [e.kind, e.status]), [["register_sent", "signed"], ["register", "registered"], ["register_uri", "signed"], ["register_uri", "signed"], ["register_uri", "confirmed"]], "the one that reverted, then this one");
});

/** Takes identity away once, while the run is going on: as soon as the node is asked anything after `sent` transactions. */
const narrowAfter = (sent) => {
  let done = false;
  return (_method, n) => {
    if (done || n < sent) return;
    done = true;
    setPolicy({ modules: "payments" });
  };
};

test("the CLI: identity taken away while register runs: before step one nothing is signed", async () => {
  const r = await registerCli([], { during: narrowAfter(0) });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /^REFUSED module_not_enabled: `register` needs the identity module.* Nothing was signed or sent\./);
  assert.doesNotMatch(r.stderr, /already signed|--resume/);
  assert.deepEqual([r.hashes, r.rows], [[], []]);
});

test("the CLI: identity taken away after step one: step two is not signed, the output says what is onchain, and --resume finishes it once identity is back", async () => {
  for (const mode of [["--json"], []]) {
    const r = await registerCli([...mode, "--x402-support"], { during: narrowAfter(1) });
    assert.equal(r.status, 3, r.stderr);
    assert.equal(r.hashes.length, 1, "one transaction, and not tried again");
    assert.deepEqual(r.rows.map((e) => [e.kind, e.agent_id]), [["register_sent", undefined], ["register", "99046"]]);
    const doc = mode.length ? JSON.parse(r.stdout) : null;
    if (doc) assert.deepEqual([doc.refused[0].rule, doc.sato_agent.result, doc.sato_agent.exit_code, doc.sato_agent.next.action], ["module_not_enabled", "refused", 3, "check_outcome"]);
    const text = doc ? doc.sato_agent.error.message : r.stderr;
    assert.match(doc ? doc.refused[0].message : text, /`register` needs the identity module.* Its registration file was not signed or sent\./);
    assert.ok(text.includes(`Agent 99046 is registered and confirmed onchain (https://basescan.org/tx/${r.hashes[0]}); its registration file was not sent.`), text);
    assert.match(text, /Once the owner has settled that, `sato-agent register --resume 99046 --name \.\.\. --description \.\.\. --x402-support` finishes it\./);
    if (!doc) assert.match(text, /Do not run the same command again: it could register a second agent\./);
    assert.doesNotMatch(text, NOTHING_HAPPENED);
  }
  // While it is away a --resume is refused as well; back again, the printed command writes the file and registers nothing new.
  const refused = await registerCli(["--resume", "99046", "--x402-support"], { home: true });
  assert.deepEqual([refused.status, refused.hashes, refused.asks], [3, [], []]);
  setPolicy({ modules: "payments,identity" });
  raisesTakeEffect();
  const done = await registerCli(["--resume", "99046", "--x402-support"], { home: true });
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.rows.map((e) => e.kind), ["register_sent", "register", "register_uri", "register_uri"]);
});

test("the CLI: identity taken away while a --resume runs: nothing is signed", async () => {
  const r = await registerCli(["--resume", "99046"], { during: narrowAfter(0) });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /module_not_enabled.* Nothing was signed or sent\./);
  assert.deepEqual([r.hashes, r.rows], [[], []]);
});

test("the CLI: a --resume whose check fails claims nothing: no transaction was signed", async () => {
  const r = await registerCli(["--resume", "99046"], { step2: "check" });
  assert.equal(r.status, 1);
  assert.equal(r.hashes.length, 0);
  assert.doesNotMatch(r.stderr, /already signed|confirmed onchain|may have gone through/);
  assert.match(r.stderr, /Finish with: sato-agent register --resume 99046 --name \.\.\. --description \.\.\.\n/);
});

test("the CLI: a --resume whose transaction reverted says that, claims no registration of its own, and names the command", async () => {
  for (const mode of [[], ["--json"]]) {
    const r = await registerCli(["--resume", "99046", ...mode], { step2: "onchain" });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.hashes.length, 1);
    assert.deepEqual(files().map((e) => e.status), ["signed", "failed"]);
    const lines = (mode.length ? JSON.parse(r.stdout).sato_agent.error.message : r.stderr).trim().split("\n");
    assert.deepEqual(lines.slice(1), ["This run had already signed the transaction that writes the registration file. It reverted, so the file was not changed.", "The command above writes the file again."]);
    assert.doesNotMatch(lines.join("\n"), /confirmed onchain|may have gone through/);
  }
});

// ---------------------------------------------------------------- the saved passport and an agent the ledger does not know

const PASS = "sato:agt:exmpexmpexmp";
const settingsText = () => readFileSync(join(dirname(paths.ledger()), "settings.json"), "utf8");
const seedPassport = (rows) => () => {
  savePassport(PASS);
  for (const e of rows) record({ status: "registered", chain: "base", usd: 0, ...e });
};
const tx = (n) => `0x${String(n).repeat(64)}`;
const ONLY_99047 = [{ kind: "register_sent", status: "signed", tx: tx(7) }, { kind: "register", agent_id: "99047", tx: tx(7) }];
const STALE_AGAIN = [{ kind: "register_sent", status: "signed", tx: tx(8), another_agent: true }];
const OLD_STALE_AGAIN = [{ kind: "register_sent", status: "signed", tx: tx(8) }];
const SENTENCE = `The saved Sato Passport (${PASS}) belongs to one agent, and this computer's ledger does not show whether that is agent 99046. --resume writes the whole registration file again, so the owner has to say whether it links to that passport. Nothing was signed, sent or saved.`;
const COMMAND = (choice) => `sato-agent register --resume 99046 --passport ${choice} --name 'Sato Base Agent' --description test`;

test("the CLI: a plain --resume of an agent the ledger does not know, with a saved passport, is refused before anything happens, with the sentence and the two commands", async () => {
  const setups = { "only 99047": ONLY_99047, "a stale --again": STALE_AGAIN, "a stale registration of an older kit, which does not say --again": OLD_STALE_AGAIN, "an empty ledger": [] };
  for (const [what, rows] of Object.entries(setups)) {
    for (const mode of [[], ["--json"]]) {
      for (const approval of ["auto", "ask"]) {
        const label = `${what} ${mode} ${approval}`;
        let before;
        const r = await registerCli(["--resume", "99046", ...mode], {
          seed: () => {
            seedPassport(rows)();
            if (approval === "ask") setPolicy({ approval: "ask" });
            before = { ledger: readFileSync(paths.ledger(), "utf8"), settings: settingsText() };
          },
        });
        assert.equal(r.status, 3, `${label}: ${r.stdout}${r.stderr}`);
        assert.deepEqual([r.hashes, r.asks], [[], []], `${label}: nothing was sent, or even asked of the node`);
        assert.equal(readFileSync(paths.ledger(), "utf8"), before.ledger, `${label}: the ledger is byte for byte as it was`);
        assert.equal(settingsText(), before.settings, label);
        assert.equal(existsSync(join(dirname(paths.ledger()), "approvals.json")), false, `${label}: no approval code was made`);
        if (!mode.length) {
          assert.equal(r.stderr.trim(), `REFUSED passport_undecided: ${SENTENCE}\nTo include it: ${COMMAND(PASS)}\nTo leave it out: ${COMMAND("none")}`, label);
          assert.equal(r.stdout, "", label);
        } else {
          const doc = JSON.parse(r.stdout);
          assert.equal(doc.refused[0].message, SENTENCE, label);
          assert.deepEqual([doc.sato_agent.result, doc.sato_agent.exit_code, doc.sato_agent.next.by, doc.sato_agent.next.action], ["refused", 3, "owner", "choose_passport"], label);
          assert.equal(doc.sato_agent.next.message, `Show the owner the sentence in \`refused\` and ask which it is; only the owner knows. Then run the command for that answer.\nTo include the saved passport: ${COMMAND(PASS)} --json\nTo leave it out: ${COMMAND("none")} --json`, label);
          assert.deepEqual(doc.refused[0].choices.leave_out.args, ["register", "--resume", "99046", "--passport", "none", "--name", "Sato Base Agent", "--description", "test", "--json"], label);
        }
      }
    }
  }
});

test("the CLI: --dry-run of register stays refused before anything is read, with a saved passport and an agent the ledger does not know too", async () => {
  const r = await registerCli(["--resume", "99046", "--dry-run"], { seed: seedPassport(ONLY_99047) });
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual([r.hashes, r.asks], [[], []]);
  assert.equal(r.rows.length, 2);
});

test("the CLI: the two printed commands run as they are, and the ledger then says what is true: never that 99046 is another agent", async () => {
  for (const rows of [ONLY_99047, STALE_AGAIN]) {
    for (const choice of ["include", "leave_out"]) {
      const label = `${rows.length} ${choice}`;
      const refused = await registerCli(["--resume", "99046", "--json", "--image", "https://x.example/a.png", "--service", "web=https://x.example/?a=1&b=2"], { seed: () => (seedPassport(rows)(), noCarriedLimits()) });
      const r = await registerCli([], { home: true, words: JSON.parse(refused.stdout).refused[0].choices[choice].args });
      assert.equal(r.status, 0, `${label}: ${r.stdout}${r.stderr}`);
      const doc = JSON.parse(r.stdout);
      assert.deepEqual([doc.agent_id, doc.passport, doc.passport_skipped], ["99046", choice === "include" ? PASS : undefined, undefined], label);
      assert.equal(r.stderr, choice === "include" ? "" : `The saved Sato Passport link (${PASS}) is not added to this registration file. It stays saved on this computer, because the ledger does not show whether it is agent 99046's.\n`, label);
      const mine = r.rows.filter((e) => e.agent_id === "99046").map(({ id, ts, prev, mac, seal, ...e }) => e);
      const file = ["register_uri", choice === "include" ? PASS : undefined, undefined, false];
      assert.deepEqual(mine.map((e) => [e.kind, e.passport, e.passport_only_here, "another_agent" in e]), [file, file, ["register", undefined, undefined, false]], label);
      assert.match(settingsText(), new RegExp(PASS), `${label}: still saved`);
      // The next plain --resume: the passport goes in by itself once it was included; else the question is asked again, never skipped.
      const next = await registerCli(["--resume", "99046"], { home: true });
      assert.equal(next.status, choice === "include" ? 0 : 3, `${label}: ${next.stderr}`);
      if (choice === "include") {
        assert.match(next.stdout, new RegExp(`Registration file links to Sato Passport ${PASS}: .*saved here so --resume keeps it\\)\\.`), label);
        assert.doesNotMatch(next.stdout, /not saved|--again/);
      }
    }
  }
});

test("the CLI: what is known is said before the first request to the node: another agent's file goes without the saved passport, and the reason is the true one", async () => {
  const known = [...ONLY_99047.map((e) => (e.agent_id ? { ...e, agent_id: "99040" } : e)), { kind: "register_sent", status: "signed", tx: tx(6) }, { kind: "register", agent_id: "99046", tx: tx(6) }];
  const why = "this computer's ledger lists agent 99040 before agent 99046, so this is another agent from the same wallet";
  const line = `The saved Sato Passport link (${PASS}) is not added to this registration file: ${why}, and a passport belongs to one agent. Add --passport <this agent's own id> to give it one.`;
  const text = await registerCli(["--resume", "99046"], { seed: seedPassport(known) });
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout.split("\n")[0], line);
  assert.doesNotMatch(text.stdout, /--again/);
  const json = await registerCli(["--resume", "99046", "--json"], { seed: () => (seedPassport(known)(), noCarriedLimits()) });
  assert.equal(json.stderr.trim(), line, "with --json on standard error");
  assert.equal(JSON.parse(json.stdout).passport_skipped, PASS);
  // In "ask" mode the owner reads it, and the approval names what is left out, before the node is asked anything.
  const ask = (mode) => registerCli(["--resume", "99046", ...mode], { seed: () => (seedPassport(known)(), setPolicy({ approval: "ask" })) });
  const asked = await ask([]);
  assert.deepEqual([asked.status, asked.asks, asked.stdout.trim()], [5, [], line]);
  assert.match(asked.stderr, new RegExp(`"passport_left_out":"${PASS}"`));
  const doc = JSON.parse((await ask(["--json"])).stdout);
  assert.equal(doc.needs_approval.intent.passport_left_out, PASS);
  assert.equal("passport" in doc.needs_approval.intent, false);
});

test("the CLI: with no passport saved nothing is at stake, so a --resume of an unknown agent carries on as before, unmarked", async () => {
  const r = await registerCli(["--resume", "99046"], { seed: () => ONLY_99047.forEach((e) => record({ status: "registered", chain: "base", usd: 0, ...e })) });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /assport/);
  assert.equal(r.rows.some((e) => "another_agent" in e), false);
});

test("the CLI: the printed commands name the chain when the agent works on more than one", async () => {
  const r = await registerCli(["--resume", "99046", "--chain", "base", "--json"], { chains: "base,bnb", seed: seedPassport(ONLY_99047) });
  const { args } = JSON.parse(r.stdout).refused[0].choices.include;
  assert.deepEqual(args.slice(args.indexOf("--chain")), ["--chain", "base", "--json"]);
  assert.equal((await registerCli([], { home: true, words: args })).status, 0);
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
