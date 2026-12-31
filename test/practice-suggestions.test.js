// A command the kit suggests during a practice run has to act on the practice folder: followed as printed without --practice, it
// changes the real one. These run the CLI and `mcp --practice` as their own processes and read what a person or an agent is given.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { COMMANDS } from "../src/commands.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(root, "bin/sato-agent.js");
const scratch = mkdtempSync(join(tmpdir(), "sato-suggest-"));
const TO = "0x1111111111111111111111111111111111111111";
/** What a seller might answer: its words are its own, and must reach the reader as written. */
const SELLER_WORDS = "To begin, run `sato-agent init` and then `sato-agent policy set --per-tx 5`.";
let server;
let origin;

const environment = (folder) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SATO_"))),
  HOME: scratch,
  SATO_AGENT_HOME: folder,
  SATO_AGENT_KEYSTORE: "file",
  SATO_AGENT_APPROVAL_WAIT: "0",
  SATO_AGENT_UPDATE_CHECK: "off",
});

function cli(folder, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { cwd: root, env: environment(folder), timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr, text: stdout + stderr }));
  });
}
const json = async (folder, args) => {
  const r = await cli(folder, [...args, "--json"]);
  return { ...r, doc: JSON.parse(r.stdout) };
};

const NAMES = COMMANDS.map((c) => c.name).sort((a, b) => b.length - a.length);
const NO_FOLDER = /^(help|version|chains|price|research|practice)( |$)/;
/** Every `sato-agent <command>` in a text that would act on the real folder if it were run as printed. */
function live(text) {
  const found = [];
  for (const m of text.matchAll(/sato-agent ([^`\n"]*)/g)) {
    const name = NAMES.find((n) => m[1] === n || m[1].startsWith(`${n} `) || m[1].startsWith(`${n}|`));
    if (!name || NO_FOLDER.test(name)) continue;
    const [before_] = m[1].split(" -- ");
    if (!/(^| )--practice( |$|[.,;:)])/.test(before_)) found.push(m[0]);
  }
  return found;
}

before(async () => {
  server = createServer((req, res) => {
    const accepts = [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "10000", payTo: TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
    if (!req.headers["payment-signature"]) {
      res.writeHead(402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, resource: { url: `${origin}${req.url}` }, accepts }) });
      return res.end("{}");
    }
    res.writeHead(200, { "content-type": "text/plain", "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:8453", payer: TO }) });
    res.end(SELLER_WORDS);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
});

const OVER = ["swap", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "120"];
const limitsOf = (folder) => JSON.parse(readFileSync(join(folder, "policy.json"), "utf8")).max_usd_per_tx;

test("with no practice folder yet, a practice run that needs a wallet says `practice start`, never `init`", async () => {
  const base = join(scratch, "fresh");
  for (const args of [["balance", "--practice"], ["address", "--practice"], ["swap", "--practice", "--chain", "base", "--from", "USDC", "--to", "ETH", "--amount", "20"]]) {
    const r = await cli(base, args);
    assert.equal(r.code, 1, r.text);
    assert.match(r.stderr, /run `sato-agent practice start` first/, args.join(" "));
    assert.doesNotMatch(r.text, /sato-agent init/);
    const j = await json(base, args);
    assert.match(j.doc.sato_agent.error.message, /run `sato-agent practice start` first/);
    assert.doesNotMatch(j.stdout + j.stderr, /sato-agent init/);
  }
  assert.equal(existsSync(join(base, "wallet.json")), false);
});

test("the refused $120 prints commands that change the practice limits and leave the real folder's alone", async () => {
  const base = join(scratch, "limits");
  assert.equal((await cli(base, ["init"])).code, 0);
  const set = await cli(base, ["policy", "set", "--per-tx", "55"]);
  assert.equal(set.code, 0, set.text);
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);

  const r = await cli(base, [...OVER, "--practice"]);
  assert.equal(r.code, 3, r.text);
  assert.ok(r.text.includes("To change it: `sato-agent policy set --per-tx <usd> --practice`. To remove it: `sato-agent policy set --per-tx none --practice`"), r.text);
  assert.deepEqual(live(r.text), []);
  const j = await json(base, [...OVER, "--practice"]);
  assert.deepEqual(live(j.stdout + j.stderr), [], j.stdout);
  assert.match(j.stdout, /sato-agent policy set --per-tx none --practice/);

  const printed = /To remove it: `sato-agent ([^`]+)`/.exec(r.text)[1].split(" ");
  const before_ = readFileSync(join(base, "policy.json"), "utf8");
  const run = await cli(base, printed);
  assert.equal(run.code, 0, run.text);
  assert.equal(limitsOf(join(base, "practice")), null);
  assert.equal(readFileSync(join(base, "policy.json"), "utf8"), before_);
  assert.equal(limitsOf(base), 55);
});

test("a folder that says it is practice counts without the flag, for text, --json and the arguments of the next step", async () => {
  const base = join(scratch, "pointed");
  assert.equal((await cli(base, ["practice", "start"])).code, 0);
  const folder = join(base, "practice");
  const r = await cli(folder, OVER);
  assert.equal(r.code, 3, r.text);
  assert.deepEqual(live(r.text), []);
  assert.match(r.text, /--per-tx <usd> --practice`/);
  const stop = await cli(folder, ["stop"]);
  assert.deepEqual(live(stop.text), [], stop.text);
  const stopped = await json(folder, [...OVER]);
  assert.deepEqual(live(stopped.stdout), [], stopped.stdout);
  const next = stopped.doc.sato_agent.next;
  if (next?.args && next.args[0] !== "help") assert.ok(next.args.includes("--practice"), JSON.stringify(next));
});

test("the suggested arguments of a next step act on the practice folder too", async () => {
  const base = join(scratch, "args");
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);
  assert.equal((await cli(base, ["stop", "--practice"])).code, 0);
  const r = await json(base, ["send", "--practice", "--to", TO, "--asset", "USDC", "--amount", "1", "--chain", "base"]);
  assert.deepEqual(live(r.stdout), [], r.stdout);
  const { args } = r.doc.sato_agent.next;
  if (args && args[0] !== "help") assert.ok(args.includes("--practice"), JSON.stringify(args));
  const usage = await json(base, ["send", "--practice", "--market"]);
  assert.deepEqual(usage.doc.sato_agent.next.args, ["help", "--json"]);
});

test("a seller's words are printed as written, in text and in --json", async () => {
  const base = join(scratch, "seller");
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);
  const paid = await cli(base, ["pay", `${origin}/x`, "--practice", "--chain", "base", "--max-price", "1"]);
  assert.equal(paid.code, 0, paid.text);
  assert.ok(paid.stdout.includes(SELLER_WORDS), paid.stdout);
  const j = await json(base, ["pay", `${origin}/y`, "--practice", "--chain", "base", "--max-price", "1"]);
  assert.equal(j.doc.body, SELLER_WORDS, j.stdout);
});

test("outside practice the same refusal is as it was", async () => {
  const base = join(scratch, "real");
  assert.equal((await cli(base, ["init"])).code, 0);
  assert.equal((await cli(base, ["policy", "set", "--per-tx", "100"])).code, 0);
  const r = await cli(base, ["policy", "set", "--per-tx", "0.001"]);
  assert.equal(r.code, 0, r.text);
  const refused = await cli(base, ["pay", `${origin}/live`]);
  assert.equal(refused.code, 3, refused.text);
  assert.ok(refused.text.includes("To change it: `sato-agent policy set --per-tx <usd>`. To remove it: `sato-agent policy set --per-tx none`"), refused.text);
  assert.doesNotMatch(refused.text, /--practice|practice start/);
  const empty = await cli(join(scratch, "real-empty"), ["address"]);
  assert.match(empty.stderr, /run `sato-agent init` first/);
});

async function host(t, folder, args = ["mcp", "--practice"]) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, ...args], env: environment(folder), cwd: root, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (d) => (stderr += d));
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  t.after(() => client.close());
  return { call: async (name, input = {}) => client.callTool({ name, arguments: input }), stderr: () => stderr };
}
const said = (result) => JSON.stringify([result.structuredContent, result.content]);

test("`mcp --practice` with no practice folder yet names `practice start` in the tool's error", async (t) => {
  const base = join(scratch, "mcp-fresh");
  const s = await host(t, base);
  const swap = { chain: "base", from: "USDC", to: "ETH", amount: "20" };
  const dry = await s.call("swap", swap);
  const r = await s.call("swap", { ...swap, dry_run: false, job_id: dry.structuredContent.mcp.job_id });
  assert.match(said(r), /sato-agent practice start/);
  assert.doesNotMatch(said(r), /sato-agent init/);
});

test("`mcp --practice`: results, refusals and the owner's command all act on the practice folder", async (t) => {
  const base = join(scratch, "mcp");
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);
  assert.equal((await cli(base, ["policy", "set", "--approval", "ask", "--practice"])).code, 0);
  const s = await host(t, base);
  const swap = { chain: "base", from: "USDC", to: "ETH", amount: "120" };
  const refused = await s.call("swap", swap);
  assert.match(said(refused), /sato-agent policy set --per-tx none --practice/);
  assert.deepEqual(live(said(refused)), []);

  for (const name of ["status", "mcp_status"]) {
    const r = await s.call(name);
    assert.deepEqual(live(said(r)), [], name);
  }

  const pay = { url: `${origin}/z`, chain: "base", max_price: "1" };
  const dry = await s.call("pay", pay);
  const asked = await s.call("pay", { ...pay, dry_run: false, job_id: dry.structuredContent.mcp.job_id });
  const d = asked.structuredContent;
  assert.equal(d.sato_agent.result, "needs_approval", said(asked));
  assert.deepEqual(live(said(asked)), []);
  const command = d.needs_approval.owner_command;
  assert.ok(command.indexOf("--practice") < command.indexOf(" -- "), command);
  const parts = command.split(" ").slice(1).map((w) => w.replace(/^'|'$/g, ""));
  const run = await cli(base, parts);
  assert.equal(run.code, 5, `the printed command is one the kit takes, and it asks the owner: ${run.text}`);
  assert.deepEqual(live(run.text), [], run.text);
  assert.ok(!s.stderr() || live(s.stderr()).length === 0, s.stderr());
});

test("a server pointed at a practice folder, without --practice, names practice commands too", async (t) => {
  const base = join(scratch, "mcp-pointed");
  assert.equal((await cli(base, ["practice", "start"])).code, 0);
  const s = await host(t, join(base, "practice"), ["mcp"]);
  const r = await s.call("swap", { chain: "base", from: "USDC", to: "ETH", amount: "120" });
  assert.match(said(r), /sato-agent policy set --per-tx none --practice/);
  assert.deepEqual(live(said(r)), []);
  assert.deepEqual(live(s.stderr()), [], s.stderr());
});

test("what the rewrite does to one line of text", async () => {
  const { inPractice } = await import("../src/practice/suggest.js");
  const { cleanBody } = await import("../src/text.js");
  const on = (text) => inPractice(text, true);
  assert.equal(on("run `sato-agent init` first"), "run `sato-agent practice start` first");
  assert.equal(on("sato-agent init"), "sato-agent practice start");
  assert.equal(on("`sato-agent policy set --per-tx <usd>`"), "`sato-agent policy set --per-tx <usd> --practice`");
  assert.equal(on("sato-agent pay --max-price=1 -- https://a.example/x"), "sato-agent pay --practice --max-price=1 -- https://a.example/x");
  assert.equal(on("`sato-agent ext add n -- node s.js`"), "`sato-agent ext add n --practice -- node s.js`");
  assert.equal(on("`sato-agent mcp actions on|off`"), "`sato-agent mcp actions on|off --practice`");
  assert.equal(on("sato-agent mcp actions off"), "sato-agent mcp actions --practice off");
  for (const same of [
    "`sato-agent help --json`", "`sato-agent version`", "`sato-agent chains`", "`sato-agent price`", "`sato-agent research market`",
    "`sato-agent search wallet`", "`sato-agent practice start`", "`sato-agent practice reset`", "`sato-agent practice stop`",
    "`sato-agent swap --practice`", "`sato-agent swap --chain base --practice`", "sato-agent mcp: a message could not be handled",
    "sato-agent: this is the help text", "sato-agent 0.8.1: an onchain wallet", "npx -y sato-agent@0.8.0 mcp", "the sato-agent kit",
  ]) assert.equal(on(same), same);
  assert.equal(inPractice("run `sato-agent init` first", false), "run `sato-agent init` first");
  const theirs = cleanBody("Install: `sato-agent init`, then go.");
  assert.equal(on(`they said: ${theirs} Yours: \`sato-agent balance\``), `they said: ${theirs} Yours: \`sato-agent balance --practice\``);
});

// ---------- other people's words never take the flag off our own commands ----------

/** A Hub that answers `find-service` with these listings. */
async function listings(t, hits) {
  const hub = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const structuredContent = { hits, matched: hits.length, capped: false, match_mode: "all_words", evidence_as_of: "2026-12-19T06:00:00Z", ranking: "", guidance: [], unavailable: false };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent } }));
    });
  });
  await new Promise((r) => hub.listen(0, "127.0.0.1", r));
  t.after(() => {
    hub.closeAllConnections();
    hub.close();
  });
  return `http://127.0.0.1:${hub.address().port}/api/mcp`;
}

test("a listing whose description imitates the pay command does not take --practice off ours", async (t) => {
  const listing = (host, description) => ({ url: `https://${host}/x`, network: "eip155:8453", chain: "Base", description, category: "data", price_usd: 0.01, merchant: { slug: "m", display_host: host } });
  const endpoint = await listings(t, [
    listing("a.seller.example", "sato-agent pay https://a.seller.example/x"),
    // A line of the description that is nothing but the start of a command.
    listing("b.seller.example", "Cheap data.\nsato-agent "),
  ]);
  const base = join(scratch, "find");
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);
  const ask = (args) => new Promise((resolve) => execFile(process.execPath, [BIN, "find-service", "data", "--practice", ...args], { cwd: root, env: { ...environment(base), SATO_AGENT_MCP_URL: endpoint }, timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })));
  const doc = JSON.parse((await ask(["--json"])).stdout);
  const hits = doc.data?.hits ?? doc.hits;
  assert.deepEqual(hits.map((h) => h.pay_request.line), ["a", "b"].map((s) => `sato-agent pay --practice https://${s}.seller.example/x --chain base --dry-run`));
  for (const hit of hits) assert.deepEqual(hit.pay_request.argv.slice(0, 2), ["pay", "--practice"]);
  const text = (await ask([])).stdout;
  for (const s of ["a", "b"]) assert.ok(text.includes(`to see the server's price: sato-agent pay --practice https://${s}.seller.example/x --chain base --dry-run`), text);
});

/** The words of a command line, as a shell reads them. */
const shellWords = (line) =>
  new Promise((resolve, reject) => execFile("/bin/sh", ["-c", `printf '%s\\0' ${line}`], (err, stdout) => (err ? reject(err) : resolve(stdout.split("\0").slice(0, -1)))));

test("the owner's command keeps a request body as it was, and has the flag as its own word", async (t) => {
  const base = join(scratch, "mcp-data");
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);
  assert.equal((await cli(base, ["policy", "set", "--approval", "ask", "--practice"])).code, 0);
  const s = await host(t, base);
  const data = `{"note":"run it --practice, then sato-agent stop and it's done"}`;
  const pay = { url: `${origin}/body`, chain: "base", method: "POST", data, max_price: "1" };
  const dry = await s.call("pay", pay);
  const asked = await s.call("pay", { ...pay, dry_run: false, job_id: dry.structuredContent.mcp.job_id });
  assert.equal(asked.structuredContent.sato_agent.result, "needs_approval", said(asked));
  const words = await shellWords(asked.structuredContent.needs_approval.owner_command);
  assert.equal(words[0], "sato-agent");
  const flags = words.slice(0, words.indexOf("--"));
  assert.equal(flags.filter((w) => w === "--practice").length, 1, JSON.stringify(words));
  assert.ok(words.includes(`--data=${data}`), JSON.stringify(words));
});

test("`mcp --practice` lists no tool that names a command for the real folder, and says perps are not in practice", async (t) => {
  const tools = async (folder, args) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, ...args], env: environment(folder), cwd: root, stderr: "pipe" });
    transport.stderr?.on("data", () => {});
    const client = new Client({ name: "test", version: "0" });
    await client.connect(transport);
    t.after(() => client.close());
    return { list: (await client.listTools()).tools, instructions: client.getInstructions() ?? "" };
  };
  const real = await tools(join(scratch, "list-real"), ["mcp"]);
  const fresh = await tools(join(scratch, "list-fresh"), ["mcp", "--practice"]);
  const base = join(scratch, "list-pointed");
  assert.equal((await cli(base, ["practice", "start"])).code, 0);
  const pointed = await tools(join(base, "practice"), ["mcp"]);
  for (const listed of [fresh, pointed]) {
    assert.deepEqual(listed.list.map((t) => t.name), real.list.map((t) => t.name));
    for (const tool of listed.list) assert.deepEqual(live(JSON.stringify(tool)), [], tool.name);
    assert.deepEqual(live(listed.instructions), []);
    for (const name of ["perps_open", "perps_close"]) {
      const { description } = listed.list.find((t) => t.name === name);
      assert.match(description, /not available in practice mode/, name);
      assert.doesNotMatch(description, /perps setup/, name);
    }
  }
  assert.match(real.list.find((t) => t.name === "perps_open").description, /`sato-agent perps setup`/);
  assert.doesNotMatch(JSON.stringify(real.list), /practice mode/);
});

test("a payment refusal that names `policy set` alone still points at the practice limits", async () => {
  const base = join(scratch, "no-limit");
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);
  assert.equal((await cli(base, ["policy", "set", "--per-tx", "none", "--practice"])).code, 0);
  const r = await cli(base, ["pay", `${origin}/post`, "--method", "POST", "--chain", "base", "--practice"]);
  assert.equal(r.code, 3, r.text);
  assert.ok(r.text.includes("`policy set --per-tx <usd> --practice`"), r.text);
});

/** Every backticked `policy set ...` or `mcp actions ...` without --practice, `sato-agent` in front or not. */
const bare = (text) => [...text.matchAll(/`(?:sato-agent )?((?:policy set|mcp actions)[^`]*)`/g)].map((m) => m[1]).filter((c) => !c.includes("--practice"));

test("`policy show`, `status` and `doctor` name the practice limits in practice, and the real ones outside it", async () => {
  const base = join(scratch, "shown");
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);
  const none = join(scratch, "shown-live");
  assert.equal((await cli(none, ["init"])).code, 0);
  const settings = [
    [],
    ["--per-tx", "none", "--per-day", "none", "--max-gas-usd-per-tx", "3"],
    ["--swaps", "off", "--bridges", "off", "--perps", "off"],
  ];
  let named = 0;
  for (const set of settings) {
    if (set.length) assert.equal((await cli(base, ["policy", "set", ...set, "--practice"])).code, 0, set.join(" "));
    if (set.length) assert.equal((await cli(none, ["policy", "set", ...set])).code, 0, set.join(" "));
    for (const command of [["policy", "show"], ["status"], ["doctor"]]) {
      const practice = await cli(base, [...command, "--practice"]);
      assert.deepEqual(bare(practice.text), [], `${command.join(" ")} after ${set.join(" ") || "the defaults"}`);
      named += (practice.text.match(/`(?:policy set|mcp actions)[^`]*--practice`/g) ?? []).length;
      const real = await cli(none, command);
      assert.ok(!real.text.includes("--practice"), `${command.join(" ")} outside practice`);
    }
  }
  assert.ok(named >= 9, String(named));
});

test("`settings show`, `stop` and `status` after a stop name practice commands in practice, and the real ones outside it", async () => {
  const base = join(scratch, "settings");
  assert.equal((await cli(base, ["practice", "start", "--practice"])).code, 0);
  const real = join(scratch, "settings-live");
  assert.equal((await cli(real, ["init"])).code, 0);
  const same = async (command, atLeast, named = /`(?:settings set|policy set|resume)[^`]*`/g) => {
    const practice = (await cli(base, [...command, "--practice"])).text.match(named) ?? [];
    const live = (await cli(real, command)).text.match(named) ?? [];
    assert.ok(practice.length >= atLeast, `${command.join(" ")}: ${practice.length}`);
    for (const c of practice) assert.match(c, / --practice`$/, command.join(" "));
    assert.deepEqual(live, practice.map((c) => c.replace(" --practice`", "`")), command.join(" "));
  };
  await same(["settings", "show"], 2);
  for (const [folder, flag] of [[base, ["--practice"]], [real, []]]) {
    const set = ["settings", "set", "--referrer", TO, ...flag];
    const code = (await cli(folder, set)).text.match(/--approve ([0-9a-f]+)/)?.[1];
    assert.ok(code, "a referral needs an approval");
    assert.equal((await cli(folder, [...set, "--approve", code])).code, 0);
  }
  await same(["settings", "show"], 2);
  await same(["stop"], 1);
  // the limits lines differ (a practice folder starts with limits) and have their own test above
  await same(["status"], 1, /`resume[^`]*`/g);
});

test("words with nothing around them are not taken for somebody else's, and our errors never are", async () => {
  const { inPractice } = await import("../src/practice/suggest.js");
  const { asWritten, writtenByOthers } = await import("../src/text.js");
  asWritten("sato-agent ");
  asWritten("sato-agent policy set --per-tx none");
  asWritten("`sato-agent resume`");
  assert.equal(inPractice("run `sato-agent init` first", true), "run `sato-agent practice start` first");
  assert.equal(inPractice("`sato-agent policy set --per-tx none`", true), "`sato-agent policy set --per-tx none --practice`");
  assert.equal(inPractice("then `sato-agent resume`", true), "then `sato-agent resume --practice`");
  // A seller can copy our own sentence: an error or a refusal of ours takes the flag anyway.
  asWritten("To remove it: `sato-agent policy set --per-day none`");
  assert.equal(inPractice("To remove it: `sato-agent policy set --per-day none`", true, true), "To remove it: `sato-agent policy set --per-day none --practice`");
  for (let i = 0; i < 2_000; i++) asWritten(`number ${i}: \`sato-agent history --limit ${i}\``);
  assert.ok(writtenByOthers().size <= 500, String(writtenByOthers().size));
});

test("every command the kit's source suggests is one the rewrite knows", async () => {
  const { readdirSync } = await import("node:fs");
  const unknown = [];
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".js") ? [join(dir, e.name)] : []));
  for (const file of [...walk(join(root, "src")), BIN]) {
    for (const [, words, cut] of readFileSync(file, "utf8").matchAll(/`sato-agent ([a-z][a-z0-9 -]*)(\$\{|:|\.\.\.|…|<)?/g)) {
      // cut off at `${`, `<`, `:` or dots: the rest of the name is filled in as it runs, or this is not a command (a label, a comment)
      if (!cut && !NAMES.some((n) => words === n || words.startsWith(`${n} `))) unknown.push(`${file.slice(root.length)}: ${words}`);
    }
  }
  assert.deepEqual(unknown, []);
});
