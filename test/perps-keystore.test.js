// The Hyperliquid trading key in the wallet's key store (src/perps/agent-key.js): new setups, folders from before, `keys
// migrate` both ways and cut off at every step, a lost or locked entry, revoke, and no key in any output. The keychain tool is a
// stand-in; Hyperliquid is a local fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = new URL("./approval-preload.js", import.meta.url).href;
const ROOT = mkdtempSync(join(tmpdir(), "sato-perps-keystore-"));
const TOOL = join(ROOT, process.platform === "linux" ? "secret-tool" : "security");
// An entry is a file in $FAKE_KEYCHAIN_DIR. $FAKE_KEYCHAIN_FAIL: store | find | delete make that call fail.
const script =
  process.platform === "linux"
    ? `case "$1" in
  store) read -r value; fails store && exit 1; printf '%s\\n' "$value" > "$(entry "$7")" ;;
  lookup) fails find && exit 2; [ -f "$(entry "$5")" ] || exit 1; cat "$(entry "$5")" ;;
  clear) fails delete && exit 2; rm -f "$(entry "$5")" ;;
  *) exit 2 ;;
esac`
    : `case "$1" in
  -i) read -r cmd _u _s _svc _a account _w value; fails store && exit 36; printf '%s\\n' "$value" > "$(entry "$account")" ;;
  find-generic-password) fails find && exit 36; [ -f "$(entry "$5")" ] || exit 44; cat "$(entry "$5")" ;;
  delete-generic-password) fails delete && exit 36; [ -f "$(entry "$5")" ] || exit 44; rm "$(entry "$5")" ;;
  *) exit 2 ;;
esac`;
writeFileSync(
  TOOL,
  `#!/bin/sh
d="$FAKE_KEYCHAIN_DIR"
[ -n "$d" ] || exit 1
entry() { printf '%s/entry_%s' "$d" "$(printf '%s' "$1" | tr ':/' '__')"; }
fails() { case " $FAKE_KEYCHAIN_FAIL " in *" $1 "*) return 0;; esac; return 1; }
${script}
`,
);
chmodSync(TOOL, 0o755);
process.env.SATO_TEST_KEYCHAIN_TOOL = TOOL;
globalThis[Symbol.for("sato-agent.test.keychain-tool")] = TOOL;
process.env.SATO_AGENT_HL_TESTNET = "1";

const { paths } = await import("../src/store.js");
const { initWallet, loadWallet, moveKeys, backupKeys } = await import("../src/wallet.js");
const { setPolicy } = await import("../src/policy.js");
const { NeedsApproval } = await import("../src/errors.js");
const { closeSigner } = await import("../src/perps/run.js");
const { hlClient } = await import("../src/perps/hl.js");
const { percentToTenthsBps } = await import("../src/perps/signer.js");
const { moveTradingKeys, perpsEnable, perpsRevoke, perpsStatus, tradingAccount } = await import("../src/perps/setup.js");
const { describeTradingKeys, notedTradingKeys } = await import("../src/perps/agent-key.js");
const { read } = await import("../src/ledger.js");

/** A home with a wallet in `store`, its own empty fake keychain, perps limits chosen, and a fake Hyperliquid. */
async function folder(store) {
  freshHome();
  const chain = mkdtempSync(join(ROOT, "chain-"));
  Object.assign(process.env, { SATO_AGENT_KEYSTORE: store, FAKE_KEYCHAIN_DIR: chain, FAKE_KEYCHAIN_FAIL: "" });
  await initWallet();
  setPolicy({ chains: "base", perTx: "10", perDay: "20" });
  setPolicy({ perps: "on", perpMarkets: "BTC,ETH", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" });
  return { chain, hl: fakeHl() };
}

function fakeHl() {
  const w = { fee: 0, agents: [] };
  const answer = (x) => ({ ok: true, status: 200, text: async () => JSON.stringify(x) });
  const fetchImpl = async (url, init) => {
    assert.ok(String(url).startsWith("https://api.hyperliquid-testnet.xyz/"), `testnet only: ${url}`);
    const body = JSON.parse(init.body);
    if (String(url).endsWith("/info")) {
      if (body.type === "legalCheck") return answer({ userAllowed: true, ipAllowed: true, acceptedTerms: true });
      if (body.type === "maxBuilderFee") return answer(w.fee);
      if (body.type === "extraAgents") return answer(w.agents);
      return answer(null);
    }
    const a = body.action;
    if (a.type === "approveBuilderFee") w.fee = percentToTenthsBps(a.maxFeeRate);
    if (a.type === "approveAgent") {
      const [name, until] = a.agentName.split(" valid_until ");
      w.agents = [...w.agents.filter((x) => x.name !== name), { name, address: a.agentAddress.toLowerCase(), validUntil: Number(until) }];
    }
    return answer({ status: "ok", response: { type: "default" } });
  };
  w.hl = hlClient({ network: "testnet", fetchImpl });
  return w;
}

async function enable(f) {
  let approve = null;
  for (let i = 0; i < 4; i++) {
    try {
      return await perpsEnable({ network: "testnet", hl: f.hl.hl, keyDays: "30", approve });
    } catch (e) {
      if (!(e instanceof NeedsApproval)) throw e;
      approve = e.approval.code;
    }
  }
  throw new Error("enable did not finish");
}

const record = () => JSON.parse(readFileSync(paths.perps(), "utf8")).networks.testnet.agent;
const entries = (f) => readdirSync(f.chain).filter((n) => n.startsWith("entry_"));
const tradingEntries = (f) => entries(f).filter((n) => n.startsWith("entry_perps-testnet_"));
const forms = (pk) => [pk.slice(2), pk.slice(2).toUpperCase(), Buffer.from(pk).toString("base64").slice(0, 40), Buffer.from(pk.slice(2), "hex").toString("base64").slice(0, 40)];
const filesOf = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? filesOf(join(dir, f.name)) : [readFileSync(join(dir, f.name), "utf8")]));
const assertNowhere = (pk, texts, where) => {
  for (const t of texts) for (const form of forms(pk)) assert.ok(!t.includes(form), `the trading key is in ${where}`);
};
const cli = (args, env = {}) => spawnSync(process.execPath, ["--import", PRELOAD, BIN, ...args], { env: { ...process.env, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x", SATO_AGENT_BASE_RPC: "http://127.0.0.1:9", SATO_AGENT_SOLANA_RPC: "http://127.0.0.1:9", ...env }, encoding: "utf8" });
const trading = () => tradingAccount({ network: "testnet" }).address;
const noted = () => notedTradingKeys(read().rows).map((k) => `${k.network} ${k.address} ${k.key_store}`); // what `overview` shows

test("a new setup of a keychain wallet puts the trading key in the keychain: it signs from there, and no file or output holds it", async () => {
  const f = await folder("keychain");
  const r = await enable(f);
  const a = record();
  assert.equal(a.private_key, undefined);
  assert.equal(a.key_store, "keychain");
  assert.equal(r.trading_key.key_store, "keychain");
  assert.equal(tradingEntries(f).length, 1);
  assert.equal(trading(), a.address);
  const pk = Buffer.from(readFileSync(join(f.chain, tradingEntries(f)[0]), "utf8").trim(), "base64").toString("utf8");
  assert.match(pk, /^0x[0-9a-f]{64}$/);
  const status = await perpsStatus({ network: "testnet", hl: f.hl.hl });
  assert.equal(status.trading_key.key_store, "keychain");
  assert.deepEqual(describeTradingKeys(), [{ network: "testnet", address: a.address, key_store: "keychain", key_store_ok: true }]);
  const texts = [JSON.stringify(r), JSON.stringify(status), ...filesOf(process.env.SATO_AGENT_HOME)];
  for (const args of [["doctor"], ["status"], ["overview"]]) {
    for (const extra of [[], ["--json"]]) {
      const run = cli([...args, ...extra]);
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /keychain/);
      assert.ok(run.stdout.includes(a.address), `${args} names the address`);
      texts.push(run.stdout, run.stderr);
    }
  }
  assertNowhere(pk, texts, "a file or an output");
});

test("a file wallet keeps the trading key in perps.json, and says so", async () => {
  const f = await folder("file");
  await enable(f);
  assert.match(record().private_key, /^0x/);
  assert.equal(record().key_store, undefined);
  assert.deepEqual(entries(f), []);
  assert.equal(describeTradingKeys()[0].key_store, "file");
  assert.deepEqual(noted(), [`testnet ${record().address} file`]);
  process.env.FAKE_KEYCHAIN_FAIL = "find"; // a `file` wallet's revoke does not depend on a keychain
  assert.deepEqual((await perpsRevoke({ network: "testnet", hl: f.hl.hl })).problems, []);
  process.env.FAKE_KEYCHAIN_FAIL = "";
  assert.deepEqual(noted(), []);
});

test("a keychain wallet set up before this keeps signing from perps.json, and keys migrate moves the key with no owner step", async () => {
  const f = await folder("file");
  await enable(f);
  const before = record();
  moveKeys("keychain"); // the wallet alone, as the kit did before
  assert.equal(describeTradingKeys()[0].key_store, "file");
  assert.equal(trading(), before.address, "read from the old file");
  const run = cli(["keys", "migrate", "--to", "keychain", "--json"]);
  assert.equal(run.status, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.already, true);
  assert.deepEqual(doc.trading_keys, [{ network: "testnet", address: before.address, key_store: "keychain", moved: true }]);
  assert.equal(record().private_key, undefined);
  assert.equal(trading(), before.address);
  assert.deepEqual(noted(), [`testnet ${before.address} keychain`]);
  assertNowhere(before.private_key, [run.stdout, run.stderr, ...filesOf(process.env.SATO_AGENT_HOME)], "a file or an output");

  const back = cli(["keys", "migrate", "--to", "file"]);
  assert.equal(back.status, 0, back.stderr);
  assert.match(back.stdout, /trading key \(testnet\)/);
  assert.equal(record().private_key, before.private_key);
  assert.deepEqual(entries(f), []);
  assert.deepEqual(noted(), [`testnet ${before.address} file`]);
  assertNowhere(before.private_key, [back.stdout, back.stderr], "an output");
});

test("the trading key's move cut off at every step: it can be read, and running it again finishes", async () => {
  for (const to of ["keychain", "file"]) {
    for (const point of ["trading-stored", "trading-switched"]) {
      const f = await folder(to === "keychain" ? "file" : "keychain");
      await enable(f);
      const address = record().address;
      moveKeys(to);
      assert.throws(() => moveTradingKeys(to, { at: (s) => { if (s === point) throw new Error("cut off"); } }), /cut off/);
      assert.equal(trading(), address, `${to} ${point}`);
      const done = moveTradingKeys(to);
      assert.equal(done.trading_key_note, null);
      assert.equal(done.trading_keys[0].key_store, to);
      assert.equal(trading(), address);
      assert.equal(tradingEntries(f).length, to === "keychain" ? 1 : 0, `${to} ${point}: no copy left behind`);
      assert.equal(record().private_key === undefined, to === "keychain");
    }
  }
});

test("a keychain that will not take the trading key: the old file keeps it, and the command says to run it again", async () => {
  const f = await folder("file");
  await enable(f);
  const before = record();
  moveKeys("keychain");
  process.env.FAKE_KEYCHAIN_FAIL = "store";
  assert.throws(() => moveTradingKeys("keychain"), (e) => /trading key was not moved.*Run `keys migrate --to keychain` again/.test(e.message) && !e.message.includes(before.private_key.slice(2)));
  process.env.FAKE_KEYCHAIN_FAIL = "";
  assert.deepEqual(record(), before);
  assert.equal(trading(), before.address);
});

test("a locked keychain stops signing and retires nothing; a lost entry counts as no trading key, and enable makes a new one", async () => {
  const f = await folder("keychain");
  await enable(f);
  const first = record().address;
  process.env.FAKE_KEYCHAIN_FAIL = "find";
  assert.throws(() => trading(), /trading key is kept in the keychain/);
  assert.throws(() => closeSigner({ network: "testnet", now: Date.now() }), /keychain/);
  await assert.rejects(enable(f), /cannot be read|keychain/); // the wallet key is there too: nothing gets as far as a new key
  assert.equal(describeTradingKeys()[0].key_store_ok, false);
  process.env.FAKE_KEYCHAIN_FAIL = "";
  assert.equal(record().address, first);
  for (const n of tradingEntries(f)) rmSync(join(f.chain, n));
  assert.throws(() => trading(), (e) => e.refusals?.[0].rule === "hl_agent_key_missing");
  assert.equal(closeSigner({ network: "testnet", now: Date.now() }).role, "main");
  await enable(f);
  assert.notEqual(record().address, first);
  assert.equal(trading(), record().address);
});

test("revoke removes the keychain entry, and says so when it cannot", async () => {
  const f = await folder("keychain");
  await enable(f);
  const address = record().address;
  process.env.FAKE_KEYCHAIN_FAIL = "delete";
  const stuck = await perpsRevoke({ network: "testnet", hl: f.hl.hl });
  assert.match(stuck.problems.join(" "), new RegExp(`could not remove the entry of ${address}`));
  assert.equal(record(), undefined, "the kit no longer names it");
  process.env.FAKE_KEYCHAIN_FAIL = "";
  const done = await perpsRevoke({ network: "testnet", hl: f.hl.hl });
  assert.deepEqual(done.problems, []);
  assert.deepEqual(tradingEntries(f), []);
});

test("backup holds the wallet's two keys and not the trading key", async () => {
  const f = await folder("file");
  await enable(f);
  assertNowhere(record().private_key, [JSON.stringify(backupKeys(loadWallet()))], "the backup");
});

test("a temporary perps file left by a cut-off write goes with the move", async () => {
  const f = await folder("file");
  await enable(f);
  const tmp = join(process.env.SATO_AGENT_HOME, "perps.json.4242.tmp");
  writeFileSync(tmp, readFileSync(paths.perps()));
  moveKeys("keychain");
  moveTradingKeys("keychain");
  assert.equal(existsSync(tmp), false);
});
