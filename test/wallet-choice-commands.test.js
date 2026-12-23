// "An account you already have": the real commands, with an outside wallet chosen by `wallet use`, against stand-in Base and Solana
// nodes. The outside wallet is the external-command signer running test/stubs/outside-signer.mjs with throwaway keys.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createKeyPairSignerFromPrivateKeyBytes, getBase64Encoder, getTransactionDecoder } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { USDC_MINT } from "../src/solana.js";
import { keccak256, parseTransaction, recoverTransactionAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const SIGNER = fileURLToPath(new URL("./stubs/outside-signer.mjs", import.meta.url));
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ETH_FEED = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70".toLowerCase();
const TO = "0x1111111111111111111111111111111111111111";
const TO_SOL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

const EVM_KEY = generatePrivateKey();
const EVM = privateKeyToAccount(EVM_KEY).address;
const svmSecret = Buffer.from(keccak256(generatePrivateKey()).slice(2), "hex");
const SVM = (await createKeyPairSignerFromPrivateKeyBytes(svmSecret)).address;

const sent = [];
const solSent = [];
const asked = []; // the addresses the nodes were asked about
const standard = new Map(); // each owner's standard USDC account
let server;
let sol;
let env;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const block = { number: hex(100), hash: word(1), parentHash: word(0), timestamp: hex(1_800_000_000), baseFeePerGas: hex(1_000_000), gasLimit: hex(30_000_000), gasUsed: "0x0", miner: TO, nonce: "0x0000000000000000", difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", logsBloom: `0x${"0".repeat(512)}`, mixHash: word(7), sha3Uncles: word(0), stateRoot: word(0), receiptsRoot: word(0), transactionsRoot: word(0), size: "0x1", transactions: [], uncles: [] };
      const ok = (data) => ({ status: "0x1", returnData: data, gasUsed: "0x5208", logs: [] });
      const call = (p) => {
        const sel = String(p.data).slice(0, 10);
        if (String(p.to).toLowerCase() === ETH_FEED) {
          if (sel === "0x313ce567") return word(8);
          if (sel === "0xfeaf968c") return `0x${[1n, 2500n * 10n ** 8n, 1n, BigInt(Math.floor(Date.now() / 1000)), 1n].map((n) => n.toString(16).padStart(64, "0")).join("")}`;
        }
        if (sel === "0x313ce567") return word(6);
        if (sel === "0x70a08231") {
          asked.push(`0x${String(p.data).slice(-40)}`.toLowerCase());
          return word(50_000_000n);
        }
        return word(0);
      };
      const results = {
        eth_chainId: () => hex(8453),
        eth_getCode: ([a]) => (a.toLowerCase() === USDC.toLowerCase() ? "0x6080" : "0x"),
        eth_call: ([p]) => call(p),
        eth_getBalance: ([a]) => (asked.push(a.toLowerCase()), hex(10n ** 17n)),
        eth_blockNumber: () => hex(100),
        eth_getBlockByNumber: () => block,
        eth_maxPriorityFeePerGas: () => "0x1",
        eth_gasPrice: () => hex(1_000_000),
        eth_estimateGas: () => hex(60_000),
        eth_getTransactionCount: () => "0x0",
        // Balances move as the transfer in the batch says: the sender's falls and the recipient's rises by its amount.
        eth_simulateV1: ([p]) => {
          const batch = p.blockStateCalls[0].calls;
          const data = (c) => String(c.data ?? c.input);
          const at = batch.findIndex((c) => data(c).startsWith("0xa9059cbb"));
          const units = at < 0 ? 0n : BigInt(`0x${data(batch[at]).slice(74, 138)}`);
          return [{ calls: batch.map((c, i) => ok(word(i > at && at >= 0 ? (i === at + 1 ? 10n ** 21n - units : units) : i < at && i === at - 1 ? 0n : 10n ** 21n))) }];
        },
        eth_sendRawTransaction: ([tx]) => (sent.push(tx), keccak256(tx)),
        eth_getTransactionReceipt: ([h]) => ({ transactionHash: h, status: "0x1", blockNumber: hex(100), blockHash: word(1), transactionIndex: "0x0", from: EVM, to: TO, gasUsed: "0x5208", cumulativeGasUsed: "0x5208", effectiveGasPrice: hex(1_000_000), logs: [], logsBloom: `0x${"0".repeat(512)}`, type: "0x2", contractAddress: null }),
      };
      const one = (j) => {
        const result = results[j.method]?.(j.params);
        return result === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: `method ${j.method} not found` } } : { jsonrpc: "2.0", id: j.id, result };
      };
      const body = JSON.parse(raw);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
    });
  });
  for (const owner of [SVM]) standard.set(owner, (await findAssociatedTokenPda({ owner, mint: USDC_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0]);
  sol = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const j = JSON.parse(raw);
      const ctx = { slot: 1 };
      const value = {
        getBalance: ([a]) => (asked.push(a), { context: ctx, value: 5_000_000_000 }),
        getAccountInfo: () => ({ context: ctx, value: null }),
        getTokenAccountsByOwner: ([owner]) => {
          asked.push(owner);
          return { context: ctx, value: [{ pubkey: standard.get(owner) ?? "So11111111111111111111111111111111111111112", account: { data: { parsed: { info: { tokenAmount: { amount: "50000000", decimals: 6 } } } }, executable: false, lamports: 1, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0, space: 165 } }] };
        },
        getMinimumBalanceForRentExemption: ([size]) => (size === 0 ? 890_880 : 2_039_280),
        getLatestBlockhash: () => ({ context: ctx, value: { blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 1000 } }),
        simulateTransaction: () => ({ context: ctx, value: { err: null, logs: [] } }),
        sendTransaction: ([tx]) => (solSent.push(tx), "ignored"),
        getSignatureStatuses: () => ({ context: ctx, value: [{ slot: 1, confirmations: null, err: null, confirmationStatus: "confirmed" }] }),
      }[j.method]?.(j.params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: `method ${j.method} not found` } } : { jsonrpc: "2.0", id: j.id, result: value }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  await new Promise((r) => sol.listen(0, "127.0.0.1", r));
  env = { SATO_AGENT_MCP_URL: "http://127.0.0.1:9/api/mcp", SATO_AGENT_BASE_RPC: `http://127.0.0.1:${server.address().port}`,SATO_AGENT_SOLANA_RPC: `http://127.0.0.1:${sol.address().port}`, TEST_OUTSIDE_EVM_KEY: EVM_KEY, TEST_OUTSIDE_SVM_KEY: svmSecret.toString("base64") };
});
after(() => {
  for (const s of [server, sol]) s?.closeAllConnections?.() ?? s?.close();
});

const PASSED = ["TEST_OUTSIDE_EVM_KEY", "TEST_OUTSIDE_SVM_KEY", "TEST_SIGNER_LOG", "TEST_SIGNER_MODE", "TEST_SIGNER_LOOKUP"];

/** One folder with its own wallet and limits, the outside wallet configured, and helpers to run commands in it. */
async function world({ choose = ["evm", "solana"], ops = ["signTx"], address = {}, always = {} } = {}) {
  const home = freshHome();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const config = join(home, "outside-signer.json");
  const signerLog = join(home, "outside-signer.log");
  const entry = (a) => ({ command: [process.execPath, SIGNER], address: a, ops, approval: "per-tx", env: PASSED });
  const configure = (a = {}) => fs.writeFileSync(config, JSON.stringify({ evm: entry(a.evm ?? EVM), svm: entry(a.solana ?? SVM) }), { mode: 0o600 });
  configure(address);
  fs.writeFileSync(signerLog, "");
  const run = (args, more = {}) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...env, SATO_AGENT_HOME: home, SATO_AGENT_EXTERNAL_SIGNER: config, TEST_SIGNER_LOG: signerLog, ...always, ...more } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (status) => resolve({ status, stdout, stderr, all: stdout + stderr }));
    });
  const json = async (...args) => JSON.parse((await run([...args, "--json"])).stdout);
  /** An owner's command: the approval it asks for is given. */
  const owner = async (...args) => {
    const first = await run(args);
    if (first.status !== 5) return first;
    return run([...args, "--approve", /--approve ([0-9a-f]{8})/.exec(first.all)[1]]);
  };
  const okOwner = async (...args) => {
    const r = await owner(...args);
    assert.equal(r.status, 0, r.all);
    return r;
  };
  const mine = await json("init");
  assert.ok(mine.solana, JSON.stringify(mine));
  // The folder's own wallet has its standard USDC account too, for the sends that use it.
  standard.set(mine.solana, (await findAssociatedTokenPda({ owner: mine.solana, mint: USDC_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0]);
  await okOwner("policy", "set", "--chains", "base,solana", "--per-tx", "20", "--per-day", "50", "--approval", "auto");
  for (const family of choose) await okOwner("wallet", "use", "external-command", family);
  const ledger = () => fs.readFileSync(join(home, "ledger.jsonl"), "utf8").split("\n").filter(Boolean).map(JSON.parse);
  return {
    home,
    mine,
    run,
    json,
    owner,
    okOwner,
    configure,
    ledger,
    signed: () => fs.readFileSync(signerLog, "utf8").split("\n").filter(Boolean),
    spends: () => ledger().filter((r) => r.kind === "send" || r.kind === "swap"),
  };
}

const SEND_EVM = ["send", "--chain", "base", "--to", TO, "--amount", "2", "--asset", "USDC", "--skip-check"];
const SEND_SVM = ["send", "--chain", "solana", "--to", TO_SOL, "--amount", "3", "--asset", "USDC", "--skip-check"];
const svmSignedBy = (wire) => Object.entries(getTransactionDecoder().decode(getBase64Encoder().encode(wire)).signatures).filter(([, s]) => s?.some((b) => b !== 0)).map(([a]) => a);

test("send on EVM and Solana is signed by the chosen wallet, with no prompt, and the ledger records which wallet and address", async () => {
  const w = await world();
  const before = sent.length;
  const beforeSol = solSent.length;
  const base = await w.run(SEND_EVM);
  assert.equal(base.status, 0, base.all);
  assert.equal(sent.length, before + 1);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: sent.at(-1) }), EVM);
  assert.equal(parseTransaction(sent.at(-1)).to.toLowerCase(), USDC.toLowerCase());
  const solana = await w.run(SEND_SVM);
  assert.equal(solana.status, 0, solana.all);
  assert.equal(solSent.length, beforeSol + 1);
  assert.deepEqual(svmSignedBy(solSent.at(-1)), [SVM]);
  const rows = w.spends().filter((r) => r.signer);
  assert.deepEqual(
    rows.filter((r) => r.signer_address).map((r) => [r.chain, r.signer, r.signer_address]),
    [
      ["base", "external-command", EVM],
      ["solana", "external-command", SVM],
    ],
  );
  assert.deepEqual(w.signed(), ["evm signTx", "svm signTx"]);
});

test("address, status, overview and fund show the chosen wallet's address, not the folder's own", async () => {
  const w = await world();
  assert.notEqual(w.mine.base, EVM);
  const address = await w.json("address");
  assert.deepEqual([address.base, address.solana], [EVM, SVM]);
  asked.length = 0;
  const status = await w.run(["status", "--json"]);
  assert.equal(status.status, 0, status.all);
  assert.ok(status.stdout.includes(EVM) && status.stdout.includes(SVM), status.stdout);
  assert.ok(!status.stdout.includes(w.mine.base) && !status.stdout.includes(w.mine.solana), "the folder's own address is not shown as the agent's");
  const balances = await w.run(["balance", "--json"]);
  assert.equal(balances.status, 0, balances.all);
  assert.ok(balances.stdout.includes(EVM) && balances.stdout.includes(SVM), balances.stdout);
  assert.ok(asked.includes(EVM.toLowerCase()) && asked.includes(SVM), "balances were read for the chosen addresses");
  assert.ok(!asked.includes(w.mine.base.toLowerCase()) && !asked.includes(w.mine.solana));
  const lines = (await w.run(["status"])).stdout;
  assert.ok(lines.includes(`signer (EVM): external-command · ${EVM} · not checked · custody: unknown`), lines);
  assert.ok(lines.includes(`signer (Solana): external-command · ${SVM} · not checked · custody: unknown`), lines);
  assert.ok(lines.includes("limits: that wallet's own rules are not read here"), lines);
  const overview = await w.run(["overview", "--json"]);
  assert.equal(overview.status, 0, overview.all);
  assert.ok(overview.stdout.includes(EVM) && overview.stdout.includes(SVM), overview.stdout);
  assert.ok(!overview.stdout.includes(w.mine.base));
  for (const [chain, want] of [["base", EVM], ["solana", SVM]]) {
    const fund = await w.json("fund", "--chain", chain);
    assert.equal(fund.address, want);
  }
});

test("a signature by another key than the chosen address is refused and nothing is sent", async () => {
  const w = await world();
  const before = sent.length;
  const beforeSol = solSent.length;
  for (const args of [SEND_EVM, SEND_SVM]) {
    const r = await w.run(args, { TEST_SIGNER_MODE: "wrong" });
    assert.notEqual(r.status, 0, r.all);
  }
  assert.equal(sent.length, before);
  assert.equal(solSent.length, beforeSol);
});

test("a wallet that now shows another address than the owner approved signs nothing and reserves nothing", async () => {
  const w = await world();
  const other = await createKeyPairSignerFromPrivateKeyBytes(Buffer.from(keccak256(generatePrivateKey()).slice(2), "hex"));
  w.configure({ evm: privateKeyToAccount(generatePrivateKey()).address, solana: other.address });
  const before = sent.length;
  for (const args of [SEND_EVM, SEND_SVM]) {
    const r = await w.run(args);
    assert.equal(r.status, 3, r.all);
    assert.match(r.all, /the owner approved/);
  }
  assert.equal(sent.length, before);
  assert.deepEqual(w.signed(), []);
  assert.equal(w.spends().length, 0, "no reservation");
});

test("a wallet without the capability is refused before any reservation", async () => {
  const w = await world({ ops: ["sendTx"] });
  for (const args of [SEND_EVM, SEND_SVM]) {
    const r = await w.run(args);
    assert.equal(r.status, 3, r.all);
    assert.match(r.all, /lacks: signTx/);
  }
  assert.equal(w.spends().length, 0, "no reservation");
  assert.deepEqual(w.signed(), []);
  const swap = await w.run(["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "2"]);
  assert.notEqual(swap.status, 0, swap.all);
  assert.equal(w.spends().length, 0);
});

test("the environment cannot override a saved choice, and a signer only the environment names cannot spend", async () => {
  const chosen = await world();
  const before = sent.length;
  const r = await chosen.run(SEND_EVM, { SATO_AGENT_SIGNER: "local", SATO_AGENT_SIGNER_EVM: "local" });
  assert.equal(r.status, 0, r.all);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: sent.at(-1) }), EVM, "the saved choice signed");

  const envOnly = await world({ choose: [] });
  const named = { SATO_AGENT_SIGNER: "external-command" };
  for (const args of [SEND_EVM, SEND_SVM]) {
    const no = await envOnly.run(args, named);
    assert.equal(no.status, 3, no.all);
    assert.match(no.all, /named only by the environment/);
  }
  assert.equal(sent.length, before + 1, "nothing was sent for it, by it or by the kit's own key");
  assert.deepEqual(envOnly.signed(), []);
  assert.equal(envOnly.spends().length, 0);
  const address = JSON.parse((await envOnly.run(["address", "--json"], named)).stdout);
  assert.equal(address.base, envOnly.mine.base, "it moves no receiving address");
});

test("a changed signers.json: every spend refuses, fund gives no address, and `wallet list` says so", async () => {
  const w = await world();
  const file = join(w.home, "signers.json");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll(EVM, privateKeyToAccount(generatePrivateKey()).address));
  const before = sent.length;
  const beforeSol = solSent.length;
  for (const args of [SEND_EVM, SEND_SVM]) {
    const r = await w.run(args);
    assert.equal(r.status, 3, r.all);
    assert.match(r.all, /signers\.json/);
  }
  assert.equal(sent.length, before);
  assert.equal(solSent.length, beforeSol);
  assert.equal(w.spends().length, 0);
  assert.deepEqual(w.signed(), []);
  const fund = await w.run(["fund", "--json"]);
  assert.notEqual(fund.status, 0, fund.all);
  assert.ok(!fund.stdout.includes(w.mine.base) && !fund.stdout.includes(EVM), fund.stdout);
  const list = await w.run(["wallet", "list"]);
  assert.match(list.all, /signers\.json/);
});

test("waiting for approval at the wallet: exit 5, listed by `sign pending`, settled by `reconcile` through the row's signer", async () => {
  const w = await world();
  const before = sent.length;
  const r = await w.run(SEND_EVM, { TEST_SIGNER_MODE: "awaiting" });
  assert.equal(r.status, 5, r.all);
  assert.equal(sent.length, before);
  const row = w.ledger().find((x) => x.signer_ref === "req-1");
  assert.ok(row, "the ledger keeps the reference");
  const pending = await w.run(["sign", "pending"]);
  assert.match(pending.all, /req-1|external-command/);
  // the owner has since chosen the kit's own wallet again: the pending request is still asked of the wallet that has it
  await w.okOwner("wallet", "use", "local", "evm");
  const rec = await w.run(["reconcile"]);
  assert.equal(rec.status, 0, rec.all);
  assert.match(rec.all, /did not sign it/);
  assert.deepEqual(w.signed(), ["evm signTx", "evm lookup req-1"]);
});

test("a request the wallet cannot account for is held: counted, never retried by the kit, and not released by `reconcile`", async () => {
  const w = await world();
  const before = sent.length;
  const r = await w.run(SEND_EVM, { TEST_SIGNER_MODE: "unknown" });
  assert.notEqual(r.status, 0, r.all);
  assert.equal(sent.length, before);
  assert.deepEqual(w.signed(), ["evm signTx"], "asked once");
  await w.run(["reconcile"]);
  const last = w.spends().at(-1);
  assert.notEqual(last.status, "failed");
  const status = await w.run(["status"]);
  assert.match(status.stdout, /spent in the last 24 hours: \$2\b/);
});

test("switching back to the local wallet: the folder's own key signs again, and the addresses are its own", async () => {
  const w = await world();
  for (const family of ["evm", "solana"]) await w.okOwner("wallet", "use", "local", family);
  const address = await w.json("address");
  assert.deepEqual([address.base, address.solana], [w.mine.base, w.mine.solana]);
  const r = await w.run(SEND_EVM);
  assert.equal(r.status, 0, r.all);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: sent.at(-1) }), w.mine.base);
  assert.deepEqual(w.signed(), []);
});

/** A stand-in keychain for both platforms' tools: an entry is a file in $FAKE_KEYCHAIN_DIR, every call's first word is logged. */
const KEYCHAIN = `#!/bin/sh
d="$FAKE_KEYCHAIN_DIR"
echo "$1" >> "$d/argv.log"
entry() { printf '%s/entry_%s' "$d" "$(printf '%s' "$1" | tr ':/' '__')"; }
case "$1" in
  -i) read -r cmd _u _s _svc _a account _w value; printf '%s\\n' "$value" > "$(entry "$account")" ;;
  store) read -r value; printf '%s\\n' "$value" > "$(entry "$7")" ;;
  find-generic-password) [ -f "$(entry "$5")" ] || exit 44; cat "$(entry "$5")" ;;
  lookup) [ -f "$(entry "$5")" ] || exit 1; cat "$(entry "$5")" ;;
  delete-generic-password) [ -f "$(entry "$5")" ] || exit 44; rm "$(entry "$5")" ;;
  clear) rm -f "$(entry "$5")" ;;
  *) exit 2 ;;
esac
`;

test("while an outside wallet is chosen, a spend asks the keychain for no key; the local wallet's spend does", async () => {
  const under = freshHome();
  fs.mkdirSync(under, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(join(under, "kc-"));
  const tool = join(dir, process.platform === "linux" ? "secret-tool" : "security");
  fs.writeFileSync(tool, KEYCHAIN, { mode: 0o755 });
  const w = await world({ always: { SATO_AGENT_KEYSTORE: "keychain", SATO_TEST_KEYCHAIN_TOOL: tool, FAKE_KEYCHAIN_DIR: dir } });
  const log = join(dir, "argv.log");
  const reads = () => fs.readFileSync(log, "utf8").split("\n").filter((l) => l === "find-generic-password" || l === "lookup").length;
  assert.ok(fs.existsSync(log), "the keys are in the stand-in keychain");
  fs.writeFileSync(log, "");
  for (const args of [SEND_EVM, SEND_SVM]) {
    const r = await w.run(args);
    assert.equal(r.status, 0, r.all);
  }
  assert.equal(reads(), 0, fs.readFileSync(log, "utf8"));
  for (const family of ["evm", "solana"]) await w.okOwner("wallet", "use", "local", family);
  fs.writeFileSync(log, "");
  assert.equal((await w.run(SEND_EVM)).status, 0);
  assert.ok(reads() > 0, "the control: the kit's own wallet does read its key");
});

test("perps: a wallet without typed data is refused at `perps enable`, and the EVM wallet cannot change while approvals stand on it", async () => {
  const bare = await world({ choose: ["evm"] });
  const refused = await bare.run(["perps", "enable"]);
  assert.equal(refused.status, 3, refused.all);
  assert.match(refused.all, /signTypedData/);
  assert.deepEqual(bare.signed(), []);

  const w = await world({ choose: [] });
  process.env.SATO_AGENT_HOME = w.home;
  const { commitPerps } = await import("../src/integrity.js");
  const { PERPS_SCHEMA } = await import("../src/perps/setup.js");
  const write = (state) => commitPerps(JSON.stringify(state, null, 2) + "\n", { id: "t", ts: new Date().toISOString(), kind: "perps", status: "jurisdiction_confirmed" });
  write({ schema: PERPS_SCHEMA, networks: { testnet: { jurisdiction: { confirmed: true, wallet: w.mine.base }, retired: [] } } });
  const held = await w.owner("wallet", "use", "external-command", "evm");
  assert.notEqual(held.status, 0, held.all);
  assert.match(held.all, /perps revoke/);
  assert.equal((await w.json("address")).base, w.mine.base);
  await w.okOwner("wallet", "use", "external-command", "solana"); // Solana has no part in perps
  write({ schema: PERPS_SCHEMA, networks: {} });
  await w.okOwner("wallet", "use", "external-command", "evm");
  assert.equal((await w.json("address")).base, EVM);
});
