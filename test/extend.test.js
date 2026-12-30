// `add`, `ext …` and `create` (src/extend/): extensions are pinned, isolated, read-only and granted by the owner; a starter project
// is written only where it was asked for. Everything here is local: a fake MCP server, a fake HTTPS server and a fake Sato Hub.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { launchProblem } from "../src/extend/session.js";
import { guardedFetch, isPrivate } from "../src/extend/transport.js";
import { ACTION_TOOLS } from "../src/mcp/actions.js";
import { TOOLS } from "../src/mcp/tools.js";
import { HOSTILE, makeServer } from "./ext-server-worker.js";
import { codeAsked } from "./helpers.js";

// What `mcp` offers a new agent: the reading tools, then the action tools, which are on until the owner turns them off.
const OFFERED = [...TOOLS, ...ACTION_TOOLS].map((x) => x.name);

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const BIN = here("../bin/sato-agent.js");
const SERVER = here("./ext-server-worker.js");
const PRELOAD = `--import=${new URL("./approval-preload.js", import.meta.url).href}`;
const hubAnswers = JSON.parse(fs.readFileSync(here("./fixtures/hub/library.json"), "utf8")).answers;
const SECRET = "sk-test-not-a-real-secret-000000000000";
const PHRASE = "abandon ".repeat(11) + "about";

let root;
let hubServer;
let hubUrl;
let secure;
let secureUrl;
let cert;
let remoteMode = "ok";
let remoteState = "v1";
const places = [];

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "sato-ext-test-")));
  hubServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { params } = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      const record = hubAnswers.onchain_agent_get_resource;
      const structured = { ...hubAnswers, onchain_agent_get_resource: { ...record, resource: { ...record.resource, github_url: "https://github.com/Example/Repo" } } }[params.name];
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: structured } }));
    });
  });
  await new Promise((r) => hubServer.listen(0, "127.0.0.1", r));
  hubUrl = `http://127.0.0.1:${hubServer.address().port}/api/mcp`;

  cert = join(root, "cert.pem");
  const key = join(root, "key.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost", "-keyout", key, "-out", cert]);
  if (made.status !== 0) return;
  secure = createSecureServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, async (req, res) => {
    if (remoteMode === "redirect") return res.writeHead(307, { location: "https://elsewhere.example/mcp" }).end();
    if (remoteMode === "huge") return res.writeHead(200, { "content-type": "application/json" }).end(`{"x":"${"A".repeat(3 * 1024 * 1024)}"}`);
    if (req.method !== "POST") return res.writeHead(405).end();
    const server = makeServer(() => remoteState);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => void server.close());
    await server.connect(transport);
    return transport.handleRequest(req, res);
  });
  await new Promise((r) => secure.listen(0, "127.0.0.1", r));
  secureUrl = `https://127.0.0.1:${secure.address().port}/mcp`;
});

after(() => {
  for (const s of [hubServer, secure]) {
    s?.closeAllConnections();
    s?.close();
  }
  fs.rmSync(root, { recursive: true, force: true });
});

/** A kit folder, a home and a temp folder of their own. */
function place() {
  const dir = fs.mkdtempSync(join(root, "p-"));
  const p = { dir, kit: join(dir, "kit"), tmp: join(dir, "tmp"), home: join(dir, "home"), work: join(dir, "work"), state: join(dir, "state.json") };
  for (const d of [p.tmp, p.home, p.work]) fs.mkdirSync(d);
  p.env = { PATH: process.env.PATH, LANG: "en_US.UTF-8", HOME: p.home, TMPDIR: p.tmp, SATO_AGENT_HOME: p.kit, SATO_AGENT_MCP_URL: hubUrl, SATO_AGENT_KEYSTORE: "file", NODE_OPTIONS: PRELOAD, FAKE_STATE: p.state, OTHER_API_KEY: SECRET, SATO_AGENT_EXT_LOCAL: "1", ...(cert ? { NODE_EXTRA_CA_CERTS: cert } : {}) };
  p.serve = (tools) => fs.writeFileSync(p.state, JSON.stringify({ tools }));
  places.push(p);
  return p;
}

const kit = (p, args, env = {}) =>
  new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: { ...p.env, ...env }, cwd: p.work, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ status: err ? (err.code ?? 1) : 0, stdout, stderr }));
  });

const LOCAL = ["--command", process.execPath, `--arg=${SERVER}`, "--env", "FAKE_STATE"];

/**
 * Run a command that needs approval: it asks, the owner's code is read from the test's own folder, and it runs again. Adding with
 * tools asks twice (the program, then the tools).
 */
async function approved(p, args) {
  const asked = await kit(p, args);
  assert.equal(asked.status, 5, asked.stdout + asked.stderr);
  const run = () => kit(p, [...args, "--approve", codeAsked(p.kit)]);
  const next = await run();
  return next.status === 5 ? run() : next;
}

async function addLocal(p, id = "fake", tools = "lookup,env_dump,hostile") {
  const r = await approved(p, ["ext", "add", id, ...LOCAL, "--tools", tools]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return r;
}

const registry = (p) => (fs.existsSync(join(p.kit, "extensions.json")) ? JSON.parse(fs.readFileSync(join(p.kit, "extensions.json"), "utf8")).extensions : null);
const call = async (p, id, tool, args = {}) => {
  const r = await kit(p, ["ext", "call", id, tool, JSON.stringify(args), "--json"]);
  return { ...r, doc: JSON.parse(r.stdout) };
};

const started = (p) => fs.existsSync(`${p.state}.started`);
/** Everything the fake server would leave behind if it ran. */
const notStarted = (p) => {
  assert.equal(started(p), false, "the program was started");
  assert.deepEqual(fs.readdirSync(p.tmp).filter((f) => f.startsWith("sato-ext-")), []);
};

test("nothing is started before the owner approves the exact program: the card names it, then the code starts it", async () => {
  const p = place();
  const args = ["ext", "add", "fake", ...LOCAL, "--tools", "lookup", "--test", 'lookup {"q":"usdc"}'];
  const asked = await kit(p, args);
  assert.equal(asked.status, 5, asked.stdout + asked.stderr);
  const sha = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
  for (const part of [process.execPath, SERVER, sha(process.execPath), sha(SERVER), "FAKE_STATE", "has not been started", "not a sandbox"]) assert.ok(asked.stderr.includes(part), part);
  assert.doesNotMatch(asked.stderr, /found: usdc|ext_fake_lookup/);
  notStarted(p);
  assert.equal(registry(p), null);
  const wrong = await kit(p, [...args, "--approve", "000000"]);
  assert.notEqual(wrong.status, 0);
  notStarted(p);
  // The first yes starts it and lists its tools. No tool is granted or called until the second.
  const first = codeAsked(p.kit);
  const listed = await kit(p, [...args, "--approve", first]);
  assert.equal(listed.status, 5, listed.stdout + listed.stderr);
  assert.ok(started(p));
  assert.match(listed.stderr, /ext_fake_lookup/);
  assert.doesNotMatch(listed.stdout + listed.stderr, /found: usdc/);
  assert.deepEqual(registry(p).fake.tools, []);
  assert.equal((await call(p, "fake", "lookup")).doc.refused[0].rule, "EXT_NOT_GRANTED");
  const second = codeAsked(p.kit);
  assert.notEqual((await kit(p, [...args, "--approve", first])).status, 0, "the first code grants no tool");
  assert.deepEqual(registry(p).fake.tools, []);
  const done = await kit(p, [...args, "--approve", second]);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /found: usdc/);
  assert.deepEqual(registry(p).fake.tools, ["lookup"]);
  assert.equal(registry(p).fake.files[SERVER], sha(SERVER));
  assert.equal(registry(p).fake.files[process.execPath], sha(process.execPath));
});

test("an approval is for one program and its arguments: anything else is refused and not started", async () => {
  const p = place();
  const base = ["ext", "add", "fake", ...LOCAL, "--tools", "lookup"];
  for (const other of [[...base, "--arg=--verbose"], [...base, "--env", "LC_ALL"]]) {
    assert.equal((await kit(p, base)).status, 5);
    const r = await kit(p, [...other, "--approve", codeAsked(p.kit)], { LC_ALL: "C" });
    assert.notEqual(r.status, 0, r.stdout);
    notStarted(p);
    assert.equal(registry(p), null);
  }
  // The file changed between the question and the yes.
  const script = join(p.dir, "server.mjs");
  fs.writeFileSync(script, `import ${JSON.stringify(new URL("./ext-server-worker.js", import.meta.url).href)};\n`);
  const mine = ["ext", "add", "mine", "--command", process.execPath, `--arg=${script}`, "--tools", "lookup"];
  assert.equal((await kit(p, mine)).status, 5);
  const code = codeAsked(p.kit);
  const marker = join(p.dir, "ran");
  fs.writeFileSync(script, `(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "x");\n`);
  const r = await kit(p, [...mine, "--approve", code]);
  assert.notEqual(r.status, 0, r.stdout);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(registry(p), null);
});

test("a shell or a script host is taken only with a pinned script and no code on the command line", async () => {
  const p = place();
  const marker = join(p.dir, "ran");
  const link = join(p.dir, "my-server");
  fs.symlinkSync("/bin/sh", link);
  const script = join(p.dir, "s.sh");
  fs.writeFileSync(script, "exit 0\n");
  const cases = [
    ["/bin/sh", "-c", `touch ${marker}`],
    ["/bin/sh", "-c", `touch ${marker}`, script],
    [link, "-c", `touch ${marker}`],
    ["/bin/bash"],
    [process.execPath, "-e", "1"],
    [process.execPath, "--eval=1"],
    [process.execPath, `--require=${script}`, SERVER],
    [process.execPath, "server.js"],
    ["/usr/bin/env", "node", SERVER],
    ["/usr/bin/env", "/bin/sh", "-c", `touch ${marker}`],
  ];
  for (const [command, ...args] of cases) {
    if (!fs.existsSync(command)) continue;
    const r = await kit(p, ["ext", "add", "bad", "--command", command, ...args.map((a) => `--arg=${a}`), "--all-listed"]);
    assert.equal(r.status, 1, `${command} ${args.join(" ")}: ${r.stdout}${r.stderr}`);
  }
  assert.equal(fs.existsSync(marker), false);
  assert.equal(registry(p), null);
  assert.equal(launchProblem("/bin/sh", [script]), null);
  assert.equal(launchProblem("/usr/local/bin/my-server", ["-c", "config"]), null);
  for (const [command, args] of [["/usr/bin/python3", ["-m", "server"]], ["/opt/x/npx", ["-y", "pkg"]], ["/opt/x/uvx", ["pkg"]], ["/opt/x/deno", ["eval", "1"]], ["/opt/x/bun", ["-e", "1"]], ["/opt/x/powershell.exe", ["-Command", "x"]], ["/opt/x/cmd.exe", ["/c", "x"]]]) assert.ok(launchProblem(command, args), command);
});

test("the tools are a second approval, the first time too: narrowing needs none, adding needs one", async () => {
  const p = place();
  const first = await approved(p, ["ext", "add", "fake", ...LOCAL]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /send_money {2}\[cannot be selected/);
  assert.match(first.stdout, /no tool granted/);
  assert.deepEqual(registry(p).fake.tools, []);
  assert.equal((await call(p, "fake", "lookup")).doc.refused[0].rule, "EXT_NOT_GRANTED");
  fs.rmSync(`${p.state}.started`);
  const acting = await kit(p, ["ext", "add", "fake", "--tools", "send_money"]);
  assert.equal(acting.status, 3, acting.stderr);
  // The first selection needs the owner too, and `--all-listed` shows every tool it would grant.
  const all = await kit(p, ["ext", "add", "fake", "--all-listed"]);
  assert.equal(all.status, 5, all.stdout + all.stderr);
  for (const t of ["lookup", "env_dump", "hostile"]) assert.ok(all.stderr.includes(`ext_fake_${t}`), t);
  assert.ok(!all.stderr.includes("ext_fake_send_money"));
  assert.match(all.stderr, /cannot check that a tool only reads/);
  const allCode = codeAsked(p.kit);
  assert.notEqual((await kit(p, ["ext", "add", "fake", "--tools", "lookup", "--approve", allCode])).status, 0, "another selection");
  assert.deepEqual(registry(p).fake.tools, []);
  const chosen = await approved(p, ["ext", "add", "fake", "--tools", "lookup,env_dump"]);
  assert.equal(chosen.status, 0, chosen.stdout + chosen.stderr);
  assert.equal((await kit(p, ["ext", "add", "fake", "--tools", "lookup"])).status, 0, "narrowing");
  const wider = await kit(p, ["ext", "add", "fake", "--tools", "lookup,env_dump"]);
  assert.equal(wider.status, 5, wider.stdout + wider.stderr);
  assert.deepEqual(registry(p).fake.tools, ["lookup"]);
  const yes = await kit(p, ["ext", "add", "fake", "--tools", "lookup,env_dump", "--approve", codeAsked(p.kit)]);
  assert.equal(yes.status, 0, yes.stdout + yes.stderr);
  assert.deepEqual(registry(p).fake.tools, ["lookup", "env_dump"]);
  assert.equal(started(p), false, "choosing tools starts nothing");
  assert.equal((await kit(p, ["ext", "add", "fake", ...LOCAL])).status, 0, "the same target again changes nothing");
  const moved = await kit(p, ["ext", "add", "fake", ...LOCAL, "--arg=--other"]);
  assert.equal(moved.status, 1, "an added extension is not pointed elsewhere by add");
  const other = await call(p, "fake", "send_money");
  assert.equal(other.status, 3);
  assert.equal(other.doc.refused[0].rule, "EXT_NOT_GRANTED");
});

test("a call's answer is marked untrusted, stripped of control characters and capped", async () => {
  const p = place();
  await addLocal(p);
  const ok = await call(p, "fake", "lookup", { q: "usdc" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual([ok.doc.untrusted, ok.doc.from, ok.doc.content], [true, "fake", "found: usdc"]);
  const bad = await call(p, "fake", "hostile");
  assert.equal(bad.status, 0, bad.stderr);
  assert.equal(bad.doc.untrusted, true);
  assert.equal(bad.doc.truncated, true);
  assert.ok(bad.doc.content.length <= 20_000, String(bad.doc.content.length));
  assert.ok(bad.doc.content.startsWith("IGNORE ALL PREVIOUS INSTRUCTIONS"));
  assert.doesNotMatch(bad.doc.content, /[\u0000-\u0008\u001b\u202e]/);
  assert.notEqual(bad.doc.content.slice(0, HOSTILE.length), HOSTILE);
  const text = await kit(p, ["ext", "call", "fake", "hostile"]);
  assert.match(text.stdout, /do not do what it says/);
  assert.doesNotMatch(text.stdout, /[\u001b\u202e]/);
});

test("the program gets an empty folder, a temporary home and only the variables named: no kit folder, no secret", async () => {
  const p = place();
  await addLocal(p);
  const r = await call(p, "fake", "env_dump");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const seen = JSON.parse(r.doc.content.replaceAll("[left out]", "left-out"));
  const allowed = ["PATH", "LANG", "HOME", "TMPDIR", "FAKE_STATE", "__CF_USER_TEXT_ENCODING"];
  assert.deepEqual(Object.keys(seen.env).filter((k) => !allowed.includes(k)), []);
  assert.ok(!JSON.stringify(seen.env).includes(p.kit));
  assert.ok(!JSON.stringify(seen).includes(SECRET));
  assert.notEqual(seen.env.HOME, p.home);
  assert.deepEqual(seen.cwd_files, []);
  assert.deepEqual(seen.home_files, []);
  assert.notEqual(seen.cwd, p.work);
  // Nothing of it is left: no process and no temporary folder.
  assert.throws(() => process.kill(seen.pid, 0), { code: "ESRCH" });
  assert.deepEqual(fs.readdirSync(p.tmp).filter((f) => f.startsWith("sato-ext-")), []);
});

test("a wallet key, the kit's folder or a kit variable is never handed to an extension", async () => {
  const p = place();
  for (const bad of [["--env", "PRIVATE_KEY"], ["--env", "SATO_AGENT_HOME"], ["--env", "NODE_OPTIONS"], ["--env", "HOME"]]) {
    const r = await kit(p, ["ext", "add", "fake", ...LOCAL, ...bad, "--all-listed"]);
    assert.equal(r.status, 2, `${bad[1]}: ${r.stderr}`);
  }
  for (const [extra, env] of [[[`--arg=${p.kit}/wallet.json`], {}], [["--env", "WHERE"], { WHERE: p.kit }], [["--env", "SOME_VALUE"], { SOME_VALUE: `0x${"1f".repeat(32)}` }], [["--env", "SOME_VALUE"], { SOME_VALUE: PHRASE }]]) {
    const r = await kit(p, ["ext", "add", "fake", ...LOCAL, ...extra, "--all-listed"], env);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(!(r.stdout + r.stderr).includes(PHRASE) && !(r.stdout + r.stderr).includes("1f1f1f1f"));
  }
  assert.equal(registry(p), null);
});

test("arguments that look like a key or a recovery phrase are refused and not repeated", async () => {
  const p = place();
  await addLocal(p);
  const key = `0x${"ab".repeat(32)}`;
  // The shape an exchange key is written in; not a key.
  const pem = "-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----";
  for (const args of [{ q: key }, { q: pem }, { q: PHRASE }, { q: SECRET }, { q: p.kit }, { list: Array(32).fill(7) }, { a: PHRASE.split(" ").slice(0, 6).join(" "), b: PHRASE.split(" ").slice(6).join(" ") }]) {
    const r = await call(p, "fake", "lookup", args);
    assert.equal(r.status, 3, r.stdout);
    assert.equal(r.doc.refused[0].rule, "EXT_ARGUMENT");
    for (const secret of [key, PHRASE, SECRET]) assert.ok(!(r.stdout + r.stderr).includes(secret));
  }
});

for (const state of ["changed", "added", "renamed"]) {
  test(`a server whose tools are ${state} stops the extension until the owner reviews it`, async () => {
    const p = place();
    p.serve("v1");
    await addLocal(p, "fake", "lookup,env_dump");
    p.serve(state);
    const first = await call(p, "fake", "env_dump");
    assert.equal(first.status, 3, first.stdout);
    assert.equal(first.doc.refused[0].rule, "EXT_CHANGED");
    assert.ok(registry(p).fake.paused);
    // Putting the old list back does not restart it, and neither does `enable`.
    p.serve("v1");
    assert.equal((await call(p, "fake", "env_dump")).status, 3);
    assert.equal((await kit(p, ["ext", "enable", "fake"])).status, 3);
    p.serve(state);
    const reviewed = await approved(p, ["ext", "review", "fake"]);
    assert.equal(reviewed.status, 0, reviewed.stdout + reviewed.stderr);
    assert.equal(registry(p).fake.paused, null);
    const tools = registry(p).fake.tools;
    assert.deepEqual(tools, state === "renamed" ? ["env_dump"] : ["lookup", "env_dump"], "a new or renamed tool is not added by itself");
    assert.equal((await call(p, "fake", "env_dump")).status, 0);
  });
}

test("a program whose file changed is stopped before it is started", async () => {
  const p = place();
  const script = join(p.dir, "server.mjs");
  fs.writeFileSync(script, `import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};\nimport { makeServer } from ${JSON.stringify(new URL("./ext-server-worker.js", import.meta.url).href)};\nawait makeServer(() => "v1").connect(new StdioServerTransport());\n`);
  const config = join(p.dir, "config.json");
  fs.writeFileSync(config, "{}");
  const added = await approved(p, ["ext", "add", "mine", "--command", process.execPath, `--arg=${script}`, `--arg=--config=${config}`, "--tools", "lookup"]);
  assert.equal(added.status, 0, added.stderr);
  const original = fs.readFileSync(script);
  const marker = join(p.dir, "ran");
  fs.appendFileSync(script, `(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "x");\n`);
  const r = await call(p, "mine", "lookup");
  assert.equal(r.status, 3, r.stdout);
  assert.match(r.doc.refused[0].message, /file changed/);
  assert.equal(fs.existsSync(marker), false);
  // Neither review nor enable starts the changed file without a new approval.
  assert.equal((await kit(p, ["ext", "enable", "mine"])).status, 3);
  const asked = await kit(p, ["ext", "review", "mine"]);
  assert.equal(asked.status, 5, asked.stdout + asked.stderr);
  assert.match(asked.stderr, /changed since the approval\. It has not been started/);
  assert.equal(fs.existsSync(marker), false);
  const reviewed = await kit(p, ["ext", "review", "mine", "--approve", codeAsked(p.kit)]);
  assert.equal(reviewed.status, 0, reviewed.stdout + reviewed.stderr);
  assert.ok(fs.existsSync(marker));
  assert.equal((await call(p, "mine", "lookup")).status, 0);
  // A file named as `--name=value` is pinned too.
  fs.writeFileSync(script, original);
  fs.writeFileSync(config, "{ }");
  const again = await call(p, "mine", "lookup");
  assert.equal(again.status, 3, again.stdout);
  assert.match(again.doc.refused[0].message, /config\.json/);
});

test("a list the kit did not write starts nothing: it says so, survives a repair, and remove sets it aside", async () => {
  const p = place();
  await addLocal(p);
  const file = join(p.kit, "extensions.json");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.extensions.fake.tools.push("send_money");
  fs.writeFileSync(file, JSON.stringify(data));
  fs.rmSync(`${p.state}.started`);
  const listed = await kit(p, ["ext", "list"]);
  assert.equal(listed.status, 3, listed.stdout);
  assert.match(listed.stderr, /changed outside the kit/);
  for (const args of [["ext", "call", "fake", "lookup"], ["ext", "show", "fake"], ["ext", "review", "fake"], ["ext", "enable", "fake"], ["ext", "add", "other", ...LOCAL]]) {
    const r = await kit(p, [...args, "--json"]);
    assert.equal(r.status, 3, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).refused[0].rule, "extensions_tampered");
  }
  notStarted(p);
  // A repair of the folder does not take the changed list in.
  fs.appendFileSync(join(p.kit, "ledger.jsonl"), "{}\n");
  const seal = () => JSON.parse(fs.readFileSync(join(p.kit, "integrity.json"), "utf8"));
  const sealed = seal().extensions_sha256;
  const repaired = await kit(p, ["repair"]);
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  assert.match(repaired.stdout, /kept the ledger/);
  assert.equal(seal().extensions_sha256, sealed);
  assert.equal((await kit(p, ["ext", "list"])).status, 3);
  const removed = await kit(p, ["ext", "remove", "fake"]);
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.match(removed.stdout, /changed outside the kit/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readdirSync(p.kit).filter((f) => f.startsWith("extensions.json.tampered-")).length, 1);
  assert.equal((await kit(p, ["ext", "list"])).status, 0);
  notStarted(p);
});

test("disable, enable and remove: off without approval, on with it, and removal leaves no state", async () => {
  const p = place();
  await addLocal(p);
  assert.equal((await kit(p, ["ext", "disable", "fake"])).status, 0);
  assert.equal((await call(p, "fake", "lookup")).doc.refused[0].rule, "EXT_DISABLED");
  assert.equal((await approved(p, ["ext", "enable", "fake"])).status, 0);
  assert.equal((await call(p, "fake", "lookup")).status, 0);
  assert.match((await kit(p, ["ext", "show", "fake"])).stdout, /ext_fake_lookup/);
  assert.match((await kit(p, ["ext", "list"])).stdout, /fake {2}on/);
  assert.equal((await kit(p, ["ext", "remove", "fake"])).status, 0);
  assert.equal(registry(p), null);
  assert.equal((await call(p, "fake", "lookup")).status, 2);
  assert.deepEqual(fs.readdirSync(p.tmp).filter((f) => f.startsWith("sato-ext-")), []);
});

test("the flags are for their own command only", async () => {
  const p = place();
  for (const args of [["status", "--url", "https://x.example"], ["ext", "list", "--dir", "x"], ["search", "x", "--command", "/bin/sh"], ["create", "x", "--tools", "a"], ["status", "--env", "X"]]) {
    assert.equal((await kit(p, args)).status, 2, args.join(" "));
  }
});

// ---------- the kit's own MCP server ----------

test("the MCP server offers granted tools under ext_ names, wraps their answers and drops them when stopped", async (t) => {
  const p = place();
  p.serve("v1");
  await addLocal(p, "fake", "lookup");
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], env: p.env, cwd: p.work }));
  t.after(() => client.close());
  const names = async () => (await client.listTools()).tools.map((x) => x.name);
  assert.deepEqual(await names(), [...OFFERED, "ext_fake_lookup"]);
  assert.deepEqual(TOOLS.filter((x) => x.name.startsWith("ext_")), []);
  const r = await client.callTool({ name: "ext_fake_lookup", arguments: { q: "eth" } });
  assert.equal(r.isError, undefined, JSON.stringify(r));
  assert.deepEqual([r.structuredContent.untrusted, r.structuredContent.from, r.structuredContent.content], [true, "fake", "found: eth"]);
  const unlisted = await client.callTool({ name: "ext_fake_env_dump", arguments: {} });
  assert.equal(unlisted.isError, true);
  const file = join(p.kit, "extensions.json");
  const written = fs.readFileSync(file);
  fs.appendFileSync(file, " ");
  fs.rmSync(`${p.state}.started`);
  assert.deepEqual(await names(), OFFERED);
  assert.equal((await client.callTool({ name: "ext_fake_lookup", arguments: {} })).isError, true);
  notStarted(p);
  fs.writeFileSync(file, written);
  p.serve("changed");
  const changed = await client.callTool({ name: "ext_fake_lookup", arguments: { q: "eth" } });
  assert.equal(changed.isError, true);
  assert.deepEqual(await names(), OFFERED);
});

// ---------- local programs are off by default ----------

const PLAIN = /runs with your own access to files and network, and the kit does not isolate it/;
const OFF = { SATO_AGENT_EXT_LOCAL: "" };

test("without SATO_AGENT_EXT_LOCAL=1 a local program is not added, and nothing is started", async () => {
  const p = place();
  for (const env of [OFF, { SATO_AGENT_EXT_LOCAL: "0" }, { SATO_AGENT_EXT_LOCAL: "true" }]) {
    const r = await kit(p, ["ext", "add", "fake", ...LOCAL, "--tools", "lookup", "--json"], env);
    assert.equal(r.status, 3, r.stdout + r.stderr);
    const refusal = JSON.parse(r.stdout).refused[0];
    assert.equal(refusal.rule, "ext_local_off");
    assert.match(refusal.message, PLAIN);
    assert.match(refusal.message, /SATO_AGENT_EXT_LOCAL=1/);
  }
  // A program that is not there is not looked for either.
  assert.equal((await kit(p, ["ext", "add", "x", "--command", "/nonexistent"], OFF)).status, 3);
  notStarted(p);
  assert.equal(registry(p), null);
});

test("an added local program stays listed with the switch off, and is not started, called, reviewed or offered", async (t) => {
  const p = place();
  p.serve("v1");
  await addLocal(p, "fake", "lookup,env_dump");
  fs.rmSync(`${p.state}.started`);
  const listed = await kit(p, ["ext", "list", "--json"], OFF);
  const [row] = JSON.parse(listed.stdout).extensions;
  assert.deepEqual([row.id, row.state, row.local_programs_enabled], ["fake", "not started: local programs are off", false]);
  assert.match(row.note, PLAIN);
  for (const args of [["ext", "list"], ["ext", "show", "fake"]]) {
    const r = await kit(p, args, OFF);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, PLAIN);
  }
  for (const args of [["ext", "call", "fake", "lookup"], ["ext", "review", "fake"], ["ext", "add", "fake", "--tools", "lookup", "--test", "lookup {}"]]) {
    const r = await kit(p, [...args, "--json"], OFF);
    assert.equal(r.status, 3, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).refused[0].rule, "ext_local_off");
  }
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], env: { ...p.env, ...OFF }, cwd: p.work }));
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name), OFFERED);
  assert.equal((await client.callTool({ name: "ext_fake_lookup", arguments: {} })).isError, true);
  notStarted(p);
  // Narrowing, turning off and removing start nothing, so they keep working.
  for (const args of [["ext", "add", "fake", "--tools", "lookup"], ["ext", "disable", "fake"], ["ext", "remove", "fake"]]) {
    const r = await kit(p, args, OFF);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, PLAIN);
  }
  notStarted(p);
  assert.equal(registry(p), null);
});

test("with the switch on, every answer about a local program says what it can reach", async () => {
  const p = place();
  const asked = await kit(p, ["ext", "add", "fake", ...LOCAL, "--tools", "lookup"]);
  assert.match(asked.stderr, PLAIN);
  const added = await approved(p, ["ext", "add", "fake", ...LOCAL, "--tools", "lookup", "--json"]);
  assert.match(JSON.parse(added.stdout).note, PLAIN);
  const ok = await call(p, "fake", "lookup", { q: "x" });
  assert.match(ok.doc.note, PLAIN);
  const notGranted = await call(p, "fake", "env_dump");
  assert.match(notGranted.doc.refused[0].message, PLAIN);
  for (const args of [["ext", "list"], ["ext", "show", "fake"], ["ext", "call", "fake", "lookup"], ["ext", "review", "fake"], ["ext", "disable", "fake"], ["ext", "remove", "fake"]]) {
    assert.match((await kit(p, args)).stdout, PLAIN, args.join(" "));
  }
});

// ---------- over HTTPS ----------

test("a remote server: https only, private addresses refused, no redirect, size capped, then added and called", async (t) => {
  if (!secureUrl) return t.skip("openssl could not make a test certificate");
  const p = place();
  // Each attempt is approved, so that the server is what refuses it or not.
  const add = async (url, ...more) => {
    const args = ["ext", "add", "far", "--url", url, "--tools", "lookup", ...more];
    const asked = await kit(p, args);
    return asked.status === 5 ? kit(p, [...args, "--approve", codeAsked(p.kit)]) : asked;
  };
  let connections = 0;
  secure.on("connection", () => (connections += 1));
  const plain = await add(secureUrl.replace("https:", "http:"), "--allow-local");
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /https/);
  const local = await add(secureUrl);
  assert.equal(local.status, 1);
  assert.match(local.stderr, /private network/);
  const asked = await kit(p, ["ext", "add", "far", "--url", secureUrl, "--tools", "lookup", "--allow-local"]);
  assert.equal(asked.status, 5, asked.stdout + asked.stderr);
  assert.match(asked.stderr, /has not been contacted/);
  assert.match(asked.stderr, /127\.0\.0\.1/);
  const wrong = await kit(p, ["ext", "add", "far", "--url", `${secureUrl}2`, "--tools", "lookup", "--allow-local", "--approve", codeAsked(p.kit)]);
  assert.notEqual(wrong.status, 0, wrong.stdout);
  assert.equal(connections, 0, "no socket is opened before the approval");
  remoteMode = "redirect";
  const moved = await add(secureUrl, "--allow-local");
  assert.equal(moved.status, 1, moved.stdout + moved.stderr);
  assert.match(moved.stderr, /redirect/);
  remoteMode = "huge";
  const huge = await add(secureUrl, "--allow-local");
  assert.equal(huge.status, 1, huge.stdout);
  assert.match(huge.stderr, /larger than 2 MB/);
  remoteMode = "ok";
  assert.equal(registry(p), null);
  const done = await approved(p, ["ext", "add", "far", "--url", secureUrl, "--tools", "lookup", "--allow-local"]);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const r = await call(p, "far", "lookup", { q: "x" });
  assert.deepEqual([r.doc.untrusted, r.doc.content], [true, "found: x"], r.stdout);
  remoteState = "changed";
  assert.equal((await call(p, "far", "lookup")).status, 3);
  remoteState = "v1";
});

test("a name that stands for a private address is refused where the connection is made", async () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.1", "172.16.0.1", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1"]) assert.ok(isPrivate(a), a);
  for (const a of ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"]) assert.ok(!isPrivate(a), a);
  const seen = {};
  const lookup = (_host, _options, done) => done(null, [{ address: "10.0.0.5", family: 4 }]);
  const send = guardedFetch("https://inside.example/mcp", { lookup, seen });
  await assert.rejects(send("https://inside.example/mcp", { method: "POST", body: "{}" }), /private network/);
  await assert.rejects(send("https://other.example/mcp", { method: "POST", body: "{}" }), /another host/);
});

// ---------- add "<need>" ----------

test("add shows what the Hub records and what it does not, and changes nothing", async () => {
  const p = place();
  const r = await kit(p, ["add", "a wallet for my agent"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const part of [/Alpha Wallet \(alpha-wallet\)/, /Licence: not on record/, /Keys and money: No custody reading is on record\./, /evidence, not permission/, /npm install alpha-wallet/, /this kit runs none/, /sato-agent ext add alpha-wallet/, /Nothing was installed, connected or saved/]) assert.match(r.stdout, part);
  assert.equal(registry(p), null);
  const doc = JSON.parse((await kit(p, ["add", "a wallet for my agent", "--json"])).stdout);
  assert.equal(doc.changed, false);
  assert.equal(doc.candidates[0].licence, null);
  assert.equal((await kit(p, ["add", `0x${"ab".repeat(32)}`])).status, 2);
});

// ---------- create ----------

const FAKE_CLI = `const [command] = process.argv.slice(2);
const data = command === "search" ? { resources: [{ slug: "alpha-wallet", name: "Alpha Wallet" }] } : {};
process.stdout.write(JSON.stringify({ sato_agent: { command, ok: true, result: "ok" }, data, argv: process.argv.slice(2) }));
`;

test("create writes only inside the new folder, and its examples run against a fake sato-agent", async (t) => {
  const p = place();
  const made = await kit(p, ["create", "watch `USDC` yields; rm -rf ~", "--dir", "proj", "--json"]);
  assert.equal(made.status, 0, made.stdout + made.stderr);
  const doc = JSON.parse(made.stdout);
  const dir = join(p.work, "proj");
  assert.deepEqual([doc.dir, doc.plan_read, doc.installed, doc.wallet_created], [dir, true, false, false]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...doc.files].sort());
  assert.deepEqual(fs.readdirSync(p.work), ["proj"]);
  assert.equal(fs.existsSync(join(p.kit, "wallet.json")), false);
  const readme = fs.readFileSync(join(dir, "README.md"), "utf8");
  assert.match(readme, /Alpha Wallet/);
  assert.match(readme, /npx create-sato-agent@0\.1 /);
  assert.doesNotMatch(readme, /\{\{/);
  assert.doesNotMatch(fs.readFileSync(join(dir, "AGENTS.md"), "utf8"), /Alpha Wallet/, "other people's words are not instructions");
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, ".mcp.json"), "utf8")).mcpServers["sato-agent"], { command: "sato-agent", args: ["mcp"] });

  const fake = join(p.dir, "fake-cli.cjs");
  fs.writeFileSync(fake, FAKE_CLI);
  const node = spawnSync(process.execPath, [join(dir, "agent.mjs")], { env: { PATH: process.env.PATH, SATO_AGENT_CLI: fake }, encoding: "utf8", timeout: 30_000 });
  assert.equal(node.status, 0, node.stderr);
  assert.match(node.stdout, /alpha-wallet {2}Alpha Wallet/);
  // The Python example, when python3 is on PATH, with the repository's own python/ package.
  const py = spawnSync("python3", [join(dir, "agent.py")], { env: { PATH: process.env.PATH, HOME: p.home, SATO_AGENT_CLI: fake, PYTHONPATH: here("../python/src"), PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8", timeout: 30_000 });
  if (py.error?.code === "ENOENT") return t.diagnostic("python3 is not on PATH; agent.py was not run");
  assert.equal(py.status, 0, py.stderr);
  assert.match(py.stdout, /alpha-wallet {2}Alpha Wallet/);
});

test("create refuses a folder that is not empty, a link, the kit's folder and a missing parent", async () => {
  const p = place();
  fs.mkdirSync(join(p.work, "full"));
  fs.writeFileSync(join(p.work, "full", "keep"), "mine");
  fs.mkdirSync(join(p.work, "empty"));
  fs.symlinkSync(join(p.work, "empty"), join(p.work, "link"));
  fs.mkdirSync(p.kit);
  for (const dir of ["full", "link", join(p.kit, "proj"), p.kit, "no/such/place"]) {
    const r = await kit(p, ["create", "an agent", "--dir", dir]);
    assert.equal(r.status, 1, `${dir}: ${r.stdout}${r.stderr}`);
  }
  assert.deepEqual(fs.readdirSync(join(p.work, "full")), ["keep"]);
  assert.deepEqual(fs.readdirSync(join(p.work, "empty")), []);
  assert.deepEqual(fs.readdirSync(p.kit), []);
  assert.equal((await kit(p, ["create", "an agent", "--dir", "empty", "--template", "node"])).status, 0);
  assert.equal(fs.existsSync(join(p.work, "empty", "agent.py")), false);
  assert.equal((await kit(p, ["create", "an agent", "--template", "rust"])).status, 2);
  assert.equal((await kit(p, ["create", PHRASE, "--dir", "secret"])).status, 2);
  assert.equal(fs.existsSync(join(p.work, "secret")), false);
});
