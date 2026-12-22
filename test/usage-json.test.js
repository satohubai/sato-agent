// A command typed wrong: exit 2 with and without --json, and with --json one object on stdout that says `ok: false` and why.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const NO_NETWORK = pathToFileURL(fileURLToPath(new URL("./stubs/no-network.mjs", import.meta.url))).href;
const home = mkdtempSync(join(tmpdir(), "sato-agent-usage-"));
after(() => rmSync(home, { recursive: true, force: true }));

const cli = (args) =>
  spawnSync(process.execPath, [`--import=${NO_NETWORK}`, BIN, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, HOME: home, SATO_AGENT_HOME: join(home, "agent"), SATO_AGENT_MCP_URL: "http://127.0.0.1:9/unreachable" },
  });

// [what, the command line, error.code, something the sentence says]
const CASES = [
  ["an unknown command", ["stake"], "unknown_command", /unknown command "stake"/],
  ["an unknown command with --dry-run", ["stake", "--dry-run"], "unknown_command", /Nothing was done/],
  ["an extra argument", ["policy", "set", "everything"], "extra_argument", /"everything" was not understood/],
  ["an extra argument to perps revoke", ["perps", "revoke", "now"], "extra_argument", /"now" was not understood/],
  ["a mistyped flag", ["balance", "--chian", "base"], "unknown_option", /Unknown option '--chian'/],
  ["a flag without its value", ["send", "--to"], "invalid_option_value", /--to/],
  ["a mangled --dry-run", ["perps", "close-all", "—dry-run"], "mistyped_flag", /looks like --dry-run/],
  ["--dry-run where there is none", ["perps", "open", "--market", "BTC", "--dry-run"], "unsupported_flag", /has no dry run/],
  ["--market on close-all", ["perps", "close-all", "--market", "BTC"], "unsupported_flag", /does not read --market/],
  ["a flag of another command", ["balance", "--collect"], "unsupported_flag", /is for `pay` only/],
  ["a Sato Hub data flag on another command", ["balance", "--limit", "5"], "unsupported_flag", /--limit is for/],
];

test("a Sato Hub data command typed wrong keeps its own `error`, in the same shape", () => {
  const r = cli(["search", "--json"]);
  assert.equal(r.status, 2, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.ok, false);
  assert.deepEqual(Object.keys(doc.error).sort(), ["code", "message"]);
  assert.equal(doc.error.code, "usage");
  assert.match(doc.error.message, /give something to search for/);
  assert.equal(doc.sato_agent.result, "usage_error");
  assert.equal(doc.sato_agent.exit_code, 2);
});

for (const [what, args, code, says] of CASES) {
  test(`${what}: exit 2 and a sentence without --json`, () => {
    const r = cli(args);
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^usage/);
    assert.match(r.stderr, says);
  });

  test(`${what}: exit 2 and one JSON object with --json`, () => {
    const r = cli([...args.filter((a) => a !== "--to"), "--json", ...(args.includes("--to") ? ["--to"] : [])]);
    assert.equal(r.status, 2, r.stderr);
    const doc = JSON.parse(r.stdout); // throws on anything but one document
    assert.equal(doc.ok, false);
    assert.equal(doc.error.code, code, doc.error.message);
    assert.match(doc.error.message, says);
    assert.match(doc.error.hint, /sato-agent help --json/);
    assert.deepEqual(Object.keys(doc.error).sort(), ["code", "hint", "message"]);
    // The document of every other command is still there, unchanged in shape.
    assert.equal(doc.sato_agent.ok, false);
    assert.equal(doc.sato_agent.exit_code, 2);
    assert.equal(doc.sato_agent.result, "usage_error");
    assert.equal(doc.sato_agent.error.code, "usage");
    assert.equal(doc.sato_agent.error.message, doc.error.message);
    assert.equal(doc.sato_agent.next.action, "fix_command");
  });
}

test("a key-shaped word typed as a command or an option is repeated on neither output", () => {
  const key = `0x${"4f".repeat(32)}`;
  for (const args of [[key], [`--${key}`], ["policy", "set", key]]) {
    for (const r of [cli(args), cli([...args, "--json"])]) {
      assert.equal(r.status, 2, r.stderr);
      assert.ok(!`${r.stdout}${r.stderr}`.includes(key.slice(2, 18)), `${args[0].slice(0, 6)}… was repeated`);
    }
  }
});

test("only a command typed wrong gets `ok` and `error` at the top: another failure and a success do not", () => {
  const ok = JSON.parse(cli(["help", "--json"]).stdout);
  assert.equal(ok.sato_agent.ok, true);
  assert.ok(!("ok" in ok) && !("error" in ok));
  const failed = cli(["address", "--json"]); // no wallet in this folder
  assert.notEqual(failed.status, 2);
  const doc = JSON.parse(failed.stdout);
  assert.ok(!("ok" in doc) && !("error" in doc), failed.stdout);
});
