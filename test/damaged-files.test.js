// A damaged private file (wallet.json, approvals.json, settings.json and the rest): a fixed sentence that names the file and says
// what to do, never what the JSON parser quoted from it, in text and in `--json`; and the file stays as it was, byte for byte.
// Offline; every "key" here is made up.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readJson } from "../src/store.js";
import { codeAsked } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const NO_NETWORK = new URL("./stubs/no-network.mjs", import.meta.url).href;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const SEND = ["send", "--chain", "base", "--to", DEAD, "--amount", "1", "--skip-check"];
const INVOICE = "00000000-aaaa-4bbb-8ccc-000000000000";
/** Made up, and never a valid key: what a damaged file could hold next to the place the parser stops at. */
const KEY = "b7c1d9e3f5a2468b0c1d9e3f5a7b246813579bdface02468ace13579bdf0c2e4";

const newDir = () => mkdtempSync(join(tmpdir(), "sato-agent-damaged-"));
const cli = (dir, args, input = "") => {
  const r = spawnSync(process.execPath, [`--import=${NO_NETWORK}`, BIN, ...args], { encoding: "utf8", input, env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_OPTIONS: process.env.NODE_OPTIONS, SATO_AGENT_HOME: dir, ...(args.includes("--reveal") ? { SATO_TEST_TTY: "1" } : {}) } });
  return { status: r.status, all: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
};
const ok = (r) => assert.equal(r.status, 0, r.stderr);

/** One bot with a wallet, limits, an address and a waiting approval: copied for each case. */
const seed = newDir();
ok(cli(seed, ["init"]));
ok(cli(seed, ["policy", "set", "--chains", "base", "--per-tx", "5", "--per-day", "50", "--approval", "ask"]));
ok(cli(seed, ["settings", "set", "--stdin"], JSON.stringify({ name: "Test Person", line1: "1 Test St", city: "Testville", state: "CA", postalCode: "90001", country: "US", email: "t@example.invalid" })));
assert.equal(cli(seed, SEND).status, 5);

const SHAPES = [`${KEY}`, `{"private_key": ${KEY}`, `{"evm":{"private_key":"0x${KEY}" ${KEY}}}`, `{"evm":{"private_key":"0x${KEY}`, `{"a":1}\n${KEY}`, ""];

function damaged(file, content) {
  const dir = newDir();
  cpSync(seed, dir, { recursive: true });
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
  return dir;
}

/** No run of 8 characters of the made-up key, and none of the parser's own words. */
function clean(r, label) {
  for (let i = 0; i + 8 <= KEY.length; i++) assert.ok(!r.all.toLowerCase().includes(KEY.slice(i, i + 8)), `${label}: part of the key was printed`);
  assert.doesNotMatch(r.all, /Unexpected|Expected |Unterminated|JSON at position|is not valid JSON|SyntaxError/, label);
}

test("the reader: a fixed sentence and nothing else, for every damaged shape", () => {
  const dir = newDir();
  for (const file of ["wallet.json", "approvals.json", "settings.json", "policy.json", "bitrefill-session.json", "any-other.json"]) {
    for (const shape of SHAPES) {
      const path = join(dir, file);
      writeFileSync(path, shape);
      assert.throws(
        () => readJson(path),
        (err) => {
          // Everything an error can carry, not only its message.
          const carried = [err.message, err.stack, String(err), JSON.stringify(err, Object.getOwnPropertyNames(err))].join("\n");
          assert.equal(err.cause, undefined);
          clean({ all: carried.replaceAll(/at .*/g, "") }, file);
          assert.ok(err.message.startsWith(`${path} could not be read as JSON, so it may be damaged. Keep the file exactly as it is: do not edit, replace or remove it.`), err.message);
          return true;
        },
      );
      assert.equal(readFileSync(path, "utf8"), shape);
    }
  }
  assert.equal(readJson(join(dir, "none.json")), null, "a missing file is still a missing file");
});

test("each file damaged, text and --json: the file is named, no part of the key is printed, and it stays byte for byte", () => {
  const cases = {
    "wallet.json": [["address"], ["init"], ["backup"], ["backup", "--reveal"], ["restore"], ["repair"], ["join"], SEND],
    "approvals.json": [SEND, [...SEND, "--approve", "aaaaaaaa"], ["join"], ["join", "--approve", "aaaaaaaa"]],
    "settings.json": [["settings", "show"], ["settings", "set", "--ship-name", "New Name"], ["settings", "set", "--ship-clear"], ["settings", "set", "--referrer", DEAD], ["status"], ["referral", "show"], ["join"]],
    "policy.json": [["address"], ["status"], ["policy", "show"], ["policy", "set", "--chains", "base", "--per-tx", "9", "--per-day", "90"], SEND],
    "integrity.json": [["address"], ["init"], ["status"], ["policy", "set", "--chains", "base", "--per-tx", "9", "--per-day", "90"], SEND],
    "perps.json": [["perps", "status"], ["perps", "enable", "--key-days", "30"], ["perps", "close", "--market", "BTC"], ["status"]],
    "bitrefill-session.json": [["status"], ["doctor"], ["history"]],
    [`giftcards/${INVOICE}.json`]: [["giftcard", "status", INVOICE], ["history"]],
  };
  // The sentence itself, where the command needs the file and nothing refuses first.
  const named = new Set(["wallet.json address", "wallet.json init", "wallet.json send", "approvals.json send", "approvals.json join", "settings.json settings", "settings.json status", "settings.json referral", "settings.json join", "policy.json address", "policy.json status", "policy.json policy show", `giftcards/${INVOICE}.json giftcard`]);
  const seen = new Set();
  for (const [file, commands] of Object.entries(cases)) {
    const content = `{"private_key": ${KEY}`;
    for (const args of commands) {
      const dir = damaged(file, content);
      const walletBefore = readFileSync(join(dir, "wallet.json"), "utf8");
      const text = cli(dir, args);
      const json = cli(dir, [...args, "--json"]);
      for (const [mode, r] of [["text", text], ["json", json]]) {
        const label = `${file}, ${args.slice(0, 2).join(" ")}, ${mode}`;
        clean(r, label);
        assert.equal(readFileSync(join(dir, file), "utf8"), content, `${label}: the file changed`);
        assert.equal(readFileSync(join(dir, "wallet.json"), "utf8"), walletBefore, `${label}: the wallet file changed`);
        for (const key of [`${file} ${args[0]}`, `${file} ${args[0]} ${args[1]}`]) {
          if (!named.has(key) || r.status === 0) continue;
          assert.equal(r.status, 1, label + r.all);
          assert.match(r.stderr, new RegExp(`${file.replace(/\W/g, ".")} could not be read as JSON, so it may be damaged\\. Keep the file exactly as it is`), label);
          seen.add(`${key} ${mode}`);
        }
      }
      if (json.status !== 0) assert.doesNotThrow(() => JSON.parse(json.stdout), `${file} ${args[0]}: one document`);
    }
  }
  assert.deepEqual([...named].flatMap((k) => [`${k} text`, `${k} json`]).filter((k) => !seen.has(k)), [], "each of these was reached");
});

test("what the sentence tells the owner to do is what the kit can do", () => {
  // The wallet: `restore` works in a new folder next to the damaged one, and never in the damaged folder.
  const shown = cli(seed, ["backup", "--reveal"]);
  ok(shown);
  const backup = shown.stdout.split("\n").filter((l) => /^(EVM|Solana) (address|private key)/.test(l)).join("\n");
  const content = `{"private_key": ${KEY}`;
  const dir = damaged("wallet.json", content);
  const said = cli(dir, ["address"]).stderr;
  assert.match(said, /only copy of this wallet's private keys.*Tell the owner.*`sato-agent restore` under a new NAME \(a new launcher and folder\)/s);
  assert.equal(cli(dir, ["restore"], backup).status, 1);
  assert.equal(readFileSync(join(dir, "wallet.json"), "utf8"), content);
  const fresh = join(newDir(), "new-bot");
  const back = cli(fresh, ["restore"], backup);
  ok(back);
  assert.equal(JSON.parse(cli(fresh, ["address", "--json"]).stdout).base, JSON.parse(cli(seed, ["address", "--json"]).stdout).base);

  // The limits: `repair` keeps the damaged file under another name and puts the recorded limits back.
  const p = damaged("policy.json", content);
  assert.match(cli(p, ["address"]).stderr, /Only the owner can ask for `sato-agent repair`, which keeps a copy of this file and puts back the limits from the last recorded change/);
  const fixed = cli(p, ["repair"]);
  ok(fixed);
  const copy = /policy\.json\.tampered-[\w-]+/.exec(fixed.stdout)[0];
  assert.equal(readFileSync(join(p, copy), "utf8"), content);
  assert.equal(JSON.parse(cli(p, ["policy", "show", "--json"]).stdout).policy?.max_usd_per_tx ?? JSON.parse(readFileSync(join(p, "policy.json"), "utf8")).max_usd_per_tx, 5);

  // The others: no command repairs them, and the sentence says so. It never suggests removing a file.
  for (const [file, args] of [["approvals.json", SEND], ["settings.json", ["settings", "show"]]]) assert.match(cli(damaged(file, content), args).stderr, /Tell the owner: no command of this kit repairs this file\./);
});

test("a damaged file is never read as a missing one: no new wallet, and no reset of limits, approvals, settings or the ledger", () => {
  const code = codeAsked(seed);
  for (const file of ["wallet.json", "approvals.json", "settings.json", "policy.json", "integrity.json"]) {
    for (const content of [`{"private_key": ${KEY}`, "", `${readFileSync(join(seed, file), "utf8").slice(0, -20)}`]) {
      const dir = damaged(file, content);
      const ledger = readFileSync(join(dir, "ledger.jsonl"), "utf8");
      for (const args of [["init"], ["restore"], ["policy", "set", "--chains", "base", "--per-tx", "9", "--per-day", "90"], SEND, [...SEND, "--approve", code], ["settings", "set", "--ship-name", "X Y"], ["join"], ["unpause"]]) {
        clean(cli(dir, args), `${file} ${args[0]}`);
        assert.equal(readFileSync(join(dir, file), "utf8"), content, `${file} changed by ${args.join(" ")}`);
      }
      assert.ok(readFileSync(join(dir, "ledger.jsonl"), "utf8").startsWith(ledger), "the ledger only ever grows");
      assert.ok(existsSync(join(dir, "wallet.json")));
    }
  }
});

test("a folder from before v0.6.0 with a damaged policy.json: the upgrade never quotes it and never replaces it", () => {
  const dir = newDir();
  const old = { schema: 1, chains: ["base"], max_usd_per_tx: 5, max_usd_per_day: 50, approval: "ask" };
  cpSync(join(seed, "wallet.json"), join(dir, "wallet.json"));
  const w = JSON.parse(readFileSync(join(dir, "wallet.json"), "utf8"));
  writeFileSync(join(dir, "wallet.json"), JSON.stringify({ ...w, version: 1 }));
  writeFileSync(join(dir, "ledger.jsonl"), `${JSON.stringify({ id: "1", ts: "2026-10-01T00:00:00.000Z", kind: "policy", status: "set", from: null, to: old })}\n`);
  const content = `{"max_usd_per_tx": ${KEY}`;
  writeFileSync(join(dir, "policy.json"), content);
  for (const args of [["address"], ["status"], SEND, ["join"], ["settings", "set", "--referrer", DEAD], ["policy", "set", "--chains", "base", "--per-tx", "1", "--per-day", "2"]]) {
    clean(cli(dir, args), args.join(" "));
    clean(cli(dir, [...args, "--json"]), args.join(" "));
    assert.equal(readFileSync(join(dir, "policy.json"), "utf8"), content, args.join(" "));
  }
});
