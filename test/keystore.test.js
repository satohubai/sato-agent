// Where the private keys are kept (src/keystore/), moving them, and backing them up without showing them. The keychain tools are
// stand-ins written by this file and named in SATO_TEST_KEYCHAIN_TOOL, which only test/approval-preload.js reads: no test reads or
// writes this computer's keychain.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { base58 } from "@scure/base";
import { freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOAD = new URL("./approval-preload.js", import.meta.url).href;
const WALLET_JS = new URL("../src/wallet.js", import.meta.url).href;
const KEYCHAIN_JS = new URL("../src/keystore/keychain.js", import.meta.url).href;

const ROOT = mkdtempSync(join(tmpdir(), "sato-keystore-"));
const FAKE = join(ROOT, "bin");
mkdirSync(FAKE);

// The two tools as the kit calls them. An entry is a file in $FAKE_KEYCHAIN_DIR; every argument list is logged there.
// $FAKE_KEYCHAIN_FAIL: store | find | delete make that call fail; drop makes a write say it worked and keep nothing.
const fakeTool = (script) => `#!/bin/sh
d="$FAKE_KEYCHAIN_DIR"
[ -n "$d" ] || exit 1
echo "$0 $*" >> "$d/argv.log"
entry() { printf '%s/entry_%s' "$d" "$(printf '%s' "$1" | tr ':/' '__')"; }
fails() { case " $FAKE_KEYCHAIN_FAIL " in *" $1 "*) return 0;; esac; return 1; }
${script}
`;
writeFileSync(
  join(FAKE, "security"),
  fakeTool(`case "$1" in
  -i) read -r cmd _u _s _svc _a account _w value
      [ "$cmd" = add-generic-password ] || exit 2
      fails store && { echo "User interaction is not allowed." >&2; exit 36; }
      fails drop || printf '%s\\n' "$value" > "$(entry "$account")" ;;
  find-generic-password) fails find && exit 36
      [ -f "$(entry "$5")" ] || exit 44
      cat "$(entry "$5")" ;;
  delete-generic-password) fails delete && exit 36
      [ -f "$(entry "$5")" ] || exit 44
      rm "$(entry "$5")" ;;
  *) exit 2 ;;
esac`),
);
writeFileSync(
  join(FAKE, "secret-tool"),
  fakeTool(`case "$1" in
  store) read -r value
      fails store && exit 1
      fails drop || printf '%s\\n' "$value" > "$(entry "$7")" ;;
  lookup) fails find && exit 2
      [ -f "$(entry "$5")" ] || exit 1
      cat "$(entry "$5")" ;;
  clear) fails delete && exit 2
      rm -f "$(entry "$5")" ;;
  *) exit 2 ;;
esac`),
);
for (const f of ["security", "secret-tool"]) chmodSync(join(FAKE, f), 0o755);
const STAND_IN = join(FAKE, process.platform === "linux" ? "secret-tool" : "security");
process.env.SATO_TEST_KEYCHAIN_TOOL = STAND_IN;
// This process calls the kit directly too, so it takes the same stand-in the preload would give it.
const TEST_TOOL = Symbol.for("sato-agent.test.keychain-tool");
globalThis[TEST_TOOL] = STAND_IN;

/** A new agent home with its own empty fake keychain. `store` is SATO_AGENT_KEYSTORE. */
function agent(store = "file") {
  const home = freshHome();
  const chain = mkdtempSync(join(ROOT, "chain-"));
  const user = mkdtempSync(join(ROOT, "user-"));
  Object.assign(process.env, { HOME: user, SATO_AGENT_KEYSTORE: store, FAKE_KEYCHAIN_DIR: chain, FAKE_KEYCHAIN_FAIL: "" });
  return { home, chain, user, out: mkdtempSync(join(ROOT, "out-")) };
}

/** Everything any run of the CLI printed in this file, by the wallet it could have leaked. */
const printed = [];

function cli(args, { env = {}, input = "" } = {}) {
  const r = spawnSync(process.execPath, ["--import", PRELOAD, BIN, ...args], {
    env: { ...process.env, SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x", SATO_AGENT_BASE_RPC: "http://127.0.0.1:9", SATO_AGENT_SOLANA_RPC: "http://127.0.0.1:9", ...env },
    input,
    encoding: "utf8",
  });
  printed.push({ args, text: `${r.stdout}\n${r.stderr}` });
  return r;
}
const ok = (args, opts) => {
  const r = cli(args, opts);
  assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const json = (args, opts) => JSON.parse(cli([...args, "--json"], opts).stdout);

const walletFile = (a) => JSON.parse(readFileSync(join(a.home, "wallet.json"), "utf8"));
const entries = (a) => readdirSync(a.chain).filter((f) => f.startsWith("entry_"));
const mode = (path) => statSync(path).mode & 0o777;

/** The keys of the wallet in this home, read the way a signing call reads them. */
async function keysOf() {
  const { loadWallet } = await import("../src/wallet.js");
  const w = loadWallet();
  return { private_key: w.evm.private_key, secret_key_b64: w.solana.secret_key_b64 };
}

/** Every way the test wallet's two keys could be written down. */
function formsOf(k) {
  const evm = Buffer.from(k.private_key.replace(/^0x/, ""), "hex");
  const sol = Buffer.from(k.secret_key_b64, "base64");
  const forms = [];
  for (const b of [evm, sol, sol.subarray(0, 32)]) {
    forms.push(b.toString("hex"), b.toString("hex").toUpperCase(), base58.encode(b), b.toString("base64").replace(/=+$/, ""), JSON.stringify([...b]), [...b].join(", "), [...b].join(",\n"));
  }
  forms.push(Buffer.from(JSON.stringify({ evm: k.private_key, solana: k.secret_key_b64 })).toString("base64").slice(0, 60));
  return forms;
}
const leaks = (text, keys) => formsOf(keys).filter((f) => text.includes(f)).length;

/** Every file under a directory, as text. */
function filesIn(dir, skip = () => false) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((f) => {
    const p = join(dir, f.name);
    if (skip(f.name)) return [];
    return f.isDirectory() ? filesIn(p, skip) : [{ path: p, text: readFileSync(p, "utf8") }];
  });
}

/** No output of any run so far, and nothing in the agent folder or the tool's argument log, holds the keys. */
function assertNoLeak(a, keys, { skip = [] } = {}) {
  for (const p of printed) assert.equal(leaks(p.text, keys), 0, `key material in the output of ${p.args.join(" ")}`);
  for (const f of filesIn(a.home, (name) => skip.includes(name))) assert.equal(leaks(f.text, keys), 0, `key material in ${f.path}`);
  const argv = join(a.chain, "argv.log");
  if (existsSync(argv)) assert.equal(leaks(readFileSync(argv, "utf8"), keys), 0, "key material in a tool's arguments");
}

test("file store: modes, addresses and key_store in status and doctor, no key in any output", async () => {
  const a = agent("file");
  const init = ok(["init"]);
  assert.match(init, /key_store: file/);
  assert.equal(mode(join(a.home, "wallet.json")), 0o600);
  assert.equal(mode(a.home), 0o700);
  chmodSync(join(a.home, "wallet.json"), 0o644);
  const keys = await keysOf();
  assert.equal(mode(join(a.home, "wallet.json")), 0o600, "a looser mode is tightened when the file is read");

  const w = walletFile(a);
  for (const command of ["status", "doctor"]) {
    const j = json([command]);
    assert.equal(j.evm_address, w.evm.address);
    assert.equal(j.solana_address, w.solana.address);
    assert.equal(j.key_store, "file");
    const text = ok([command]);
    assert.ok(text.includes(w.evm.address) && text.includes(w.solana.address) && /file/.test(text));
  }
  for (const args of [["address"], ["history"], ["proof"], ["backup"], ["backup", "--json"], ["address", "--json"], ["help"], ["balance"], ["reconcile"]]) cli(args);
  assert.deepEqual(entries(a), [], "the file store writes nothing to the keychain");
  assertNoLeak(a, keys, { skip: ["wallet.json"] });
});

test("keychain store: the keys are only in the keychain, and signing reads them from there", async () => {
  const a = agent("keychain");
  assert.match(ok(["init"]), /key_store: keychain/);
  const w = walletFile(a);
  assert.equal(w.key_store, "keychain");
  assert.deepEqual(Object.keys(w.evm), ["address"]);
  assert.deepEqual(Object.keys(w.solana), ["address"]);
  assert.equal(entries(a).length, 1);
  const keys = await keysOf();
  assert.match(keys.private_key, /^0x[0-9a-f]{64}$/);
  const { evmAccount, solanaSecret } = await import("../src/wallet.js");
  assert.equal(evmAccount().address, w.evm.address);
  assert.equal(base58.encode(solanaSecret().subarray(32)), w.solana.address);
  for (const command of ["status", "doctor"]) assert.equal(json([command]).key_store, "keychain");
  assert.equal(json(["doctor"]).key_store_ok, true);
  for (const args of [["address"], ["status"], ["doctor"], ["history"], ["backup"]]) ok(args);
  assertNoLeak(a, keys);
});

test("a new wallet goes in the file unless the keychain is asked for, on every platform", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    const a = agent("");
    const as = join(a.out, "platform.mjs");
    writeFileSync(as, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`);
    ok(["init"], { env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${as}`, SATO_AGENT_KEYSTORE: "" } });
    assert.equal(walletFile(a).key_store, undefined, platform);
    assert.equal(entries(a).length, 0, platform);
    assert.ok(!existsSync(join(a.chain, "argv.log")), `${platform}: the tool was not run`);
  }
});

test("keychain asked for and unusable: init writes nothing; a wrong value is refused", () => {
  const a = agent("keychain");
  const r = cli(["init"], { env: { FAKE_KEYCHAIN_FAIL: "store" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /keychain cannot be used here.*storing a test entry.*ended with exit (36|1), expected exit 0.*Nothing was written/);
  assert.ok(!existsSync(join(a.home, "wallet.json")));
  for (const value of ["vault", "auto"]) assert.match(cli(["init"], { env: { SATO_AGENT_KEYSTORE: value } }).stderr, /must be file or keychain\./);
});

test("the tool is never taken from PATH: a planted `security` or `secret-tool` is not run", () => {
  const a = agent("");
  const planted = join(a.out, "planted");
  mkdirSync(planted);
  const ran = join(a.out, "planted-ran");
  for (const f of ["security", "secret-tool"]) writeFileSync(join(planted, f), `#!/bin/sh\necho "$0 $*" >> "${ran}"\nexit 1\n`, { mode: 0o755 });
  const env = { PATH: `${planted}${delimiter}${process.env.PATH}`, SATO_AGENT_KEYSTORE: "" };

  // Without the preload's stand-in the kit looks only at the system paths. These commands only look there; none runs a tool.
  const probe = `const { keychainTool } = await import(${JSON.stringify(KEYCHAIN_JS)}); console.log(JSON.stringify([keychainTool({ platform: "darwin" }), keychainTool({ platform: "linux" }), keychainTool({ platform: "win32" })]));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env: { ...process.env, ...env, NODE_OPTIONS: "", SATO_TEST_KEYCHAIN_TOOL: join(planted, "security") }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const [darwin, linux, win32] = JSON.parse(r.stdout);
  if (darwin) assert.equal(darwin.path, "/usr/bin/security");
  if (linux) assert.ok(["/usr/bin/secret-tool", "/bin/secret-tool"].includes(linux.path), linux.path);
  assert.equal(win32, null);
  assert.doesNotMatch(readFileSync(fileURLToPath(KEYCHAIN_JS), "utf8"), /process\.env/);

  // A whole `init` with no stand-in at all, as Linux, where this computer has no secret-tool to reach.
  if (!existsSync("/usr/bin/secret-tool") && !existsSync("/bin/secret-tool")) {
    const linux = join(a.out, "linux.mjs");
    writeFileSync(linux, `Object.defineProperty(process, "platform", { value: "linux" });`);
    const bare = spawnSync(process.execPath, ["--import", linux, BIN, "init"], { env: { ...process.env, ...env, NODE_OPTIONS: "", SATO_AGENT_KEYSTORE: "keychain", SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x" }, encoding: "utf8" });
    assert.equal(bare.status, 1, bare.stdout);
    assert.match(bare.stderr, /no keychain tool the kit uses.*Nothing was written/s);
    assert.ok(!existsSync(ran), "a program on PATH was run");
  }

  // And every command that uses the store runs with the planted programs first on PATH.
  ok(["init"], { env });
  ok(["keys", "migrate", "--to", "keychain"], { env });
  for (const command of ["status", "doctor"]) assert.equal(json([command], { env }).key_store, "keychain");
  ok(["keys", "migrate", "--to", "file"], { env });
  assert.ok(!existsSync(ran), "a program on PATH was run");
});

test("the keychain is opt-in and marked as a preview; the self-test uses a throwaway entry and its exit codes", () => {
  const a = agent("file");
  ok(["init"]);
  assert.match(ok(["doctor"]), /key store:.*wallet\.json/);
  const moved = ok(["keys", "migrate", "--to", "keychain"]);
  assert.match(moved, /must be unlocked for the agent to sign/);
  assert.match(moved, /Preview: /);
  assert.match(ok(["doctor"]), /key store:.*keychain.*must be unlocked for the agent to sign.*Preview: /);
  assert.equal(json(["keys", "migrate", "--to", "keychain"]).preview, true);
  const calls = readFileSync(join(a.chain, "argv.log"), "utf8").split("\n").filter(Boolean);
  const first = calls.findIndex((c) => c.includes(walletFile(a).keychain_item));
  assert.ok(calls.slice(0, first).some((c) => c.includes("selftest:")), "the throwaway entry is tried before the wallet's");
  assert.equal(entries(a).length, 1, "the throwaway entry is gone");
});

test("overview and a signer's description say where the key is kept, and overview opens no wallet file for it", async () => {
  const a = agent("file");
  ok(["init"]);
  const { notedStore } = await import("../src/keystore/index.js");
  const { createLocalEvmAdapter } = await import("../src/signers/local.js");
  const { describeSigner } = await import("../src/signers/describe.js");
  for (const to of ["keychain", "file"]) {
    ok(["keys", "migrate", "--to", to]);
    assert.equal(notedStore(), to);
    assert.equal(existsSync(join(a.home, "keystore.json")), to === "keychain");
    assert.equal(json(["overview"]).wallet.key_store, to);
    assert.match(ok(["overview"]), new RegExp(`key_store: ${to}`));
    assert.equal((await describeSigner(createLocalEvmAdapter())).key_store, to);
  }
});

test("the chosen store stops working: a plain refusal, no fallback, and restore puts the keys back", async () => {
  const a = agent("keychain");
  ok(["init"]);
  const keys = await keysOf();
  const backup = join(a.out, "backup.txt");
  ok(["backup", "--to", backup]);
  ok(["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "10"]);

  for (const name of entries(a)) rmSync(join(a.chain, name));
  const { evmAccount } = await import("../src/wallet.js");
  assert.throws(() => evmAccount(), /kept in the keychain, and it has no entry/);
  const send = cli(["send", "--to", "0x000000000000000000000000000000000000dEaD", "--amount", "1", "--chain", "base"]);
  assert.notEqual(send.status, 0);
  assert.match(send.stderr, /kept in the keychain/);
  assert.equal(walletFile(a).key_store, "keychain", "nothing fell back to the file");
  const doctor = json(["doctor"]);
  assert.equal(doctor.key_store, "keychain");
  assert.equal(doctor.key_store_ok, false);
  assert.equal(doctor.evm_address, walletFile(a).evm.address, "the address is still shown");
  assert.equal(json(["status"]).evm_address, walletFile(a).evm.address);

  const restored = json(["restore", "--from", backup]);
  assert.equal(restored.restored, true);
  assert.deepEqual(await keysOf(), keys);
  assertNoLeak(a, keys);
});

test("keys migrate moves both ways, keeps the addresses, and prints no key", async () => {
  const a = agent("file");
  ok(["init"]);
  const keys = await keysOf();
  const before = walletFile(a);
  const to = json(["keys", "migrate", "--to", "keychain"]);
  assert.equal(to.moved, true);
  assert.equal(to.key_store, "keychain");
  assert.equal(to.evm_address, before.evm.address);
  assert.equal(walletFile(a).evm.private_key, undefined);
  assert.deepEqual(await keysOf(), keys);
  assert.equal(json(["keys", "migrate", "--to", "keychain"]).already, true);
  assertNoLeak(a, keys);

  const back = json(["keys", "migrate", "--to", "file"]);
  assert.equal(back.moved, true);
  assert.equal(back.old_copy_removed, true);
  assert.deepEqual(entries(a), []);
  assert.equal(mode(join(a.home, "wallet.json")), 0o600);
  assert.deepEqual(walletFile(a), before);
  ok(["keys", "migrate", "--to", "keychain"]);
  ok(["keys", "migrate", "--to", "file"]);
  assertNoLeak(a, keys, { skip: ["wallet.json"] });

  for (const args of [["keys"], ["keys", "migrate"], ["keys", "migrate", "--to", "cloud"], ["keys", "show"], ["keys", "migrate", "--to", "file", "--dry-run"]]) assert.equal(cli(args).status, 2, args.join(" "));
});

test("keys migrate that cannot use the keychain leaves the file as it was, and names the exit code", () => {
  const a = agent("file");
  ok(["init"]);
  const before = readFileSync(join(a.home, "wallet.json"), "utf8");
  for (const fail of ["store", "drop", "find", "delete"]) {
    const r = cli(["keys", "migrate", "--to", "keychain"], { env: { FAKE_KEYCHAIN_FAIL: fail } });
    assert.equal(r.status, 1, fail);
    assert.match(r.stderr, /self-test failed at .* ended with exit \d+, expected .*Nothing was moved/s);
    assert.equal(readFileSync(join(a.home, "wallet.json"), "utf8"), before);
  }
});

test("a wallet file that is not the sealed one is not moved", () => {
  const a = agent("file");
  ok(["init"]);
  const w = walletFile(a);
  agent("file");
  ok(["init"]);
  const other = walletFile({ home: process.env.SATO_AGENT_HOME });
  writeFileSync(join(a.home, "wallet.json"), JSON.stringify(other));
  const r = cli(["keys", "migrate", "--to", "keychain"], { env: { SATO_AGENT_HOME: a.home } });
  assert.notEqual(r.status, 0);
  assert.equal(walletFile(a).evm.address, other.evm.address, "left as found");
  assert.notEqual(w.evm.address, other.evm.address);
});

test("interrupted at every step, the keys are where wallet.json says, and the same command finishes", async () => {
  const { moveKeys } = await import("../src/wallet.js");
  const steps = { keychain: ["read", "stored", "verified", "switched"], file: ["read", "switched", "verified", "removed"] };
  for (const [to, points] of Object.entries(steps)) {
    for (const point of points) {
      const a = agent(to === "keychain" ? "file" : "keychain");
      ok(["init"]);
      const keys = await keysOf();
      assert.throws(() => moveKeys(to, { at: (s) => { if (s === point) throw new Error("cut off"); } }), /cut off/, `${to} ${point}`);
      assert.deepEqual(await keysOf(), keys, `${to}, stopped after ${point}`);
      const done = json(["keys", "migrate", "--to", to]);
      assert.equal(done.sato_agent.ok, true, `${to} ${point}: ${JSON.stringify(done)}`);
      assert.deepEqual(await keysOf(), keys);
      assert.equal(walletFile(a).key_store ?? "file", to);
      assert.equal(entries(a).length, to === "keychain" ? 1 : 0, `${to} ${point}: no copy is left behind`);
      assertNoLeak(a, keys, { skip: to === "file" ? ["wallet.json"] : [] });
    }
  }
});

test("a process killed in the middle of a move loses nothing", async () => {
  for (const [to, point] of [["keychain", "stored"], ["keychain", "switched"], ["file", "switched"]]) {
    const a = agent(to === "keychain" ? "file" : "keychain");
    ok(["init"]);
    const keys = await keysOf();
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `import { moveKeys } from ${JSON.stringify(WALLET_JS)}; moveKeys(${JSON.stringify(to)}, { at: (s) => { if (s === ${JSON.stringify(point)}) process.kill(process.pid, "SIGKILL"); } });`], { env: process.env, encoding: "utf8" });
    assert.equal(r.signal, "SIGKILL", r.stderr);
    assert.deepEqual(await keysOf(), keys, `${to}, killed after ${point}`);
    ok(["keys", "migrate", "--to", to]);
    assert.deepEqual(await keysOf(), keys);
    assert.equal(walletFile(a).key_store ?? "file", to);
  }
});

test("a temporary wallet file left by a cut-off write is removed once the move is done", () => {
  const a = agent("file");
  ok(["init"]);
  writeFileSync(join(a.home, "wallet.json.4242.tmp"), readFileSync(join(a.home, "wallet.json")));
  ok(["keys", "migrate", "--to", "keychain"]);
  assert.ok(!existsSync(join(a.home, "wallet.json.4242.tmp")));
});

test("a copied folder moving back to the file leaves the original's keychain entry", async () => {
  const a = agent("keychain");
  ok(["init"]);
  const copy = join(a.out, "copy");
  mkdirSync(copy, { mode: 0o700 });
  for (const f of readdirSync(a.home)) writeFileSync(join(copy, f), readFileSync(join(a.home, f)), { mode: 0o600 });
  const r = json(["keys", "migrate", "--to", "file"], { env: { SATO_AGENT_HOME: copy } });
  assert.equal(r.moved, true);
  assert.equal(r.old_copy_removed, false);
  assert.equal(entries(a).length, 1);
});

test("backup --to: a private file, no overwrite, not inside a git repository; restore --from reads it back", async () => {
  const a = agent("keychain");
  ok(["init"]);
  const keys = await keysOf();
  const w = walletFile(a);
  const file = join(a.out, "wallet-backup.txt");
  const said = ok(["backup", "--to", file]);
  assert.ok(said.includes(w.evm.address) && said.includes(w.solana.address) && said.includes("wallet-backup.txt"));
  assert.equal(mode(file), 0o600);
  assert.ok(readFileSync(file, "utf8").includes(keys.private_key), "the file holds the keys");
  const doc = json(["backup", "--to", join(a.out, "second.txt")]);
  assert.equal(doc.written, true);
  assert.equal(doc.keys_in_json, false);
  assert.equal(doc.evm_address, w.evm.address);
  const again = cli(["backup", "--to", file]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /never replaces a file/);

  const repo = join(a.out, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "deep"));
  symlinkSync(join(repo, "deep"), join(a.out, "link"));
  for (const inside of [join(repo, "b.txt"), join(repo, "deep", "b.txt"), join(a.out, "link", "b.txt")]) {
    const r = cli(["backup", "--to", inside]);
    assert.equal(r.status, 1, inside);
    assert.match(r.stderr, /inside the git repository/);
    assert.ok(!existsSync(inside));
  }
  assert.equal(cli(["backup", "--to", join(a.out, "none", "b.txt")]).status, 1);
  assert.equal(cli(["backup", "--to", ""]).status, 2);
  assert.equal(cli(["backup", "--to", file, "--reveal"]).status, 2);

  const ledger = readFileSync(join(a.home, "ledger.jsonl"), "utf8");
  assert.equal(ledger.match(/"backup_written"/g).length, 2);
  assert.ok(!ledger.includes("wallet-backup.txt"), "the ledger does not say where the file is");
  assert.match(ok(["status"]), /backup: +written to a file 2 times/);
  assert.equal(json(["status"]).backups.files.count, 2);
  assertNoLeak(a, keys);

  // The same wallet comes back from the file into a new folder on a computer that never had it.
  const user = mkdtempSync(join(ROOT, "user-"));
  const chain = mkdtempSync(join(ROOT, "chain-"));
  const elsewhere = join(mkdtempSync(join(ROOT, "home-")), "agent");
  const env = { HOME: user, FAKE_KEYCHAIN_DIR: chain, SATO_AGENT_HOME: elsewhere, SATO_AGENT_KEYSTORE: "file" };
  const restored = json(["restore", "--from", file], { env });
  assert.equal(restored.restored, true);
  const written = JSON.parse(readFileSync(join(elsewhere, "wallet.json"), "utf8"));
  assert.equal(written.evm.private_key, keys.private_key);
  assert.equal(written.solana.secret_key_b64, keys.secret_key_b64);
  const gone = cli(["restore", "--from", join(a.out, "nothing.txt")], { env });
  assert.match(gone.stderr, /could not be read \(ENOENT\). Nothing was restored/);
  for (const p of printed) assert.equal(leaks(p.text, keys), 0);
});

test("backup --reveal is only for a person at a terminal: not a pipe, not --json, not under mcp", async () => {
  const a = agent("file");
  ok(["init"]);
  const keys = await keysOf();
  for (const [args, env, observed] of [
    [["backup", "--reveal"], {}, "output is not a terminal"],
    [["backup", "--reveal"], { SATO_TEST_TTY: "1", SATO_AGENT_MCP: "1" }, "mcp"],
  ]) {
    const r = cli(args, { env });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /REFUSED backup_reveal_needs_terminal/);
    assert.ok(r.stderr.includes("terminal"), observed);
  }
  for (const env of [{}, { SATO_TEST_TTY: "1" }, { SATO_AGENT_MCP: "1" }]) {
    const r = cli(["backup", "--reveal", "--json"], { env });
    assert.equal(r.status, 3);
    assert.equal(JSON.parse(r.stdout).refused[0].rule, "backup_keys_not_in_json");
  }
  assert.doesNotMatch(readFileSync(join(a.home, "ledger.jsonl"), "utf8"), /backup_shown/);
  assertNoLeak(a, keys, { skip: ["wallet.json"] });

  // At a terminal the owner sees them, once per run, and the showing is recorded.
  const shown = spawnSync(process.execPath, ["--import", PRELOAD, BIN, "backup", "--reveal"], { env: { ...process.env, SATO_TEST_TTY: "1" }, encoding: "utf8" });
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes(keys.private_key));
  assert.match(readFileSync(join(a.home, "ledger.jsonl"), "utf8"), /backup_shown/);
});

test("MCP: no tool backs up, restores or moves keys, and a result can never hold a key", async () => {
  const a = agent("file");
  ok(["init"]);
  const keys = await keysOf();
  const { createInvoker } = await import("../src/mcp/invoke.js");
  const { TOOLS } = await import("../src/mcp/tools.js");
  for (const t of TOOLS) assert.ok(!["backup", "restore", "keys", "init"].includes(t.command?.[0]), t.name);

  // Even a tool row that asked for the keys would get a refusal: the server marks what it runs.
  const row = (command, options = {}) => ({ name: "x", command, options, timeoutMs: 20_000, inputSchema: { type: "object", properties: {}, required: [] } });
  const probe = join(a.out, "probe.mjs");
  writeFileSync(probe, `console.log(JSON.stringify({ sato_agent: { ok: true, command: "backup", result: "ok" }, mcp: process.env.SATO_AGENT_MCP ?? null }));`);
  const marked = await createInvoker({ tools: [row(["backup"])], entry: probe }).call("x", {});
  assert.equal(marked.mcp, "1");

  for (const command of [["backup"], ["backup", "--reveal"], ["status"], ["doctor"], ["address"]]) {
    const out = await createInvoker({ tools: [row(command)] }).call("x", {});
    assert.equal(leaks(JSON.stringify(out), keys), 0, command.join(" "));
    if (command.includes("--reveal")) assert.equal(out.sato_agent.ok, false);
    else assert.equal(out.sato_agent.ok, true, JSON.stringify(out));
  }
  assertNoLeak(a, keys, { skip: ["wallet.json"] });
});

test("Linux uses secret-tool, with the key on standard input", async () => {
  const a = agent("keychain");
  const linux = join(a.out, "linux.mjs");
  writeFileSync(linux, `Object.defineProperty(process, "platform", { value: "linux" });`);
  const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${linux}`, SATO_TEST_KEYCHAIN_TOOL: join(FAKE, "secret-tool") };
  ok(["init"], { env });
  assert.equal(walletFile(a).key_store, "keychain");
  assert.match(readFileSync(join(a.chain, "argv.log"), "utf8"), /secret-tool store --label sato-agent wallet service sato-agent account 0x/);
  const doc = json(["keys", "migrate", "--to", "file"], { env });
  assert.equal(doc.moved, true);
  const keys = await keysOf();
  ok(["keys", "migrate", "--to", "keychain"], { env });
  assert.equal(leaks(readFileSync(join(a.chain, "argv.log"), "utf8"), keys), 0);
  for (const p of printed) assert.equal(leaks(p.text, keys), 0);
});

test("a computer with no keychain tool uses the file, and doctor says so", async () => {
  const a = agent("");
  const windows = join(a.out, "windows.mjs");
  writeFileSync(windows, `Object.defineProperty(process, "platform", { value: "win32" });`);
  const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${windows}`, SATO_TEST_KEYCHAIN_TOOL: join(a.out, "none"), SATO_AGENT_KEYSTORE: "" };
  assert.match(json(["doctor"], { env }).key_store_note, /headless Linux and containers use the file/);
  ok(["init"], { env });
  assert.equal(walletFile(a).key_store, undefined);
  assert.match(ok(["doctor"], { env }), /headless Linux and containers use the file/);
});
