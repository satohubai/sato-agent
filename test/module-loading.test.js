// What a command loads and reads, recorded while it runs in its own process (test/stubs/record-run.mjs): never worked out from the
// source text. `help`, `version`, `price`, `research` and a command line that is refused at the door finish without the wallet, a signer, the
// ledger, an approval, the limits, or any code that swaps, sends or pays, and touch none of this agent's files (`help` looks up which
// modules the owner chose; test/modules.test.js has the runs with a choice).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = new URL("../", import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "sato-agent-load-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let runs = 0;

/** One run of the kit: what it printed, the kit files it loaded, the paths it touched in this agent's folder, the requests it made. */
export function recorded(args, { home = join(dir, `home-${runs}`), env = {}, input = "" } = {}) {
  const log = join(dir, `run-${runs++}.log`);
  const r = spawnSync(process.execPath, ["--import", new URL("./stubs/record-run.mjs", import.meta.url).href, fileURLToPath(new URL("bin/sato-agent.js", ROOT)), ...args], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: home, SATO_TEST_RUN_LOG: log, SATO_TEST_WATCH: home, ...env },
  });
  const lines = readFileSync(log, "utf8").split("\n");
  const of = (word) => lines.filter((l) => l.startsWith(`${word} `)).map((l) => l.slice(word.length + 1));
  return { ...r, home, loaded: [...new Set(of("load").filter((u) => u.startsWith(ROOT.href) && !u.includes("/node_modules/") && !u.includes("/test/")).map((u) => decodeURIComponent(u.slice(ROOT.href.length))))].sort(), files: of("file"), net: of("net"), sdk: of("load").some((u) => u.includes("/@modelcontextprotocol/")) };
}

/** The files that hold, use or guard the wallet's keys, what the agent spent, what the owner approved, or can move funds. */
const GUARDED = /^src\/(wallet|ledger|approvals|integrity|policy|settings|base|solana|rpc|purchase[^/]*|x402[^/]*|bitrefill|commerce|checkout|passport[^/]*|referral-names|reconcile|price)\.js$|^src\/(swap|bridge|send)\/|^src\/perps\/(hl|run|setup|signer|msgpack)\.js$|^src\/cli\/(owner|look|settings|trading|perps|payments|identity|sign|policy-text)\.js$/;

const ANSWER = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "nothing" }], structuredContent: {} } });
const LIGHT = [
  [["help"], 0],
  [["help", "--json"], 0],
  [[], 0],
  [["--version"], 0],
  [["-v", "--json"], 0],
  [["version"], 0],
  [["no-such-option", "--nope"], 2],
  [["swap", "extra", "words"], 2],
  [["price", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "5"], null],
  [["price"], 2],
  [["research", "market", "--json"], null],
  [["research", "chain", "base"], null],
  [["research", "token", "USDC"], null],
  [["research"], null],
];

test("the recorder sees what it has to see: `address` loads the wallet and its seal, and touches the folder", () => {
  const home = join(dir, "seen");
  assert.equal(recorded(["init"], { home }).status, 0);
  const r = recorded(["address"], { home });
  assert.equal(r.status, 0);
  assert.ok(r.loaded.includes("src/wallet.js") && r.loaded.includes("src/integrity.js"), r.loaded.join(" "));
  assert.ok(r.files.some((f) => f.includes("wallet.json")), r.files.join(" "));
  assert.ok(recorded(["price", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "5"], { home }).net.length > 0, "a request is recorded");
});

for (const [args, code] of LIGHT) {
  for (const answer of args[0] === "price" || args[0] === "research" ? ["", ANSWER] : [""]) {
    test(`\`${args.join(" ") || "(nothing typed)"}\`${answer ? " with an answer" : ""} loads no wallet, signer, ledger, approval or swap code, and ${args.length === 0 || args[0] === "help" ? "only looks up the chosen modules" : "touches no file of the agent"}`, () => {
      const r = recorded(args, { env: { SATO_TEST_FETCH_ANSWER: answer } });
      if (code !== null) assert.equal(r.status, code, r.stderr);
      assert.deepEqual(r.loaded.filter((f) => GUARDED.test(f)), []);
      // `help` looks up which modules the owner chose (src/grants.js) to list what this agent may run: three reads, and a look whether there is
      // a wallet file, which it does not open. Nothing else.
      const looksUp = ["readFileSync policy.json", "readFileSync integrity.json", "existsSync wallet.json", "readFileSync ledger.jsonl"].map((l) => l.replace(" ", ` ${r.home}/`));
      assert.deepEqual(r.files, args.length === 0 || args[0] === "help" ? looksUp : []);
      assert.equal(existsSync(r.home), false, "no folder made");
      if (!["price", "research"].includes(args[0])) assert.deepEqual(r.net, []);
    });
  }
}

test("a command loads its own file and no other command's", () => {
  const cli = (args) => recorded(args).loaded.filter((f) => /^src\/cli\/(?!io|usage|sign|policy-text)/.test(f));
  assert.deepEqual(cli(["help"]), ["src/cli/light.js"]);
  assert.deepEqual(cli(["doctor"]), ["src/cli/doctor.js"]);
  assert.deepEqual(cli(["swap"]), ["src/cli/trading.js"]);
  assert.deepEqual(cli(["perps"]), ["src/cli/perps.js"]);
  assert.deepEqual(cli(["pay"]), ["src/cli/payments.js"]);
  assert.deepEqual(cli(["register"]), ["src/cli/identity.js"]);
  assert.deepEqual(cli(["mcp"]), ["src/cli/mcp.js"]);
});

test("only `mcp` loads the MCP SDK, and it loads no wallet, signer, ledger or swap code of its own", () => {
  // One command for every file of commands, each run to its end or to its refusal.
  for (const args of [["help"], ["price"], ["research"], ["token"], ["check"], ["recommend"], ["doctor"], ["status"], ["policy", "show"], ["swap"], ["perps", "status"], ["pay"], ["settings", "show"], ["register"], ["mcp", "extra"]]) {
    const r = recorded(args);
    assert.ok(r.loaded.length > 0, args.join(" "));
    assert.equal(r.sdk, false, args.join(" "));
  }
  const r = recorded(["mcp"]); // a client that leaves without a word
  assert.deepEqual([r.status, r.stdout, r.sdk], [0, "", true], r.stderr);
  assert.deepEqual(r.loaded.filter((f) => GUARDED.test(f)), []);
  assert.deepEqual([r.files, r.net, existsSync(r.home)], [[], [], false]);
});
