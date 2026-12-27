// `--dry-run` through the real CLI. Up to v0.6.7 every command accepted the flag and most ignored it: `perps open --dry-run` placed a
// real order. Here: a command with no dry run refuses the flag (exit 2) before it reads, asks, writes or signs anything; the walk
// over every command in bin/sato-agent.js makes a new command fail until someone says which group it is in. Every spawned CLI
// runs with test/stubs/only-local.mjs, so nothing but a server on this computer can be reached.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { raisesTakeEffect } from "./helpers.js";
import { cliSource } from "./cli-source.js";

const dir = mkdtempSync(join(tmpdir(), "sato-agent-dry-run-"));
const LOG = join(dir, "requests.log");
const HL_STATE = join(dir, "hl.json");
writeFileSync(LOG, "");
writeFileSync(HL_STATE, JSON.stringify({ fee: 0, agents: [] }));
Object.assign(process.env, { SATO_AGENT_HOME: join(dir, "none"), SATO_TEST_FETCH_LOG: LOG, SATO_TEST_HL_STATE: HL_STATE, SATO_AGENT_HL_TESTNET: "1" });
await import("./stubs/only-local.mjs"); // this process too: the setup below never leaves it
const { initWallet } = await import("../src/wallet.js");
const { setPolicy } = await import("../src/policy.js");
const { NeedsApproval } = await import("../src/errors.js");
const { perpsEnable } = await import("../src/perps/setup.js");
const { COMMANDS, commandForm, formOf } = await import("../src/commands.js");
const { RESEARCH_TOPICS } = await import("../src/research/index.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const STUB = new URL("./stubs/only-local.mjs", import.meta.url).href;
const SRC = cliSource();
const TO = "0x1111111111111111111111111111111111111111";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WORD = /has no dry run/;

/** A stand-in Base node and Sato Hub check, on this computer. `methods` keeps every RPC method asked for. */
const methods = [];
let server;
let local;
before(async () => {
  const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const j = JSON.parse(raw || "{}");
      methods.push(j.method);
      const result = {
        "tools/call": { content: [{ type: "text", text: "Preflight address: go (mock evidence line)" }], structuredContent: { verdict: "go", rule: "A1", target: { kind: "address" }, checked_at: "2026-12-22T00:00:00Z" } },
        eth_chainId: "0x2105",
        eth_call: word(1),
        eth_getCode: "0x",
        eth_getBalance: "0x16345785d8a0000",
        eth_blockNumber: "0x64",
      }[j.method];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result === undefined ? { jsonrpc: "2.0", id: j.id, error: { code: -32601, message: `method ${j.method} not found` } } : { jsonrpc: "2.0", id: j.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  local = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server?.closeAllConnections?.();
  server?.close();
});

const run = (home, ...args) =>
  new Promise((resolve) => {
    const env = { ...process.env, HOME: dir, SATO_AGENT_HOME: home, SATO_AGENT_BASE_RPC: local, SATO_AGENT_SOLANA_RPC: local, SATO_AGENT_MCP_URL: `${local}/api/mcp` };
    const p = spawn(process.execPath, ["--import", STUB, BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
const requests = () => readFileSync(LOG, "utf8").split("\n").filter(Boolean);
/** Every file of a folder, with its content's hash and its times: equal before and after means nothing was written. */
const files = (home) =>
  existsSync(home)
    ? readdirSync(home, { recursive: true })
        .sort()
        .map((f) => [f, statSync(join(home, f))])
        .map(([f, s]) => `${f} ${s.mtimeMs} ${s.isFile() ? createHash("sha256").update(readFileSync(join(home, f))).digest("hex") : "dir"}`)
    : "no folder";

/** With --json a refused command line is the one usage-error document. What is wrong with this one; "" when nothing is. */
const refusalDocument = (r) => {
  try {
    const m = JSON.parse(r.stdout).sato_agent;
    const right = m.result === "usage_error" && m.exit_code === 2 && m.error.code === "usage" && r.stderr === `usage: ${m.error.message}\n` && m.next.action === "fix_command";
    return right ? "" : r.stdout;
  } catch {
    return `not one document: ${r.stdout}`;
  }
};

/** A folder ready to trade perps on (stubbed) testnet: limits in force, the three owner steps done, a trading key. */
async function tradingHome(approval) {
  const home = mkdtempSync(join(dir, `perps-${approval}-`));
  process.env.SATO_AGENT_HOME = home;
  writeFileSync(HL_STATE, JSON.stringify({ fee: 0, agents: [] }));
  initWallet();
  setPolicy({ chains: "base", perTx: "10", perDay: "20", approval, swapSlippageBps: "100" });
  setPolicy({ perps: "on", perpMarkets: "BTC", perpMaxOrder: "100", perpMaxDay: "300", perpMaxLeverage: "3", perpMaxOrdersPerDay: "10" });
  for (let approve = null, i = 0; i < 6; i++) {
    try {
      await perpsEnable({ network: "testnet", keyDays: "30", approve });
      break;
    } catch (e) {
      if (!(e instanceof NeedsApproval)) throw e;
      approve = e.approval.code;
    }
  }
  raisesTakeEffect();
  return home;
}

const OPEN = ["perps", "open", "--market", "BTC", "--side", "buy", "--size", "0.001", "--leverage", "2"];
const CLOSE = ["perps", "close", "--market", "BTC"];

for (const approval of ["auto", "ask"]) {
  test(`perps with --dry-run, approval "${approval}": exit 2, no request, no file changed, and the words say why`, async () => {
    const home = await tradingHome(approval);
    // The folder really can trade: read-only commands see the position, so a refusal below is the flag's and nothing else's.
    const seen = await run(home, "perps", "positions", "--json");
    assert.equal(seen.status, 0, seen.stderr);
    assert.equal(JSON.parse(seen.stdout).positions.length, 1);
    const acted = []; // every command is tried before the test fails, so a failure shows all that acted, and what each one sent
    const said = [];
    for (const args of [["perps", "close-all"], ["perps", "enable", "--key-days", "30"], ["perps", "revoke"]]) {
      for (const json of [[], ["--json"]]) {
        const what = [...args, "--dry-run", ...json].join(" ");
        writeFileSync(LOG, "");
        const was = files(home);
        const r = await run(home, ...args, "--dry-run", ...json);
        const wrote = JSON.stringify(files(home)) !== JSON.stringify(was);
        const doc = json.length ? refusalDocument(r) : r.stdout;
        if (r.status !== 2 || requests().length || wrote || doc) acted.push({ what, exit: r.status, wrote, requests: requests().map((l) => l.split("?")[0]) });
        said.push([args, r.stderr]);
      }
    }
    assert.deepEqual(acted, []);
    for (const [args, stderr] of said) {
      assert.match(stderr, new RegExp(`^usage: \`sato-agent ${args[0]} ${args[1]}\` has no dry run\\. Nothing was done`));
      assert.match(stderr, /`perps status`, `perps positions` and `perps orders`/);
    }
    assert.match((await run(home, "perps", "close-all", "--dry-run")).stderr, /Without --dry-run it sends real orders/);
  });

  test(`perps open and close with --dry-run, approval "${approval}": the order is shown, nothing is sent, no file changes`, async () => {
    const home = await tradingHome(approval);
    const was = files(home);
    for (const args of [OPEN, CLOSE]) {
      writeFileSync(LOG, "");
      const r = await run(home, ...args, "--dry-run", "--json");
      assert.equal(r.status, 0, r.stderr);
      const d = JSON.parse(r.stdout);
      assert.deepEqual([d.dry_run, d.signed, d.sent], [true, false, false], args.join(" "));
      assert.deepEqual(requests().filter((l) => l.includes("/exchange") || l.includes("/api/route")), [], args.join(" "));
      assert.deepEqual(files(home), was, args.join(" "));
      if (args === OPEN) {
        assert.equal(d.size, "0.001");
        assert.ok(d.notional_usd > 0 && d.builder_fee_usd_estimate > 0 && Number(d.limit_px) > 0);
        assert.equal(d.counts_against.orders_last_24h_with_this, d.counts_against.orders_last_24h + 1);
      } else {
        assert.deepEqual(d.would_close.map((c) => [c.market, c.reduce_only]), [["BTC", true]]);
      }
      const text = await run(home, ...args, "--dry-run");
      assert.equal(text.status, 0, text.stderr);
      assert.match(text.stdout, /DRY RUN[\s\S]*Nothing was signed, sent or saved\./);
    }
  });
}

test("with a ledger that cannot be read: the looks that fail are the ones src/commands.js lists, and what it names in their place works", async () => {
  const { READS_LEDGER, findCommand } = await import("../src/commands.js");
  const home = await tradingHome("auto");
  const looks = [...new Set(COMMANDS.flatMap((c) => [c.verify, c.unread, c.saved]).filter(Boolean).map((a) => a.join(" ")))];
  const failing = async () => {
    const failed = [];
    for (const look of looks) if ((await run(home, ...look.split(" "))).status !== 0) failed.push(findCommand(look.split(" ")).name);
    return failed;
  };
  const signsItsRequest = ["passport pending"]; // needs a passport and Sato Hub even with a good ledger
  assert.deepEqual((await failing()).filter((n) => !signsItsRequest.includes(n)), [], "with the ledger there");
  rmSync(join(home, "ledger.jsonl"));
  mkdirSync(join(home, "ledger.jsonl"));
  assert.deepEqual((await failing()).sort(), [...READS_LEDGER].sort());
});

test("no spelling of the flag gets past the refusal", async () => {
  const home = await tradingHome("auto");
  const ALL = ["perps", "close-all"]; // a command that acts and has no dry run
  const forms = [
    ["--dry-run", ...ALL], // before the command
    [...ALL, "--dry-run", "--dry-run"], // twice
    [...ALL, "--dry-run=false"],
    [...ALL, "--dry-run=true"],
    [...ALL, "--dry-run", "--dry-run=false"],
    [...ALL, "--no-dry-run"],
    [...ALL, "--dry-run", "false"],
    [...ALL, "--", "--dry-run"], // after `--` everything is a plain word, not a flag
    [...ALL, "—dry-run"], // a chat app turned the two dashes into one long one
    [...ALL, "––dry-run"],
    [...ALL, "dry-run"],
    [...ALL, "--approve", "--dry-run"],
    // perps close has a dry run: a flag that was not read as one still sends nothing.
    [...CLOSE, "--dry-run=false"],
    [...CLOSE, "—dry-run"],
    [...CLOSE, "dry-run"],
  ];
  for (const args of forms) {
    writeFileSync(LOG, "");
    const was = files(home);
    const r = await run(home, ...args);
    assert.deepEqual(requests(), [], args.join(" "));
    assert.deepEqual(files(home), was, args.join(" "));
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
  }
  // The same for a command that has a dry run: a flag that was not read as one never turns into a real spend.
  for (const word of [["--", "--dry-run"], ["—dry-run"], ["--dry-run=false"]]) {
    writeFileSync(LOG, "");
    const r = await run(home, "send", "--chain", "base", "--to", TO, "--amount", "1", ...word);
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual(requests(), [], word.join(" "));
  }
});

// The commands that act, each as a line that runs for real when nothing stops it (the limits are set, approval is "auto").
const ACTS = {
  send: ["send", "--chain", "base", "--to", TO, "--amount", "1"],
  swap: ["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "1"],
  pay: ["pay", "https://shop.example/dry-run", "--chain", "base"], // the words in a link are the link's own
  register: ["register", "--chain", "base", "--name", "x", "--description", "y"],
  "perps open": OPEN,
  "perps close": CLOSE,
  "perps close-all": ["perps", "close-all"],
};
/** Run each line: what did anything but refuse (exit 2, no request, no file changed, no output). All are tried before the test fails. */
async function notRefused(home, lines, say) {
  const wrong = [];
  for (const args of lines) {
    writeFileSync(LOG, "");
    const was = files(home);
    const r = await run(home, ...args);
    const wrote = JSON.stringify(files(home)) !== JSON.stringify(was);
    if (r.status !== 2 || r.stdout || requests().length || wrote || !say.test(r.stderr)) wrong.push({ what: args.join(" "), exit: r.status, wrote, requests: requests().map((l) => l.split("?")[0]), said: r.stderr.slice(0, 160) });
  }
  return wrong;
}

test("a mangled --dry-run stops every command that acts: as words of its own, or swallowed as an option's value", async () => {
  const home = await tradingHome("auto");
  const forms = [["dry", "run"], ["—dry", "run"], ["[--dry-run]"], ["—dry-run."], ["“--dry-run”"], ["--approve", "—dry-run"], ["--approve", "[--dry-run]"], ["--approve", "1a2b3c4d —dry-run"], ["--approve=—dry-run", "--approve", "1a2b3c4d"]];
  const lines = Object.values(ACTS).flatMap((a) => forms.map((f) => [...a, ...f]));
  assert.deepEqual(await notRefused(home, lines, /Nothing was done[\s\S]*dry-run unless the owner says yes to the real action\.\n$/), []);
  // An option the command does not read swallows it just as well, and it can come before the link or inside its quotes.
  const more = [["perps", "close-all", "--chain", "—dry-run"], ["perps", "close-all", "--market", "—dry-run"], ["pay", "—dry-run", "https://shop.example/x", "--chain", "base"], ["pay", "https://shop.example/x —dry-run", "--chain", "base"], [...ACTS.register.slice(0, -1), "—dry-run"]];
  assert.deepEqual(await notRefused(home, more, /Nothing was done/), []);
});

test("a leftover word stops the command and is named; an option typed with a long dash is one", async () => {
  const home = await tradingHome("auto");
  const please = Object.values(ACTS).map((a) => [...a, "please"]);
  assert.deepEqual(await notRefused(home, please, /^usage: "please" was not understood\. Nothing was done/), []);
  const dash = [CLOSE, ["perps", "close-all"], OPEN].map((a) => [...a, "—slippage-bps", "10"]);
  assert.deepEqual(await notRefused(home, dash, /^usage: "—slippage-bps" was not understood\. Nothing was done/), []);
  const looks = ["status", "orders", "positions"].map((sub) => ["perps", sub, "BTC"]);
  assert.deepEqual(await notRefused(home, looks, /^usage: "BTC" was not understood/), []);
  // With the flag itself given too: a word nobody read never rides along.
  assert.deepEqual(await notRefused(home, [[...ACTS.send, "--dry-run", "please"]], /^usage: "please" was not understood/), []);
});

test("every command that acts refuses an extra word: with the limits set, and in an empty folder", async () => {
  const home = await tradingHome("auto");
  const args = {
    send: ACTS.send.slice(1),
    swap: ACTS.swap.slice(1),
    pay: ["https://shop.example/x"],
    buy: ["https://shop.example/x"],
    bridge: ["--chain", "base", "--to-chain", "arbitrum", "--asset", "USDC", "--amount", "5"],
    checkout: ["--to", TO, "--amount", "1", "--chain", "base"],
    order: ["B0EXAMPLE1"],
    "giftcard buy": ["amazon_com-usa", "--value", "5"],
    "perps open": OPEN.slice(2),
    "perps close": CLOSE.slice(2),
    "passport set-wallet": ["--agent-id", "1"],
    "exchange order": ["BTC-USD", "buy", "--limit", "1", "--size", "1"],
    "auto add": ["recurring", "--do", "status", "--schedule", "every 1d"],
    "auto run-due": [],
    ...REFUSES,
  };
  for (const name of HONOURS) assert.ok(args[name], `${name}: give it a line here`);
  const lines = Object.entries(args).map(([name, a]) => [...name.split(" "), ...a, "please"]);
  assert.deepEqual(await notRefused(home, lines, /^usage/), []);
  assert.deepEqual(await notRefused(join(dir, "never-made"), lines, /^usage/), []);
});

test("with --json a refused command line is one usage-error document: exit 2, nothing read, asked or written, and nothing key-shaped in it", async () => {
  const home = await tradingHome("auto");
  const key = "ab".repeat(32);
  const wrong = [];
  for (const args of [["perps", "close-all", "--dry-run"], [...CLOSE, "—dry-run"],[...ACTS.send, "please"], ["init", "--import", "Elm"], ["restore", key], ["pay", "https://shop.example/x", key], ["perps", "close-all", "--market", "BTC"], [key, "--dry-run"], ["stake", "--dry-run"]]) {
    for (const h of [home, join(dir, "never-made")]) {
      writeFileSync(LOG, "");
      const was = files(h);
      const r = await run(h, ...args, "--json");
      if (r.status !== 2 || refusalDocument(r) || /Elm|abab/.test(r.stdout + r.stderr) || requests().length || JSON.stringify(files(h)) !== JSON.stringify(was)) wrong.push([args.join(" "), r.status, r.stdout, r.stderr]);
    }
  }
  assert.deepEqual(wrong, []);
  // The next step never leads to the same command without the flag.
  const { next } = JSON.parse((await run(home, "perps", "close-all", "--dry-run", "--json")).stdout).sato_agent;
  assert.match(next.message, /do not run it without --dry-run unless the owner says yes/i);
});

test("perps close-all with --market is refused: it closes every position and never reads one", async () => {
  const home = await tradingHome("auto");
  const lines = [["perps", "close-all", "--market", "BTC"], ["perps", "close-all", "--market=BTC", "--slippage-bps", "10"]];
  assert.deepEqual(await notRefused(home, lines, /^usage: `sato-agent perps close-all` closes every position and does not read --market\. Nothing was done.*`perps close --market <market>`.*unless the owner says yes to closing every position\.\n$/), []);
});

test("an extra word that could be part of an address or a key is not repeated", async () => {
  const key = `0x${"ab".repeat(32)}`;
  for (const args of [["settings", "set", "--ship-line1", "12", "Elm", "Street"], ["restore", "Elm"], ["init", "--import", "Elm"], ["restore", key], ["pay", "https://shop.example/x", key], ["send", key]]) {
    const r = await run(join(dir, "never-made"), ...args);
    assert.equal(r.status, 2, args[0]);
    assert.match(r.stderr, /^usage: An extra word \(not shown/, args[0]);
    assert.doesNotMatch(r.stderr, /Elm|abab/);
  }
  // Nor is a command's own name, when a key was typed where the command goes, or a flag that carries one.
  const b58 = "4NwMZ3kBq9dXe7VvLr2sTtYhGgPpCcRrJjWwKkMmNnQq5678abcdEFGH";
  for (const args of [[key], [key, "--dry-run"], [b58], [b58, "--dry-run"], [`0x${"ab".repeat(20)}`], ["perps", key], ["perps", key, "--dry-run"], [...CLOSE, `dry-run=${"ab".repeat(20)}`]]) {
    const r = await run(join(dir, "never-made"), ...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.doesNotMatch(r.stdout + r.stderr, /abab|4NwM/, args.join(" "));
  }
  assert.match((await run(join(dir, "never-made"), "stake")).stderr, /unknown command "stake"/);
});

test("every refusal fits the length it is cut to, and ends with not running the command for real", async () => {
  const { commandLineRefusal } = await import("../src/dry-run.js");
  for (const name of [...HONOURS, ...Object.keys(REFUSES)]) {
    const words = name.split(" ").filter((w) => !w.startsWith("--"));
    const flags = { reveal: name.includes("--reveal"), ...(name.includes("--to") ? { to: "backup-copy.txt" } : {}) };
    const said = [["x.".repeat(150)], ["—dry-run"], [`${"[".repeat(30)}dry-run`], ["x", "dry", "run"]].map((w) => commandLineRefusal([...words, ...w], flags));
    if (!HONOURS.includes(name)) said.push(commandLineRefusal(words, { ...flags, "dry-run": true }));
    for (const text of said.filter(Boolean)) {
      assert.ok(text.length <= 500, `${name}: ${text.length} characters`);
      assert.match(text, /unless the owner says yes to (?:the real action|that)\.$/, name);
    }
  }
  assert.match(commandLineRefusal(["perps", "revoke"], { "dry-run": true }), /it revokes for real, at once, and asks for no code\./);
  assert.match(commandLineRefusal(["perps", "enable"], { "dry-run": true }), /it acts for real/);
});

test("a link, a description or a header that only mentions a dry run is left alone", async () => {
  const { commandLineRefusal } = await import("../src/dry-run.js");
  const opt = (name, value) => [{ kind: "option", name, value }];
  assert.equal(commandLineRefusal(["pay", "https://shop.example/dry-run?dry_run=1"], {}), null);
  assert.equal(commandLineRefusal(["register"], {}, opt("description", "Dry run helper: shows a trade first")), null);
  assert.equal(commandLineRefusal(["pay", "https://shop.example/x"], {}, opt("header", "dry-run: 1")), null);
  assert.equal(commandLineRefusal(["settings", "set"], {}, opt("ship-city", "Dry Run")), null, "a town in Pennsylvania");
  assert.equal(commandLineRefusal(["register"], {}, opt("name", "dry-run")), null, "an agent may have that name: the flag keeps a dash in front");
  for (const text of ["Adds —dry-run to every command it shows you first", "Shows the plan first - dry run", "The --dry-run bot", "A pre-dry-run", "Rehearsal—dry run"]) assert.equal(commandLineRefusal(["register"], {}, opt("description", text)), null, text);
  for (const text of ['{"cmd":"tool --dry-run"}', '{"note":"—dry-run"}']) assert.equal(commandLineRefusal(["pay", "https://shop.example/x"], {}, opt("data", text)), null, text);
  assert.equal(commandLineRefusal(["swap"], {}, opt("to", "https://shop.example/dry-run")), null);
  assert.equal(commandLineRefusal(["send"], { "dry-run": true }, opt("approve", "1a2b3c4d")), null);
  // A very long value is not worked on for minutes.
  const at = Date.now();
  for (const name of ["to", "data"]) for (const run of [" -", " ", "-", " dry"]) assert.equal(commandLineRefusal(["send"], {}, opt(name, `x${run.repeat(100_000)}`)), null);
  assert.ok(Date.now() - at < 2000);
});

test("a dashed flag at the end of a quoted text stops the command: it was meant as the flag", async () => {
  const home = await tradingHome("auto");
  const pay = ["pay", "https://shop.example/x", "--chain", "base"];
  const lines = [
    ["register", "--chain", "base", "--description", "y", "--name", "My agent —dry-run"],
    ["register", "--chain", "base", "--name", "x", "--description", "my bot --dry-run"],
    ["register", "--chain", "base", "--name", "x", "--description", `${"A long description of what it does. ".repeat(5)}–dry-run.`],
    [...pay, "--method", "POST", "--data", '{"q":1} —dry-run'],
    [...pay, "--header", "x-note: hello —dry run"],
    ["settings", "set", "--ship-city", "Austin —dry-run"],
  ];
  assert.deepEqual(await notRefused(home, lines, /^usage: "—?[-–]*dry[ -]run\.?" .*Nothing was done[\s\S]*dry-run unless the owner says yes to the real action\.\n$/), []);
});

// Which group every command is in. A command missing here, or one the CLI accepts the flag on against this table, fails below.
// That a dry run signs and pays nothing is held, command by command, by: send-asset-cli (send), x402-terms and owner-controls (pay),
// token-cli and swap-run (swap), bridge-run (bridge), checkout and the last tests here (checkout, buy), order-cli (order),
// rc2 (giftcard buy) and passport-onchain (passport set-wallet).
// `exchange order` is held by test/exchange.test.js.
const HONOURS = ["send", "pay", "swap", "bridge", "buy", "checkout", "order", "giftcard buy", "perps open", "perps close", "passport set-wallet", "exchange order", "auto add", "auto run-due"];
const READS = {
  "practice status": [],
  "exchange status": [],
  "exchange balances": [],
  "exchange products": [],
  "exchange quote": ["BTC-USD", "buy", "--quote-size", "10"],
  "exchange orders": [],
  "exchange order-status": ["nope"],
  "sell offer": ["--price", "0.01", "--chain", "base"],
  "sell status": [],
  job: ["none"],
  jobs: [],
  holds: [],
  "authority shadow-report": [],
  help: [],
  version: [],
  "wallet list": [],
  address: [],
  balance: [],
  policy: [],
  "policy show": [],
  price: ["--from", "USDC", "--to", "ETH", "--amount", "1"],
  token: ["PEPE", "--chain", "base"],
  check: ["npx left-pad"],
  recommend: ["a trading agent"],
  search: ["wallet"],
  resource: ["a-slug"],
  skills: ["wallet"],
  preflight: ["https://github.com/a/b"],
  "install-steps": ["a-slug"],
  plan: ["a trading agent"],
  agents: ["trading"],
  changes: ["--no-save"],
  "find-service": ["price data"],
  add: ["a wallet"],
  "ext list": [],
  "ext show": ["nope"],
  "research market": [],
  "research token": [`0x${"00".repeat(18)}dead`],
  "research economy": ["--venue", "x402"],
  "research trend": ["--venue", "erc8004", "--stage", "registered", "--chain", "Base"],
  "research chain": ["base"],
  "research contracts": ["base"],
  "research number": ["a-slug"],
  "research compare": ["--venue", "x402", "--stage", "answers_402", "--chains", "Base,Solana"],
  history: [],
  proof: [],
  status: [],
  overview: [],
  report: [],
  chains: [],
  fund: [],
  "notify status": [],
  "notify log": [],
  settings: [],
  "settings show": [],
  doctor: [],
  "passport status": [],
  "referral show": [],
  "referral share-text": [],
  "giftcard search": ["amazon"],
  "giftcard detail": ["amazon_com-usa"],
  "giftcard status": ["0d3adb33f"],
  orders: [],
  "order --available": [],
  "bridge status": [],
  "sign pending": [],
  "perps status": [],
  "perps orders": [],
  "perps positions": [],
  "auto list": [],
  "auto show": ["r00000001"],
  "auto next": [],
  "auto runs": [],
  backup: [],
};
const REFUSES = {
  "practice start": [],
  "practice reset": [],
  "practice stop": [],
  "exchange cancel": ["--all"],
  "exchange reconcile": [],
  "exchange enable": ["--per-order", "5", "--per-day", "10"],
  "exchange limits": ["--per-order", "1"],
  "exchange disable": [],
  "sell serve": ["--price", "0.01", "--chain", "base", "--file", "sold.txt"],
  "sell resolve": ["no-such-sale"], // it can write to the seller's ledger
  "holds clear": ["none"],
  "sign release": ["none"],
  init: [],
  "wallet use": ["local", "evm"],
  "wallet pair": ["evm"],
  "wallet unpair": [],
  "init --import": [],
  restore: ["--stdin"],
  "backup --reveal": [],
  "backup --to": ["backup-copy.txt"],
  "keys migrate": ["--to", "keychain"],
  repair: [],
  mcp: [], // it takes no option but --read-only: an MCP host starts it
  "mcp actions": ["on"],
  create: ["an agent"],
  "ext add": ["x", "--command", "/bin/sh"],
  "ext call": ["nope", "a-tool", "{}"],
  "ext review": ["nope"],
  "ext enable": ["nope"],
  "ext disable": ["nope"],
  "ext remove": ["nope"],
  reconcile: [], // signs nothing, but what it writes in the ledger can take a spend out of the 24-hour total
  unpause: [],
  "notify set": ["telegram", "--chat-id", "1"],
  "notify remove": ["webhook"],
  "notify events": [],
  "notify test": ["webhook"],
  "notify flush": [],
  stop: [],
  resume: [],
  "policy set": ["--per-tx", "1"],
  "policy cancel": [],
  "settings set": ["--referrer", "none"],
  register: ["--chain", "base", "--name", "x", "--description", "y"],
  join: ["--name", "x"],
  "passport pending": ["--passport", "sato:agt:abcdefghjkmn"], // reads, but signs its request with the wallet
  "passport keep": ["--passport", "sato:agt:abcdefghjkmn"],
  "passport cancel-claim": ["--passport", "sato:agt:abcdefghjkmn"],
  "passport issue-claim": ["--passport", "sato:agt:abcdefghjkmn"],
  "passport prove": ["--passport", "sato:agt:abcdefghjkmn"],
  "referral create": ["--chain", "base"],
  "referral set-payout": [TO],
  "referral offer": ["--when", "setup"],
  "referral decline": [],
  "perps setup": ["--key-days", "30"],
  "perps enable": ["--key-days", "30"],
  "perps revoke": [],
  "perps close-all": [],
  "auto pause": ["r00000001"],
  "auto resume": ["r00000001"],
  "auto set": ["r00000001", "--max-runs", "1"],
  "auto remove": ["r00000001"],
  "auto daemon": [],
};

/** Every command and subcommand bin/sato-agent.js has a branch for, read from its source; a group's bare name is left out unless it runs. */
function commandsInSource() {
  const from = SRC.indexOf("async function main(");
  const main = SRC.slice(from, SRC.indexOf("\n}\n", from)); // main alone: the error handling after it reads the flag for every command
  const found = new Map();
  for (const block of main.split(/^ {4}case "/m).slice(1)) {
    const cmd = block.slice(0, block.indexOf('"'));
    const subs = new Set([...block.matchAll(/\b(?:sub|rest\[0\]) [!=]== "([a-z-]+)"/g)].map((m) => m[1]));
    if (cmd === "research") RESEARCH_TOPICS.forEach((t) => subs.add(t)); // its topics are in src/research/index.js, not in the branch
    if (!subs.size || ["policy", "settings", "bridge", "holds", "mcp"].includes(cmd)) found.set(cmd, block);
    for (const s of subs) found.set(`${cmd} ${s}`, block);
  }
  return found;
}

test("every command the kit has is in exactly one group, and only the allowed ones read the flag", () => {
  const forms = ["order --available", "backup --reveal", "backup --to", "init --import"]; // forms of a command that behave differently by a flag
  const listed = [...HONOURS, ...Object.keys(READS), ...Object.keys(REFUSES)];
  assert.equal(new Set(listed).size, listed.length, "no command in two groups");
  assert.deepEqual([...commandsInSource().keys(), ...forms].sort(), [...listed].sort(), "a new command: put it in a group here and give its row in src/commands.js a `dry` value");
  // The code of a command that honours the flag names it; `buy` hands over to checkout, order or pay, which do.
  for (const [name, block] of commandsInSource()) {
    const cmd = name.split(" ")[0];
    assert.equal(block.includes('flags["dry-run"]'), cmd !== "buy" && HONOURS.some((h) => h.split(" ")[0] === cmd), name);
  }
});

test("src/commands.js is the one list: every row says how a dry run is handled and how many words are read, and it agrees with the groups here", () => {
  const rows = COMMANDS.flatMap((c) => [c, ...Object.entries(c.forms ?? {}).map(([flag, f]) => ({ ...f, name: `${c.name} --${flag}` }))]);
  for (const { name, dry, words } of rows) {
    assert.ok(["honoured", "same", "refused"].includes(dry), `${name}: say how --dry-run is handled (\`dry\` in src/commands.js), after reading its code up to where it signs`);
    assert.ok(words === null || Number.isInteger(words), `${name}: say how many words it reads (\`words\`), null for any number`);
    if (dry !== "same") assert.notEqual(words, null, `${name}: a command that acts never ignores a word`);
  }
  const names = (dry) => rows.filter((r) => r.dry === dry).map((r) => r.name).sort();
  assert.deepEqual(names("honoured"), [...HONOURS].sort());
  assert.deepEqual(names("refused"), Object.keys(REFUSES).sort());
  assert.deepEqual(names("same"), Object.keys(READS).filter((n) => !["policy", "settings"].includes(n)).sort()); // the bare words stand for `show`
  // A row someone forgot to finish refuses.
  assert.equal(commandForm(["perps", "close-all"]).dry, "refused");
  assert.equal(formOf({ name: "stake" }, ["stake"]).dry, "refused");
  assert.equal(formOf({ name: "stake", forms: { all: {} }, dry: "honoured", words: 0 }, ["stake"], { all: true }).dry, "refused");
});

test("every command that signs, spends, saves or registers and has no dry run refuses the flag, with nothing asked or written", async () => {
  const home = await tradingHome("auto");
  const empty = join(dir, "never-made");
  const wrong = [];
  for (const [name, args] of Object.entries(REFUSES)) {
    for (const h of [home, empty]) {
      writeFileSync(LOG, "");
      const was = files(h);
      const r = await run(h, ...name.split(" "), ...args, "--dry-run");
      if (r.status !== 2 || !WORD.test(r.stderr) || !/Nothing was done/.test(r.stderr) || requests().length || JSON.stringify(files(h)) !== JSON.stringify(was)) wrong.push(`${name}: exit ${r.status}, requests ${requests().length}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("a command or subcommand nobody listed refuses the flag by default", async () => {
  const { commandLineRefusal } = await import("../src/dry-run.js");
  for (const words of [["stake"], ["perps", "add-margin"], ["passport", "burn"], ["giftcard", "refund"], ["policy", "reset"], ["constructor"], ["__proto__"]]) {
    assert.match(commandLineRefusal(words, { "dry-run": true }), WORD, words.join(" "));
    assert.equal(commandLineRefusal(words, {}), null, "without the flag the command runs as before");
  }
  for (const name of HONOURS) assert.equal(commandLineRefusal(name.split(" "), { "dry-run": true }), null, name);
});

test("a read-only command answers with the flag exactly as without it", async () => {
  const home = await tradingHome("auto");
  for (const [name, args] of Object.entries(READS)) {
    const plain = await run(home, ...name.split(" "), ...args);
    const flagged = await run(home, ...name.split(" "), ...args, "--dry-run");
    assert.doesNotMatch(flagged.stderr, WORD, name);
    const said = (r) => [r.status, ...[r.stdout, r.stderr].map((t) => t.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>"))];
    assert.deepEqual(said(flagged), said(plain), name);
  }
  // Words a person searches for are not the flag.
  assert.doesNotMatch((await run(home, "recommend", "dry-run")).stderr, /not read as the --dry-run flag/);
});

test("checkout (an address, a payment link) and buy still have a dry run: checked, simulated, nothing signed, sent or recorded", async () => {
  const link = `ethereum:${USDC}@8453/transfer?address=${TO}&uint256=1000000`;
  const home = join(dir, "checkout");
  assert.equal((await run(home, "init")).status, 0);
  assert.equal((await run(home, "policy", "set", "--chains", "base", "--per-tx", "10", "--per-day", "20")).status, 0);
  const ledger = () => readFileSync(join(home, "ledger.jsonl"), "utf8");
  for (const args of [["checkout", "--to", TO, "--amount", "1", "--chain", "base"], ["checkout", link], ["buy", link]]) {
    methods.length = 0;
    const was = ledger();
    const r = await run(home, ...args, "--dry-run");
    assert.equal(r.status, 0, `${args[0]}: ${r.stderr}`);
    assert.match(r.stdout, /DRY RUN: the checks and the simulation passed\. Nothing was signed or sent/);
    assert.ok(methods.includes("eth_call"), "simulated");
    assert.ok(!methods.some((m) => /send/i.test(m)), methods.join(", "));
    assert.equal(ledger(), was);
  }
});

test("help, README, BOT.md, the skill and the changelog name the commands with a dry run and the perps ones that have none", async () => {
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const help = (await run(join(dir, "none"), "help")).stdout;
  for (const [file, text] of [["help", help], ["README.md", read("README.md")], ["BOT.md", read("BOT.md")]]) {
    const at = text.search(/`?--dry-run`? works (?:only )?on/);
    assert.ok(at >= 0, `${file} says what --dry-run works on`);
    const para = text.slice(at, at + 900).replace(/\s+/g, " ").replaceAll("`", "");
    for (const name of HONOURS) assert.ok(para.includes(name), `${file}: ${name}`);
    assert.match(para, /perps close-all, (?:enable and revoke)[^.]*refuse the flag/, file);
  }
  assert.match(read("skills/sato-agent/SKILL.md"), /`perps close-all`, `enable` and `revoke` refuse the flag/);
  assert.match(read("CHANGELOG.md"), /^# Changelog\n[\s\S]*?\n## v0\.7\.0 [\s\S]*?perps open[\s\S]*?\n## v0\.6\.7/);
});
