// An agent upgraded to v0.8.0 is told once which limits it still has, each with the command that removes it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome, writeOldPolicy } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const SAID = /set up with an older version/;
const cli = (...args) => cliWith({}, ...args);
const cliWith = (env, ...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, ...env, SATO_AGENT_KEYSTORE: "file", SATO_AGENT_MCP_URL: "http://127.0.0.1:9/" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const shown = (dir) => fs.existsSync(join(dir, "limits-shown.json"));

test("the first command that acts is followed by each old limit and how to remove it, and the next one says nothing", async () => {
  const dir = freshHome();
  const { initWallet } = await import("../src/wallet.js");
  initWallet();
  writeOldPolicy({ max_usd_per_tx: 25, max_usd_per_day: 100, chains: ["base"], approval: "auto" });
  // A look, a dry run, a mistyped command and a refused one say nothing and write nothing.
  for (const args of [["policy", "show"], ["status"], ["policy", "set", "--per-tx", "30", "extra"], ["send", "--chain", "base", "--to", "0x000000000000000000000000000000000000dEaD", "--amount", "30", "--skip-check", "--dry-run"], ["send", "--chain", "base", "--to", "0x000000000000000000000000000000000000dEaD", "--amount", "30", "--skip-check"]]) {
    assert.doesNotMatch(cli(...args).err, SAID, args.join(" "));
    assert.ok(!shown(dir), args.join(" "));
  }
  const first = cli("policy", "set", "--trade-warnings", "auto", "--max-trades-per-day", "9");
  assert.equal(first.code, 0, first.err);
  assert.doesNotMatch(first.err, /max-trades-per-day/, "a limit set just now is not an old one");
  assert.match(first.err, SAID);
  for (const flag of ["per-tx none", "per-day none"]) assert.match(first.err, new RegExp(`policy set --${flag}`));
  assert.match(first.err, /25/);
  assert.match(first.err, /100/);
  assert.doesNotMatch(first.out, SAID);
  assert.ok(shown(dir));
  assert.doesNotMatch(cli("policy", "set", "--trade-warnings", "ask").err, SAID);
  // Every command it names works as printed.
  for (const [, command] of first.err.matchAll(/`sato-agent (policy set [^`]+)`/g)) assert.equal(cli(...command.split(" ")).code, 0, command);
});

test("limits set with this version are never called old ones, whichever comes first, the limits or the wallet", () => {
  for (const order of [["init", "policy"], ["policy", "init"]]) {
    freshHome();
    for (const step of order) {
      const r = step === "init" ? cli("init") : cli("policy", "set", "--per-tx", "25");
      assert.equal(r.code, 0, r.err);
      assert.doesNotMatch(r.err, SAID, `${order} ${step}`);
    }
    assert.doesNotMatch(cli("policy", "set", "--trade-warnings", "auto").err, SAID, String(order));
  }
});

test("a look at a new folder leaves no marker, and limits changed outside the kit are not repeated as the owner's", async () => {
  const empty = freshHome();
  cli("status");
  assert.ok(!shown(empty));

  const dir = freshHome();
  const { initWallet } = await import("../src/wallet.js");
  initWallet();
  writeOldPolicy({ max_usd_per_tx: 25, approval: "auto" });
  fs.writeFileSync(join(dir, "policy.json"), JSON.stringify({ max_usd_per_tx: 9999, approval: "auto" }));
  assert.doesNotMatch(cli("policy", "show").err, SAID);
  assert.ok(!shown(dir));
});

test("a run whose notes nobody reads (an MCP tool call, an automation) says and marks nothing: the next command a person sees does", async () => {
  for (const unseen of [{ SATO_AGENT_MCP: "1" }, { SATO_AGENT_UNSEEN: "1" }]) {
    const dir = freshHome();
    const { initWallet } = await import("../src/wallet.js");
    initWallet();
    writeOldPolicy({ max_usd_per_tx: 25, approval: "auto" });
    const quiet = cliWith(unseen, "policy", "set", "--trade-warnings", "auto");
    assert.equal(quiet.code, 0, quiet.err);
    assert.doesNotMatch(quiet.err, SAID);
    assert.ok(!shown(dir), JSON.stringify(unseen));
    assert.match(cli("policy", "set", "--trade-warnings", "ask").err, SAID);
    assert.ok(shown(dir));
  }
});

test("a command that saves limits and then stops marks the folder: they are not called old ones later", async () => {
  const dir = freshHome();
  const { initWallet } = await import("../src/wallet.js");
  initWallet();
  const r = cli("perps", "setup", "--perp-max-order", "100");
  assert.notEqual(r.code, 0);
  assert.ok(fs.existsSync(join(dir, "policy.json")), "the limit was saved");
  assert.ok(shown(dir));
  assert.doesNotMatch(cli("policy", "set", "--trade-warnings", "auto").err, SAID);
});

test("repair and restore mark nothing: limits they bring back may be old ones, and the next command names them", async () => {
  const { noCarriedLimits } = await import("../src/carried-limits.js");
  const dir = freshHome();
  fs.mkdirSync(dir, { recursive: true });
  for (const command of ["repair", "restore"]) noCarriedLimits({ command });
  noCarriedLimits({ command: "send", stopped: true });
  assert.ok(!shown(dir));
  noCarriedLimits({ command: "init" });
  assert.ok(shown(dir));
});
