// `sato-agent mcp`, driven over standard input and output by the official SDK's own client. The network is test/stubs/mcp-world.mjs. What
// the server and every command it runs load, open, write and ask for is recorded while they run (test/stubs/record-run.mjs), never worked
// out from the source. test/stubs/mcp-serve.mjs is the same server with short limits and a stand-in for the kit, for a run that hangs or
// floods and for a tool of a module the owner takes away.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { freshHome } from "./helpers.js";

const { COMMANDS, findCommand } = await import("../src/commands.js");
const { COMMAND_MODULES, LOOKS, LOWERS, modulesFor } = await import("../src/modules.js");
const { TOOLS, STATUS_TOOL, WORD } = await import("../src/mcp/tools.js");
const { ACTION_TOOLS } = await import("../src/mcp/actions.js");
const { commandLine, createInvoker, inputProblem } = await import("../src/mcp/invoke.js");
const { TEXT_MAX_CHARS, textOf } = await import("../src/mcp/server.js");
const { VERSION } = await import("../src/version.js");
const { initWallet } = await import("../src/wallet.js");
const { loadPolicy, setPolicy } = await import("../src/policy.js");
const { reserve } = await import("../src/ledger.js");
const { createAuthority } = await import("../src/authority/index.js");
const { commitRules } = await import("../src/automation/store.js");

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const BIN = at("../bin/sato-agent.js");
const SERVE = at("./stubs/mcp-serve.mjs");
const PRELOADS = ["./stubs/record-run.mjs", "./stubs/mcp-world.mjs"].map((p) => `--import=${new URL(p, import.meta.url).href}`).join(" ");
/** The key the captured price is signed with: pinned for the runs of these tests, next to the kit's own. */
const PRICE_KEY = JSON.stringify({ jwks: JSON.parse(fs.readFileSync(at("./fixtures/hub/price-preview.json"), "utf8")).jwks });
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TOKEN = "0x00000000000000000000000000000000000000AA";
const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "sato-agent-mcp-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

let runs = 0;
/** A home folder for one server, and the environment it runs in. `home` is where its agent folder is, or would be. */
function place({ home, world = {}, env = {} } = {}) {
  const root = join(dir, `run-${runs++}`);
  fs.mkdirSync(root);
  const files = { log: join(root, "run.log"), world: join(root, "world.json"), home: home ?? join(root, "home", ".sato-agent") };
  fs.writeFileSync(files.log, "");
  fs.writeFileSync(files.world, JSON.stringify(world));
  fs.mkdirSync(join(root, "home"));
  const lines = (word) => fs.readFileSync(files.log, "utf8").split("\n").filter((l) => l.startsWith(`${word} `)).map((l) => l.slice(word.length + 1));
  return {
    ...files,
    lines,
    /** "<function> <file name>" for everything touched in the agent's folder. */
    touched: () => [...new Set(lines("file").map((l) => `${l.split(" ")[0]} ${basename(l.slice(l.indexOf(" ") + 1))}`))].sort(),
    env: { PATH: process.env.PATH, HOME: join(root, "home"), TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: files.home, SATO_TEST_RUN_LOG: files.log, SATO_TEST_WATCH: files.home, SATO_TEST_WORLD: files.world, SATO_TEST_HUB: PRICE_KEY, NODE_OPTIONS: PRELOADS, ...env },
  };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(what, ok, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (ok()) return;
  assert.fail(`waited ${ms} ms: ${what}`);
}

/** A client connected to a server of its own, closed when the test ends. A line on standard output that is not the protocol is an error there. */
async function connect(t, { serve, ...where } = {}) {
  const p = place(where);
  const transport = new StdioClientTransport({ command: process.execPath, args: serve ? [SERVE] : [BIN, "mcp"], env: { ...p.env, ...(serve ? { SATO_TEST_SERVE: JSON.stringify(serve) } : {}) }, stderr: "pipe" });
  const client = new Client({ name: "sato-agent-test", version: "1" });
  const errors = [];
  let stderr = "";
  transport.stderr.on("data", (d) => (stderr += d));
  client.onerror = (e) => errors.push(e.message);
  await client.connect(transport);
  t.after(async () => {
    await client.close();
    assert.deepEqual(errors, [], "only protocol messages on standard output");
  });
  const call = async (name, args = {}, options) => {
    const r = await client.callTool({ name, arguments: args }, undefined, options);
    assert.equal(Boolean(r.isError), !r.structuredContent.sato_agent.ok);
    assert.equal(r.content[0].text, textOf(r.structuredContent), "the text says what the structured answer says");
    return r.structuredContent;
  };
  return { ...p, client, transport, call, names: async () => (await client.listTools()).tools.map((x) => x.name), stderr: () => stderr };
}

/** One good input per tool, the command line it must become, and what Sato Hub is asked. */
const GOOD = {
  price: [{ from: "USDC", to: "WETH", amount: "7.654321" }, ["price", "--json", "--from=USDC", "--to=WETH", "--amount=7.654321"], []],
  research_market: [{}, ["research", "market", "--json"], ["onchain_agent_get_metrics"]],
  research_token: [{ token: USDC, chain: "base" }, ["research", "token", "--json", "--chain=base", "--", USDC], ["onchain_agent_resolve_token"]],
  research_economy: [{ venue: "erc8004" }, ["research", "economy", "--json", "--venue=erc8004"], ["onchain_agent_get_agent_economy"]],
  research_trend: [{ venue: "erc8004", stage: "registered", chain: "Base", grain: "weekly", points: 12 }, ["research", "trend", "--json", "--venue=erc8004", "--stage=registered", "--chain=Base", "--grain=weekly", "--points=12"], ["onchain_agent_get_trend"]],
  research_chain: [{ chain: "base" }, ["research", "chain", "--json", "--", "base"], ["onchain_agent_get_chain_card"]],
  research_contracts: [{ chain: "base" }, ["research", "contracts", "--json", "--", "base"], ["onchain_agent_get_contract_facts"]],
  research_number: [{ slug: "erc-8004-agents-registered-on-base" }, ["research", "number", "--json", "--", "erc-8004-agents-registered-on-base"], ["onchain_agent_explain_number"]],
  research_compare: [{ venue: "x402", stage: "answers_402", chains: "Base,Solana" }, ["research", "compare", "--json", "--venue=x402", "--stage=answers_402", "--chains=Base,Solana"], ["onchain_agent_get_agent_economy"]],
  token: [{ token: TOKEN, chain: "base" }, ["token", "--json", "--chain=base", "--", TOKEN], ["onchain_agent_resolve_token", "onchain_agent_preflight"]],
  check: [{ install_command: "npx -y mock-none@1.0.0" }, ["check", "--json", "--", "npx -y mock-none@1.0.0"], ["onchain_agent_check_install"]],
  recommend: [{ goal: "a bot that reads prices", chain: "base" }, ["recommend", "--json", "--chain=base", "--", "a bot that reads prices"], ["onchain_agent_recommend_stack"]],
  search: [{ query: "wallet" },["search", "--json", "--", "wallet"], ["onchain_agent_search_resources"]],
  resource: [{ slug: "alpha-wallet" }, ["resource", "--json", "--", "alpha-wallet"], ["onchain_agent_get_resource"]],
  skills: [{ query: "balances" }, ["skills", "--json", "--", "balances"], ["onchain_agent_search_skills"]],
  preflight: [{ target: "https://github.com/a/b" }, ["preflight", "--json", "--", "https://github.com/a/b"], ["onchain_agent_preflight"]],
  install_steps: [{ slug: "alpha-wallet" }, ["install-steps", "--json", "--", "alpha-wallet"], ["onchain_agent_get_deploy_spec"]],
  plan: [{ goal: "an agent that pays for data" }, ["plan", "--json", "--", "an agent that pays for data"], ["onchain_agent_build_plan"]],
  agents: [{ query: "trading" }, ["agents", "--json", "--", "trading"], ["onchain_agent_search_agents"]],
  changes: [{ since: "2026-12-15" }, ["changes", "--json", "--no-save", "--since=2026-12-15"], ["onchain_agent_get_changes"]],
  find_service: [{ query: "price data" }, ["find-service", "--json", "--", "price data"], ["onchain_agent_find_x402_service"]],
  chains: [{}, ["chains", "--json"], []],
  overview: [{ chain: "base" }, ["overview", "--json", "--chain=base"], []],
  fund: [{ chain: "base", asset: "usdc", amount: "25" }, ["fund", "--json", "--chain=base", "--asset=usdc", "--amount=25"], []],
  // No exchange key here: each says so, with nothing asked of anyone (test/exchange.test.js has them with a key and a stand-in).
  exchange_status: [{}, ["exchange", "status", "--json"], []],
  exchange_balances: [{}, ["exchange", "balances", "--json"], []],
  exchange_products: [{}, ["exchange", "products", "--json"], []],
  exchange_quote: [{ product: "BTC-USD", side: "buy", quote_size: "10" }, ["exchange", "quote", "--json", "--side=buy", "--quote-size=10", "--", "BTC-USD"], []],
  exchange_orders: [{}, ["exchange", "orders", "--json"], []],
  exchange_order_status: [{ id: "no-such-order" }, ["exchange", "order-status", "--json", "--", "no-such-order"], []],
  job: [{ job_id: "job_one" }, ["job", "--json", "--", "job_one"], []],
  jobs: [{ open: true, count: 5 }, ["jobs", "--json", "--open", "--limit=5"], []],
  reconcile: [{}, ["reconcile", "--json"], []],
  holds: [{}, ["holds", "--json"], []],
  sign_pending: [{}, ["sign", "pending", "--json"], []],
  auto_list: [{}, ["auto", "list", "--json"], []],
  auto_show: [{ id: "r00000001" }, ["auto", "show", "--json", "--", "r00000001"], []],
  auto_history: [{}, ["auto", "runs", "--json"], []],
  auto_next: [{}, ["auto", "next", "--json"], []],
};
/** The one rule `auto_show` is asked about. Paused, so nothing in the answers moves with the clock. */
const RULE = { id: "r00000001", type: "recurring", name: null, action: { do: "balance", args: {} }, schedule: "every 1h", missed: "skip", max_failures: 3, caps: { max_usd_per_run: null, max_usd_per_day: null, max_runs: null, expires: null }, created_at: "2026-01-01T00:00:00.000Z", expires_at: null, enabled: true, paused: true, disabled_reason: null, pending: null };
/** The tools that read only this kit's own records: no network, so they answer with every server down. */
const LOCAL = ["chains", "job", "jobs", "holds", "sign_pending"];
/** The fields the inputs above leave out. */
const MORE = {
  price: [{ from: TOKEN, to: "0x00000000000000000000000000000000000000bb", amount: "1", chain: "base", from_decimals: 18, to_decimals: 0 }],
  research_economy: [{ venue: "erc8004", chain: "Base", stage: "registered" }],
  research_contracts: [{ chain: "base", kind: "deployment", protocol: "uniswap", contract: "v4_pool_manager" }],
  check: [{ install_command: "npx -y mock-none@1.0.0", cluster: "devnet" }],
  search: [{ query: "wallet", category: "Wallets", chain: "base", count: 2, offset: 2 }],
  skills: [{ query: "balances", count: 2 }],
  preflight: [{ target: "0x00000000000000000000000000000000000000bb", kind: "address", chain: "base" }],
  plan: [{ goal: "an agent that pays for data", chain: "base" }],
  agents: [{ query: "trading", chain: "base" }],
  find_service: [{ query: "price data", chain: "base", max_price: "0.05", count: 2 }],
  exchange_quote: [{ product: "BTC-USD", side: "sell", size: "0.001" }],
  auto_history: [{ id: "r00000001" }],
};
const BOUND = TOOLS.filter((t) => t.command);
const toolNamed = (name) => TOOLS.find((t) => t.name === name);
const actionNames = () => ACTION_TOOLS.map((t) => t.name);
/** The action tools that only lower what is at risk: they need no module, so they are listed whenever action tools are on. */
const LOWERING = ["perps_close", "exchange_cancel", "auto_pause"];
/** Every text field a caller writes freely: [tool, field]. */
const TEXT_FIELDS = BOUND.flatMap((t) => Object.entries(t.inputSchema.properties).filter(([, s]) => s.type === "string" && !s.enum).map(([field]) => [t, field]));

// ---------- the list ----------

test("the list of tools is this one; only reconcile writes, and none needs a module the owner can take away", () => {
  assert.deepEqual(TOOLS.map((t) => [t.name, t.command?.join(" ") ?? null, COMMAND_MODULES[t.command?.join(" ")] ?? null]), [
    ["kit_status", null, null],
    ["mcp_status", null, null],
    ["price", "price", "research"],
    ["research_market", "research market", "research"],
    ["research_token", "research token", "research"],
    ["research_economy", "research economy", "research"],
    ["research_trend", "research trend", "research"],
    ["research_chain", "research chain", "research"],
    ["research_contracts", "research contracts", "research"],
    ["research_number", "research number", "research"],
    ["research_compare", "research compare", "research"],
    ["token", "token", LOOKS],
    ["check", "check", LOOKS],
    ["recommend", "recommend", LOOKS],
    ["search", "search", LOOKS],
    ["resource", "resource", LOOKS],
    ["skills", "skills", LOOKS],
    ["preflight", "preflight", LOOKS],
    ["install_steps", "install-steps", LOOKS],
    ["plan", "plan", LOOKS],
    ["agents", "agents", LOOKS],
    ["changes", "changes", LOOKS],
    ["find_service", "find-service", LOOKS],
    ["chains", "chains", LOOKS],
    ["overview", "overview", LOOKS],
    ["fund", "fund", LOOKS],
    ["exchange_status", "exchange status", LOOKS],
    ["exchange_balances", "exchange balances", LOOKS],
    ["exchange_products", "exchange products", LOOKS],
    ["exchange_quote", "exchange quote", LOOKS],
    ["exchange_orders", "exchange orders", LOOKS],
    ["exchange_order_status", "exchange order-status", LOOKS],
    ["job", "job", LOOKS],
    ["jobs", "jobs", LOOKS],
    ["reconcile", "reconcile", LOWERS],
    ["holds", "holds", LOOKS],
    ["sign_pending", "sign pending", LOOKS],
    ["auto_list", "auto list", LOOKS],
    ["auto_show", "auto show", LOOKS],
    ["auto_history", "auto runs", LOOKS],
    ["auto_next", "auto next", LOOKS],
  ]);
  for (const t of BOUND) {
    const row = COMMANDS.find((c) => c.name === t.command.join(" "));
    assert.ok(row, `${t.name}: no such command`);
    assert.equal(findCommand(t.command), row, t.name);
    // `reconcile` is the one that writes: its own records, after asking the chain. It signs and sends nothing.
    assert.equal(t.records, t.name === "reconcile", t.name);
    assert.equal(row.kind, t.records ? "local" : "read", `${t.name}: its command does more than read`);
    assert.equal(row.dry, t.records ? "refused" : "same", `${t.name}: its command is not one that spends nothing with or without --dry-run`);
    // `changes` saves its place when typed; the tool is pinned to --no-save, so it writes nothing.
    if (row.name === "changes") assert.deepEqual(t.fixed, ["--no-save"]);
    else assert.deepEqual([row.writes, t.fixed], [undefined, []], `${t.name}: its command can write`);
    assert.deepEqual(modulesFor(t.command).map((n) => n.module), [], t.name);
    assert.ok(Number.isInteger(t.timeoutMs) && t.timeoutMs > 0, `${t.name}: a run has a time limit (0 would be none)`);
  }
  assert.deepEqual(TOOLS.filter((t) => !t.command).map((t) => t.name), [STATUS_TOOL, "mcp_status"], "the two status tools run no command");
  // Every research command has its tool, so a new one is a decision and not an oversight.
  assert.deepEqual(COMMANDS.filter((c) => c.name.startsWith("research ")).map((c) => c.name).sort(), BOUND.map((t) => t.command.join(" ")).filter((n) => n.startsWith("research ")).sort());
  assert.deepEqual(Object.keys(GOOD).sort(), BOUND.map((t) => t.name).sort(), "every tool is run below");
});

test("every field has a type and a bound, is one option its command has or its one word, and nothing else is taken", () => {
  for (const t of TOOLS) {
    const { type, properties, required, additionalProperties } = t.inputSchema;
    assert.deepEqual([type, additionalProperties], ["object", false], t.name);
    assert.deepEqual(Object.keys(t.options), Object.keys(properties), t.name);
    assert.ok(required.every((k) => Object.hasOwn(properties, k)), t.name);
    assert.ok(Object.values(t.options).filter((o) => o === WORD).length <= 1, t.name);
    for (const [field, schema] of Object.entries(properties)) {
      assert.ok(schema.description, `${t.name}.${field}`);
      if (schema.type === "integer") assert.ok(Number.isInteger(schema.minimum) && Number.isInteger(schema.maximum), `${t.name}.${field}`);
      else if (schema.type !== "boolean") assert.ok(schema.type === "string" && (schema.enum?.length > 0 || (schema.minLength === 1 && schema.maxLength <= 2000)), `${t.name}.${field}`);
      assert.ok(t.name in GOOD && [GOOD, MORE].some((set) => Object.hasOwn(set[t.name]?.[0] ?? {}, field)), `${t.name}.${field} is used in a run below`);
    }
    assert.doesNotMatch(`${t.name} ${Object.keys(properties)}`, /exec|run|url|argv|args|flag|approv|policy|module|limit/i, t.name);
  }
});

test("the input check agrees with the SDK's own JSON Schema validator", async () => {
  const ajv = new AjvJsonSchemaValidator();
  const values = [undefined, null, 0, 1, 1.5, -1, 30, 31, 36, 37, "", "a", "1", "1.5", "1e3", "base", "weekly", "Weekly", "usdc", "mainnet-beta", "a-b", "a_b", USDC, "x".repeat(40), "x".repeat(41), "x".repeat(2001), "\u{1F600}".repeat(40), [], {}, true];
  let accepted = 0;
  for (const t of BOUND) {
    const valid = ajv.getValidator(t.inputSchema);
    const plain = { ...t, check: null };
    const good = GOOD[t.name][0];
    const inputs = [good, {}, { ...good, extra: 1 }, { ...good, __proto__x: "a" }];
    for (const field of Object.keys(t.inputSchema.properties)) for (const v of values) inputs.push({ ...good, [field]: v });
    for (const input of inputs) {
      // `undefined` cannot arrive as JSON: the field is then not there.
      const sent = JSON.parse(JSON.stringify(input));
      const mine = await inputProblem(plain, sent);
      assert.equal(mine === null, valid(sent).valid, `${t.name} ${JSON.stringify(sent).slice(0, 160)}: ${mine}`);
      accepted += mine === null;
    }
  }
  assert.ok(accepted > BOUND.length, "some inputs are accepted");
});

// ---------- one session ----------

test("initialize, list and every tool, in a folder with a wallet: exact commands, exact questions, nothing written, no wallet file opened", async (t) => {
  const home = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20" });
  // One spend on record, in the ledger and in the spending authority, so the job tools have something to read.
  await reserve(loadPolicy(), { kind: "send", chain: "base", asset: "USDC", usd: 1, to: "0x00000000000000000000000000000000000000bb", job_id: "job_one" });
  createAuthority().importFromLedger(); // not ok when the suite runs with the authority on: the reservation then wrote it
  assert.ok(createAuthority().jobs().some((j) => j.job_id === "job_one"));
  setPolicy({ modules: "research" });
  commitRules(() => [RULE], { status: "added", rule: RULE.id });
  const before = snapshot(home);
  const s = await connect(t, { home });

  assert.deepEqual(s.client.getServerVersion(), { name: "sato-agent", title: "Sato Agent", version: VERSION });
  assert.deepEqual(s.client.getServerCapabilities(), { tools: { listChanged: false } });
  assert.match(s.client.getInstructions(), /None of them signs, sends, spends or approves anything\. Only `reconcile` writes/);

  const { tools } = await s.client.listTools();
  assert.deepEqual(tools.map((x) => x.name), [...TOOLS.map((x) => x.name), ...LOWERING], "with only the research module, every read tool is there, and the action tools that only lower");
  for (const x of tools) {
    const lowering = LOWERING.includes(x.name);
    const tool = lowering ? ACTION_TOOLS.find((t) => t.name === x.name) : toolNamed(x.name);
    assert.deepEqual(x.inputSchema, JSON.parse(JSON.stringify(tool.inputSchema)));
    assert.deepEqual([x.annotations.readOnlyHint, x.annotations.destructiveHint, x.annotations.idempotentHint], [!lowering && x.name !== "reconcile", false, true], x.name);
  }

  for (const [name, [input, line, asked]] of Object.entries(GOOD)) {
    if (name === "reconcile") continue; // it writes, and reads the wallet file to check the seal: its own test is below
    const [seenRuns, seenAsked] = [s.lines("run").length, s.lines("asked").length];
    const d = await s.call(name, input);
    assert.equal(d.sato_agent.ok, true, `${name}: ${JSON.stringify(d.sato_agent)}`);
    assert.equal(d.sato_agent.command, toolNamed(name).command.join(" "));
    assert.deepEqual(s.lines("run").slice(seenRuns).map((l) => JSON.parse(l)), [line], name);
    assert.deepEqual(s.lines("asked").slice(seenAsked).map((l) => l.split(" ")[0]), asked, name);
    // The answer is the command's own document, as it is printed when the same line is typed.
    const typed = spawnSync(process.execPath, [BIN, ...line], { encoding: "utf8", env: s.env });
    const when = /"(read_at|asked_at|checked_at|as_of|fetched_at)":"[^"]*"/g;
    assert.deepEqual(JSON.stringify(d).replace(when, ""), JSON.stringify(JSON.parse(typed.stdout)).replace(when, ""), name);
  }
  for (const [name, [input]] of Object.entries(MORE)) assert.notEqual((await s.call(name, input)).sato_agent.result, "usage_error", `${name}: its command knows every option`);
  // The other readings of a token card: a mint (this Solana has no such account), a known token, and the chain's wrapped BTC.
  for (const input of [{ token: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", chain: "solana" }, { token: USDC, chain: "base" }, { token: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", chain: "base" }]) {
    const ran = s.lines("run").length;
    await s.call("token", input);
    assert.equal(s.lines("run").length, ran + 1, input.token);
  }
  assert.equal((await s.call(STATUS_TOOL)).sato_agent.ok, true);
  await s.client.close();

  // The policy and its seal say which modules are chosen, as for `help`. A failed lookup asks for a shipping address to keep out of its error.
  // kit_status looks in the two places a stop is kept (src/stop.js).
  // `overview` reads the limits, so it also asks whether policy.json is there, and keystore.json (no secret) to say where the key is kept.
  // The exchange reads look at the exchange's own record, which this folder does not have.
  // Every command run for a tool looks whether the alert settings (notify/config.json) still match their seal.
  // A tool that names an address reads the owner's wallet choice (signers.json: a signer id and a public address, no key).
  // `job`, `jobs` and `holds` also read the spending authority's record (the openSync is inside each read): no lock, no write.
  // The `auto_` tools read the rules and their run log, and the run lock to tell a run in progress from one that was cut off.
  const record = ["existsSync journal.jsonl", "openSync base.json", "openSync journal.jsonl", "openSync snapshot.json", "readFileSync base.json", "readFileSync journal.jsonl", "readFileSync snapshot.json"];
  assert.deepEqual(s.touched(), [...record, "existsSync extensions.json", "existsSync policy.json", "existsSync practice.json", "existsSync settings.json", "lstatSync stop.json", "readFileSync config.json", "readFileSync exchange-ledger.jsonl", "readFileSync exchange-seal.json", "readFileSync integrity.json", "readFileSync keystore.json", "readFileSync ledger.jsonl", "readFileSync policy.json", "readFileSync signers.json", "existsSync automation-runs.jsonl", "existsSync automation-state.json", "readFileSync automation-run.lock", "readFileSync automation.json"].sort());
  assert.deepEqual(snapshot(home), before, "the folder is as it was");
  assert.deepEqual(s.lines("net").filter((l) => !/^fetch https:\/\/(satohub\.ai|registry\.npmjs\.org|api\.mainnet-beta\.solana\.com|[\w.-]*base[\w.-]*)\//.test(`${l}/`)), []);
});

test("reconcile is served without the action tools: it runs the command, and a spend with no proof stays counted", async (t) => {
  const home = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20", mcpActions: "off" });
  await reserve(loadPolicy(), { kind: "send", chain: "base", asset: "USDC", usd: 1, to: "0x00000000000000000000000000000000000000bb", job_id: "job_one" });
  const ledger = () => snapshot(home).find(([f]) => f.endsWith("ledger.jsonl"))[3];
  const before = ledger();
  const s = await connect(t, { home });
  assert.deepEqual((await s.names()).filter((n) => actionNames().includes(n)), [], "the owner turned the action tools off");
  const ran = s.lines("run").length;
  const d = await s.call("reconcile", {});
  assert.equal(d.sato_agent.ok, true, JSON.stringify(d.sato_agent));
  assert.equal(d.sato_agent.command, "reconcile");
  assert.deepEqual(s.lines("run").slice(ran).map((l) => JSON.parse(l)), [["reconcile", "--json"]]);
  assert.equal(ledger(), before, "nothing the chain did not show is written");
  await s.client.close();
});

/** Every file under a folder, with its bytes, its mode and when it changed. */
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map((f) => {
    const s = fs.lstatSync(join(root, f));
    return [f, s.mode, s.mtimeMs, s.isFile() ? fs.readFileSync(join(root, f)).toString("base64") : null];
  });
}

test("the recorder sees a wallet that is opened: `address` in the same folder", () => {
  const home = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20" });
  const p = place({ home });
  assert.equal(spawnSync(process.execPath, [BIN, "address"], { env: p.env }).status, 0);
  assert.ok(p.touched().includes("readFileSync wallet.json"), p.touched().join(", "));
});

test("no wallet, no folder: the server starts, answers, and makes no file", async (t) => {
  const s = await connect(t);
  assert.deepEqual(await s.names(), [...TOOLS.map((x) => x.name), ...actionNames()], "an owner who chose nothing has the action tools");
  for (const name of [STATUS_TOOL, "research_chain", "recommend", "token", "check", "price"]) assert.equal((await s.call(name, GOOD[name]?.[0])).sato_agent.ok, true, name);
  await s.client.close();
  assert.equal(fs.existsSync(s.home), false);
  assert.deepEqual(fs.readdirSync(s.env.HOME), []);
  assert.deepEqual(s.touched().filter((l) => !/^(readFileSync|existsSync|lstatSync) /.test(l)), []);
});

test("kit_status says whether the kit is stopped, and no tool here stops or resumes it", async (t) => {
  const home = freshHome();
  initWallet();
  const { setStop, stopShown } = await import("../src/stop.js");
  const s = await connect(t, { home });
  assert.equal((await s.call(STATUS_TOOL)).stopped, null);
  setStop();
  const d = await s.call(STATUS_TOOL);
  assert.deepEqual([d.stopped.since, d.stopped.reason, d.stopped.recorded_in], [stopShown().since, "owner", ["stop.json", "ledger.jsonl"]]);
  assert.match(d.stopped.message, /only the owner does/);
  assert.deepEqual((await s.names()).filter((n) => /stop|resume/.test(n)), []);
  assert.ok(["stop", "resume"].every((c) => d.not_offered.always_on_the_command_line.includes(c)));
  fs.rmSync(join(home, "stop.json"));
  assert.deepEqual((await s.call(STATUS_TOOL)).stopped.recorded_in, ["ledger.jsonl"], "read again each time");
  await s.client.close();
});

test("an unknown stays null, dates and labels stay, and other people's text stays under its own label", async (t) => {
  const s = await connect(t);
  const d = await s.call("research_token", { token: USDC, chain: "base" });
  assert.ok(d.figures.length > 0);
  for (const f of d.figures) for (const key of ["value", "unit", "as_of", "source", "read_at", "freshness", "third_party_text", "gaps"]) assert.ok(Object.hasOwn(f, key), key);
  const all = (await s.call("research_market")).figures.concat(d.figures);
  assert.ok(all.some((f) => f.third_party_text !== null), "text by others is labelled");
  assert.ok(all.some((f) => f.as_of), "dates are there");
  assert.equal(all.some((f) => f.value === undefined), false);
  const unknown = (await s.call("research_economy", {})).figures.concat(all).filter((f) => f.gaps.some((g) => g.field === "value"));
  assert.ok(unknown.length > 0, "a figure that is not known");
  for (const f of unknown) assert.equal(f.value, null);
  const p = await s.call("price", GOOD.price[0]);
  assert.equal(p.signed, false);
  assert.equal(p.sent, false);
});

// ---------- what is refused ----------

test("unknown tools and bad input are tool errors with a code and a next step, repeat nothing, and run nothing", async (t) => {
  const s = await connect(t);
  const secretName = ["some", "secret", "name"].join("_");
  for (const [name, input, code] of [
    ["execute", { command: "send" }, "unknown_tool"],
    [secretName, {}, "unknown_tool"],
    ["mcp", {}, "unknown_tool"],
    ["price", {}, "usage"],
    ["price", { ...GOOD.price[0], [secretName]: "1" }, "usage"],
    ["price", { ...GOOD.price[0], amount: 5 }, "usage"],
    ["price", { ...GOOD.price[0], chain: "polygon" }, "usage"],
    ["research_trend", { venue: "erc8004", stage: "registered", points: 31 }, "usage"],
    ["research_economy", { stage: "registered" }, "usage"],
    ["research_number", { slug: "../../etc" }, "usage"],
    ["token", { token: TOKEN }, "usage"],
    ["recommend", { goal: "   " }, "usage"],
    ["recommend", { goal: "x".repeat(1001) }, "usage"],
    ["recommend", { goal: "a\u0000b" }, "usage"],
    [STATUS_TOOL, { modules: "trading" }, "usage"],
  ]) {
    const d = await s.call(name, input);
    assert.deepEqual([d.sato_agent.ok, d.sato_agent.error.code, d.sato_agent.exit_code], [false, code, 2], name);
    assert.ok(d.sato_agent.next.action && d.sato_agent.next.message, name);
    assert.ok(!JSON.stringify(d).includes(secretName));
  }
  assert.deepEqual(s.lines("run"), [JSON.stringify(["mcp"])], "no command ran");
  assert.deepEqual(s.lines("net"), []);
});

test("a value that starts with a dash, or with something that looks like one, is refused in every text field", async (t) => {
  const s = await connect(t);
  const invoker = createInvoker({ entry: at("./stubs/does-not-exist.mjs") });
  assert.ok(TEXT_FIELDS.length > 10);
  const dashes = ["-", "--json", "--approve=1", "-h", "\u2010x", "\u2011x", "\u2012x", "\u2013x", "\u2014dry-run", "\u2015x", "\u2212x", "\ufe58x", "\ufe63x", "\uff0dx", " --x", "\u00a0--x", "\u200b--x", "\u202e--x", "\n--x"];
  for (const [tool, field] of TEXT_FIELDS) {
    for (const value of dashes) {
      const d = await invoker.call(tool.name, { ...GOOD[tool.name][0], [field]: value });
      assert.deepEqual([d.sato_agent.error?.code, d.sato_agent.next.action], ["usage", "fix_input"], `${tool.name}.${field} ${JSON.stringify(value)}`);
      assert.ok(!JSON.stringify(d).includes(value.length > 2 ? value : "\u0000"));
    }
    assert.equal((await s.call(tool.name, { ...GOOD[tool.name][0], [field]: "--json" })).sato_agent.error.code, "usage", `${tool.name}.${field}`);
  }
  assert.equal(s.lines("run").length, 1, "only the server itself");
});

test("whatever a caller writes, it is the value of its own option or the one word, for the parser the kit uses", () => {
  for (const [tool, field] of TEXT_FIELDS) {
    for (const value of ["a --dry-run", "a=b", "--to=x", "--", "a\n--approve", "$(id)", "a;b", "'\"`"]) {
      const line = commandLine(tool, { ...GOOD[tool.name][0], [field]: value });
      const names = Object.values(tool.options).filter((o) => o !== WORD);
      const pinned = tool.fixed.map((flag) => [flag.slice(2), { type: "boolean" }]); // flags every run of the tool gets
      const { values, positionals } = parseArgs({ args: line, options: { json: { type: "boolean" }, ...Object.fromEntries([...pinned, ...names.map((n) => [n, { type: "string" }])]) }, allowPositionals: true });
      const option = tool.options[field];
      assert.equal(option === WORD ? positionals.at(-1) : values[option], value, `${tool.name}.${field} ${value}`);
      assert.deepEqual(positionals.slice(0, tool.command.length), tool.command);
      assert.equal(values.json, true);
      assert.equal(positionals.length, tool.command.length + (Object.values(tool.options).includes(WORD) ? 1 : 0));
    }
  }
});

test("a private key or a recovery phrase in a text field is refused before anything runs, and is not repeated; a checksum is not a key", async () => {
  const invoker = createInvoker({ entry: at("./stubs/does-not-exist.mjs") });
  const { english } = await import("viem/accounts");
  const key = "0x" + "c4".repeat(32);
  const phrase = Array.from({ length: 12 }, (_, i) => english[i * 97]).join(" ");
  for (const value of [`use ${key} please`, key.slice(2), phrase, `words: ${phrase.toUpperCase()}`]) {
    for (const [name, field] of [["recommend", "goal"], ["check", "install_command"]]) {
      const d = await invoker.call(name, { [field]: value });
      assert.equal(d.sato_agent.error.code, "usage");
      assert.match(d.sato_agent.error.message, /not sent anywhere/);
      assert.ok(!JSON.stringify(d).includes(value));
    }
  }
  // One character that is written out as 18: under the tool's own limit as typed, past the limit of the key check once written out.
  const padding = "\ufdfa".repeat(230);
  for (const value of [`${padding} ${key}`, `${key} ${padding}`, `${padding} ${phrase}`, padding]) {
    for (const [name, field] of [["recommend", "goal"], ["check", "install_command"]]) {
      const d = await invoker.call(name, { [field]: value });
      assert.deepEqual([d.sato_agent.error.code, d.sato_agent.next.action], ["usage", "fix_input"]);
      assert.match(d.sato_agent.error.message, /too long to check once they are written out.*not sent anywhere/);
      assert.ok(![key, phrase, padding].some((secret) => JSON.stringify(d).includes(secret)));
    }
  }
  assert.equal(await inputProblem(toolNamed("recommend"), { goal: `an agent \ufdfa` }), null, "one such character is fine");
  const image = `docker run ghcr.io/x/y@sha256:${"ab".repeat(32)}`;
  assert.equal(await inputProblem(toolNamed("check"), { install_command: image }), null);
  assert.equal(await inputProblem(toolNamed("recommend"), { goal: "an agent that can pay for data and then write a short report about the price of a token every day" }), null);
});

// ---------- the owner's choice ----------

test("the owner takes a module away while the server runs: its tool is refused on the next call and gone from the list", async (t) => {
  const home = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20", modules: "research,payments" });
  const s = await connect(t, { home, serve: {} });
  assert.ok((await s.names()).includes("probe"));
  assert.equal((await s.call("probe")).sato_agent.ok, true);
  assert.deepEqual((await s.call(STATUS_TOOL)).tools_refused_now, []);
  const ran = s.lines("entry").length;

  setPolicy({ modules: "research" });
  const d = await s.call("probe"); // the host was told nothing and still has the old list
  assert.equal(d.sato_agent.ok, false);
  assert.equal(d.sato_agent.next.by, "owner");
  assert.equal(d.refused[0].rule, "module_not_enabled");
  assert.equal(s.lines("entry").length, ran, "nothing ran");
  assert.deepEqual(await s.names(), TOOLS.map((x) => x.name));
  const status = await s.call(STATUS_TOOL);
  assert.deepEqual([status.modules.in_force, status.tools_refused_now, status.tools.includes("probe")], [["research"], ["probe"], false]);
  assert.equal((await s.call("research_market")).sato_agent.ok, true, "the rest goes on");
});

test("a choice that cannot be read: what the command line refuses is refused, and what it still runs is still offered", async (t) => {
  const home = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20", modules: "research,payments" });
  const s = await connect(t, { home, serve: {} });
  const real = await connect(t, { home });
  assert.equal((await s.call("probe")).sato_agent.ok, true);
  for (const damaged of ["{ not json", JSON.stringify({ modules: ["research", "payments", "trading"] })]) {
    fs.writeFileSync(join(home, "policy.json"), damaged);
    const d = await s.call("probe");
    const typed = JSON.parse(spawnSync(process.execPath, [BIN, "giftcard", "search", "--json"], { encoding: "utf8", env: real.env }).stdout);
    assert.equal(d.refused[0].rule, "modules_unreadable");
    assert.deepEqual([d.refused, d.sato_agent.error], [typed.refused, typed.sato_agent.error], "in the command line's own words");
    assert.equal((await s.names()).includes("probe"), false);
    const status = await real.call(STATUS_TOOL);
    assert.deepEqual([status.modules.unreadable, status.modules.in_force, status.modules.chosen_by_owner], [true, null, null]);
    assert.deepEqual(await real.names(), TOOLS.map((x) => x.name));
    assert.equal((await real.call("research_chain", { chain: "base" })).sato_agent.ok, true);
    assert.ok(!JSON.stringify([d, status]).includes("not json"), "no file contents");
  }
  assert.equal(fs.readFileSync(join(home, "policy.json"), "utf8"), JSON.stringify({ modules: ["research", "payments", "trading"] }), "nothing was repaired");
});

test("kit_status: the version, the modules, every command that is not offered, and the owner's command", async (t) => {
  const home = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20", modules: "research,trading" });
  const s = await connect(t, { home });
  const d = await s.call(STATUS_TOOL);
  assert.equal(d.kit.version, VERSION);
  assert.deepEqual([d.modules.in_force, d.modules.chosen_by_owner, d.modules.unreadable], [["research", "trading"], true, false]);
  assert.deepEqual([d.modules.change.by, d.modules.change.command], ["owner", "sato-agent policy set --modules <list>"]);
  const commandsIn = (doc) => [...Object.values(doc.not_offered.by_module).flat(), ...doc.not_offered.always_on_the_command_line];
  const everyCommand = COMMANDS.map((c) => c.name).sort();
  // The action tools are on: those of the chosen modules, and those that only lower, are tools too.
  const acting = ACTION_TOOLS.filter((x) => d.tools.includes(x.name));
  assert.deepEqual(acting.map((x) => x.name).sort(), ["auto_pause", "bridge", "exchange_cancel", "exchange_order", "perps_close", "perps_open", "swap"]);
  const offered = [...BOUND, ...acting].map((x) => x.command.join(" "));
  assert.deepEqual([...commandsIn(d), ...offered, "mcp"].sort(), everyCommand, "every command is either a tool or named as left out");
  const owners = ["init", "policy set", "stop", "resume", "repair"];
  assert.ok(owners.every((c) => d.not_offered.always_on_the_command_line.includes(c)), "the owner's commands are never tools");
  assert.doesNotMatch(JSON.stringify(d), /0x[0-9a-f]{40}|perTx|perDay|balance"\s*:/i);
  setPolicy({ modules: "research" });
  assert.deepEqual((await s.call(STATUS_TOOL)).modules.in_force, ["research"], "read again at each call");
  setPolicy({ mcpActions: "off" });
  const off = await s.call(STATUS_TOOL);
  assert.deepEqual([...commandsIn(off), ...BOUND.map((x) => x.command.join(" ")), "mcp"].sort(), everyCommand, "turned off: no action command is a tool");
});

// ---------- failures ----------

test("a failure keeps the kit's code and next step, and shows no private RPC address, no key and no wallet address", async (t) => {
  const home = freshHome();
  initWallet();
  setPolicy({ chains: "base", perTx: "5", perDay: "20" });
  const part = ["my", "private", "part"].join("-");
  const s = await connect(t, { home, world: { down: true }, env: { SATO_AGENT_BASE_RPC: `https://user:${part}@rpc.example.com/v2/${part}` } });
  for (const [name, [input]] of Object.entries(GOOD)) {
    // The automation reads ask no network, so none can fail that way.
    if (name.startsWith("auto_")) continue;
    // `reconcile` reads wallet.json for the seal, which the check after this loop is about, so it is called at the end.
    if (name === "reconcile") continue;
    const d = await s.call(name, input);
    // No exchange key is configured here, so these ask nobody and succeed. Their failures are in test/exchange.test.js.
    if (name.startsWith("exchange_")) continue;
    if (name === "overview") {
      // It prints what it could read: a chain that does not answer is `unread`, not a failed run.
      assert.deepEqual([d.sato_agent.ok, d.chains.map((c) => c.status)], [true, ["unread"]], name);
      assert.ok(!JSON.stringify(d).includes(part), name);
      continue;
    }
    if (name === "fund") {
      // It asks no server, so there is nothing to fail: the answer is the agent's own address, which the owner is meant to see.
      assert.deepEqual([d.sato_agent.ok, d.chain], [true, "base"], name);
      assert.ok(!JSON.stringify(d).includes(part), name);
      continue;
    }
    if (LOCAL.includes(name) && name !== "job") {
      assert.equal(d.sato_agent.ok, true, name);
      continue;
    }
    assert.equal(d.sato_agent.ok, false, name);
    assert.match(d.sato_agent.error.code, /^[a-z0-9_.-]+$/, name);
    assert.ok(d.sato_agent.next.action, name);
    assert.ok(!JSON.stringify(d).includes(part), name);
  }

  // Sato Hub's own tool failed: that is a failure here too, whatever its words are. "insufficient funds" used to open the wallet.
  const key = "0x" + "d7".repeat(32);
  fs.writeFileSync(s.world, JSON.stringify({ hubError: `insufficient funds ${key}` }));
  for (const name of ["recommend", "check"]) {
    const d = await s.call(name, name === "check" ? { install_command: "docker run x/y" } : GOOD[name][0]);
    assert.equal(d.sato_agent.ok, false, name);
    assert.notEqual(d.sato_agent.error.code, "insufficient_funds", name);
    assert.match(d.sato_agent.error.message, /insufficient funds \[left out\]/, name);
    assert.doesNotMatch(JSON.stringify(d), /Deposit address|0x[0-9a-fA-F]{40}/, name);
  }
  assert.ok(!s.touched().some((l) => l !== "existsSync wallet.json" && l.includes("wallet.json")), s.touched().join(", "));

  // With a signed spend to look up, `reconcile` asks the same dead node.
  const { record } = await import("../src/ledger.js");
  const { id } = record({ kind: "send", status: "submitted", chain: "base", asset: "USDC", usd: 1, to: "0x00000000000000000000000000000000000000bb" });
  record({ id, status: "signed", tx: `0x${"cd".repeat(32)}`, tx_nonce: 1 });
  fs.writeFileSync(s.world, JSON.stringify({ down: true }));
  const d = await s.call("reconcile", {});
  assert.equal(d.sato_agent.command, "reconcile");
  assert.match(JSON.stringify(d.spends), /Base could not be asked/, "it did ask, and the node did not answer");
  assert.ok(!JSON.stringify(d).includes(part), "reconcile");
  assert.ok(!s.stderr().includes(part) && !s.stderr().includes(key));
});

test("something key-shaped is left out of the words of a failure at any depth, and the evidence beside them stays", async (t) => {
  const s = await connect(t, { serve: {} });
  const hex = "e5".repeat(32);
  const said = "the server said [left out]";
  for (const goal of ["a refusal that repeats a key", "an answer with an error that repeats a key"]) {
    const d = await s.call("recommend", { goal });
    assert.equal(d.sato_agent.error?.message, goal.startsWith("a refusal") ? said : undefined);
    assert.deepEqual([d.refused, d.receipts, d.some_error], [[{ rule: "x", message: said }], [{ error: said, sha256: hex, evidence: { tx: `0x${hex}`, error: said } }], said], goal);
  }
});

test("an input that fits the schema and that the command would not take: the kit's code, the tool's own field names, and no option", async (t) => {
  const s = await connect(t);
  const other = "0x00000000000000000000000000000000000000bb";
  for (const [name, input, says] of [
    ["price", { from: other, to: "USDC", amount: "1" }, /`from_decimals`/],
    ["price", { from: "USDC", to: other, amount: "1" }, /`to_decimals`/],
    ["price", { from: "USDC", to: "USDC", amount: "1" }, /`from` and `to` are the same token/],
    ["price", { from: "nothing-known", to: "ETH", amount: "1" }, /`from`/],
    ["research_token", { token: "not a token" }, /the token is not valid/],
    ["research_trend", { venue: "...", stage: "registered" }, /`venue` is not valid/],
    ["research_contracts", { chain: "base", contract: "a b" }, /`contract` is not valid/],
    ["research_compare", { venue: "x402", stage: "answers_402", chains: "Base,Base" }, /`chains` takes two different chains/],
  ]) {
    const ran = s.lines("run").length;
    const d = await s.call(name, input);
    assert.equal(s.lines("run").length, ran + 1, `${name}: the command itself said no`);
    assert.deepEqual([d.sato_agent.result, d.sato_agent.error.code, d.sato_agent.exit_code, d.sato_agent.next.action, d.sato_agent.next.args], ["usage_error", typedCode(s, ran), 2, "fix_input", null], name);
    assert.match(d.sato_agent.error.message, says, name);
    assert.doesNotMatch(JSON.stringify(d), /(?<![\w-])--[a-z]|fix_command/, name);
  }
  assert.deepEqual((await s.call("price", { from: other, to: "USDC", amount: "1" })).needed, ["from_decimals"]);

  const stub = await connect(t, { serve: {} });
  const d = await stub.call("recommend", { goal: "an option it does not have" });
  assert.deepEqual([d.sato_agent.error, d.message], [{ code: "usage", message: "The command does not take this input." }, "`chain` is not known"]);
});

/** The error code the kit itself gives for the run a server made as number `n`, typed again. */
function typedCode(s, n) {
  const typed = spawnSync(process.execPath, [BIN, ...JSON.parse(s.lines("run")[n])], { encoding: "utf8", env: { ...s.env, SATO_TEST_RUN_LOG: join(dir, "typed.log") } });
  return JSON.parse(typed.stdout).sato_agent.error.code;
}

test("too slow, too much, no result, another command's result: each is an error of its own, and none of the output is shown", async (t) => {
  const s = await connect(t, { serve: { timeoutMs: 3000, maxBytes: 100_000 } });
  for (const [goal, code] of [["hang", "timeout"], ["flood", "answer_too_large"], ["no document", "no_result"], ["another command", "no_result"]]) {
    const d = await s.call("recommend", { goal });
    assert.deepEqual([d.sato_agent.ok, d.sato_agent.error.code], [false, code], goal);
    assert.ok(d.sato_agent.next.action, goal);
    assert.doesNotMatch(JSON.stringify(d), /xxxx|plain text|secret/, goal);
  }
  for (const pid of s.lines("entry").map((l) => Number(l.split(" ")[0]))) await until(`run ${pid} is over`, () => !alive(pid));
  // A long answer is whole in structuredContent and capped as text.
  const long = await s.client.callTool({ name: "recommend", arguments: { goal: "long text" } });
  assert.equal(long.structuredContent.long.length, 30_000);
  assert.ok(long.content[0].text.length <= TEXT_MAX_CHARS);
  assert.match(long.content[0].text, /^\{\n {2}"sato_agent"[^]*the complete answer is in structuredContent\]$/);
  assert.equal(s.stderr(), "");
});

test("only so many commands run at one time, and a cancelled call ends its command", async (t) => {
  const s = await connect(t, { serve: { maxRuns: 1 } });
  const stop = new AbortController();
  const first = s.client.callTool({ name: "recommend", arguments: { goal: "hang" } }, undefined, { signal: stop.signal });
  first.catch(() => {});
  await until("the run began", () => s.lines("entry").length === 1);
  assert.equal((await s.call("recommend", { goal: "x" })).sato_agent.error.code, "busy");
  stop.abort();
  await assert.rejects(first);
  const pid = Number(s.lines("entry")[0].split(" ")[0]);
  await until("the cancelled run is over", () => !alive(pid));
  // The process is gone a moment before the server has counted it out.
  let next;
  for (let i = 0; i < 100 && next?.error?.code !== null; i++) {
    next = (await s.call("recommend", { goal: "x" })).sato_agent;
    if (next.ok) break;
    assert.equal(next.error.code, "busy");
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(next.ok, true, "the next one may run");
});

// ---------- the pipe ----------

/** The server with bare pipes: what is written and read is seen byte by byte. */
function raw(t, args, p, more = {}) {
  const child = spawn(process.execPath, args, { env: { ...p.env, ...more } });
  const out = { text: "", err: "", code: undefined };
  child.stdout.on("data", (d) => (out.text += d));
  child.stderr.on("data", (d) => (out.err += d));
  const closed = new Promise((resolve) => child.on("close", (code) => resolve((out.code = code))));
  t.after(() => child.kill("SIGKILL"));
  const send = (m) => child.stdin.write(typeof m === "string" ? m : `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  const hello = async () => {
    send({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
    await until("an answer to initialize", () => out.text.includes("\n"));
    send({ method: "notifications/initialized" });
  };
  return { child, out, closed, send, hello };
}

test("no byte on standard output outside the protocol: with messages it cannot read, a failing call and a clean end", async (t) => {
  const s = raw(t, [BIN, "mcp"], place());
  await s.hello();
  s.send("this is not json\n");
  s.send({ id: 1, method: "tools/list" });
  s.send({ id: 2, method: "tools/call", params: { name: "research_chain", arguments: { chain: "base" } } });
  s.send({ id: 3, method: "tools/call", params: { name: "price", arguments: { from: "nothing-known", to: "ETH", amount: "1" } } });
  s.send({ id: 4, method: "resources/list" });
  await until("four answers", () => [1, 2, 3, 4].every((id) => s.out.text.includes(`"id":${id}`)));
  s.child.stdin.end();
  assert.equal(await s.closed, 0);
  assert.ok(s.out.text.endsWith("\n"));
  const messages = s.out.text.trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(messages.map((m) => m.id).sort(), [0, 1, 2, 3, 4]);
  for (const m of messages) assert.ok(m.jsonrpc === "2.0" && (m.result || m.error), JSON.stringify(m).slice(0, 100));
  assert.ok(messages.find((m) => m.id === 4).error, "it has tools and nothing else");
  assert.doesNotMatch(s.out.err, /not json/);
});

test("input that closes while requests are unanswered: each is answered before the server ends", async (t) => {
  const s = raw(t, [BIN, "mcp"], place());
  const initialize = { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } };
  const lines = [initialize, { method: "notifications/initialized" }, { id: 2, method: "tools/list" }];
  s.child.stdin.end(lines.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join(""));
  assert.equal(await s.closed, 0);
  const messages = s.out.text.trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(messages.map((m) => m.id), [1, 2]);
  assert.ok(messages[1].result.tools.length > 0);
});

for (const [how, leave] of [["closes its end", (s) => s.child.stdin.end()], ["is gone from both ends", (s) => { s.child.stdin.destroy(); s.child.stdout.destroy(); }], ["stops the server", (s) => s.child.kill("SIGTERM")]]) {
  test(`the client ${how} in the middle of a call: the command is killed and the server ends`, async (t) => {
    const p = place();
    const s = raw(t, [SERVE], p);
    await s.hello();
    s.send({ id: 1, method: "tools/call", params: { name: "recommend", arguments: { goal: "hang" } } });
    await until("the run began", () => p.lines("entry").length === 1);
    const pid = Number(p.lines("entry")[0].split(" ")[0]);
    assert.ok(alive(pid));
    leave(s);
    await until("the server is gone", () => s.child.exitCode !== null || s.child.signalCode !== null);
    await until("the command is gone", () => !alive(pid));
  });
}

test("a message under the size limit is answered; one over it ends the server and the command it was running, and nothing of it is repeated", async (t) => {
  const p = place();
  const s = raw(t, [SERVE], p);
  await s.hello();
  const MiB = 1024 * 1024;
  s.send({ id: 1, method: "tools/call", params: { name: "recommend", arguments: { goal: "z".repeat(MiB - 1000) } } });
  await until("an answer", () => s.out.text.includes('"id":1'));
  assert.match(s.out.text, /is longer than 1000 characters/);
  s.send({ id: 2, method: "tools/call", params: { name: "recommend", arguments: { goal: "hang" } } });
  await until("the run began", () => p.lines("entry").length === 1);
  const pid = Number(p.lines("entry")[0].split(" ")[0]);
  const before = s.out.text;
  s.child.stdin.on("error", () => {}); // it may be gone before all of it is written
  s.send({ id: 3, method: "tools/call", params: { name: "recommend", arguments: { goal: "z".repeat(MiB) } } });
  await until("the server is gone", () => s.out.code !== undefined);
  assert.equal(s.out.code, 0);
  await until("the command is gone", () => !alive(pid));
  assert.equal(s.out.text, before, "no answer to it, and none to the call that was running");
  assert.equal(p.lines("entry").length, 1);
  assert.equal(s.out.err, "sato-agent mcp: a message from the client could not be handled\n");
});

// ---------- the command ----------

test("`mcp` takes no word and no option, and is in the help and the command table", () => {
  const p = place();
  const kit = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", input: "", env: p.env });
  for (const args of [["mcp", "extra"], ["mcp", "--nope"], ["mcp", "--chain", "base"], ["mcp", "--json"], ["mcp", "--dry-run"], ["mcp", "\u2014dry-run"]]) {
    const r = kit(...args);
    assert.equal(r.status, 2, `${args}: ${r.stderr}`);
    if (!args.includes("--json")) assert.equal(r.stdout, "", args.join(" "));
  }
  const row = JSON.parse(kit("help", "--json").stdout).commands.find((c) => c.command === "mcp");
  assert.deepEqual([row.kind, COMMAND_MODULES.mcp], ["read", "research"]);
  assert.match(kit("help").stdout, /^ {2}mcp {2,}a local MCP server/m);
  const nothing = kit("mcp");
  assert.deepEqual([nothing.status, nothing.stdout], [0, ""], "a client that says nothing and leaves");
  assert.equal(fs.existsSync(p.home), false);
});
