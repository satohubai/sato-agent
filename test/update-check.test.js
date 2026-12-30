import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { newerVersion, newerVersionLine } from "../src/update-check.js";

const CLI = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const answer = (body, init) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), init);
const ask = (fetchImpl, more = {}) => newerVersion({ fetchImpl, env: {}, installed: "0.8.0", ...more });

test("a newer version on npm is named; the same, an older or an odd one is not", async () => {
  assert.equal(await ask(answer({ name: "sato-agent", version: "0.8.1" })), "0.8.1");
  assert.equal(await ask(answer({ name: "sato-agent", version: "0.10.0" })), "0.10.0");
  for (const version of ["0.8.0", "0.7.4", "0.9.0-rc.1", "9.9.9; rm -rf ~", "", null, 9, { a: 1 }]) assert.equal(await ask(answer({ name: "sato-agent", version })), null, String(version));
  assert.equal(await ask(answer({ name: "another", version: "9.0.0" })), null);
});

test("no answer never throws and says nothing", async () => {
  for (const f of [answer("not json"), answer("null"), answer({ name: "sato-agent", version: "9.0.0" }, { status: 500 }), async () => { throw new Error("offline"); }]) assert.equal(await ask(f), null);
  const hangs = (_url, { signal }) => new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason)));
  const keep = setTimeout(() => {}, 5_000);
  assert.equal(await ask(hangs, { timeoutMs: 20 }), null);
  clearTimeout(keep);
});

test("the request is one plain GET of the version, and off means no request", async () => {
  const calls = [];
  await ask(async (url, init) => (calls.push([url, init]), new Response("{}")));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "https://registry.npmjs.org/sato-agent/latest");
  assert.deepEqual([calls[0][1].method, calls[0][1].body, Object.keys(calls[0][1].headers)], [undefined, undefined, ["user-agent", "accept"]]);
  assert.equal(await ask(async () => assert.fail("no request"), { env: { SATO_AGENT_UPDATE_CHECK: "OFF" } }), null);
});

test("the line has both install commands at that version, and asks for the owner's yes", () => {
  const line = newerVersionLine("0.8.1", "0.8.0");
  assert.match(line, /0\.8\.1 \(this is 0\.8\.0\)/);
  assert.match(line, /offer to update/);
  assert.ok(line.includes("npm install --ignore-scripts --prefix ~/.sato-agent-cli sato-agent@0.8.1"));
  assert.ok(line.includes("github:satohubai/sato-agent#v0.8.1"));
});

test("balance: the line goes to stderr, the --json document stays one entry per chain, and an offline npm changes nothing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sato-update-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // npm, answered inside the command's own process: every other request goes on as it was.
  const fake = path.join(dir, "npm.mjs");
  fs.writeFileSync(fake, `const real = globalThis.fetch;
globalThis.fetch = (url, init) => String(url) !== "https://registry.npmjs.org/sato-agent/latest" ? real(url, init)
  : process.env.FAKE_NPM ? Promise.resolve(new Response(JSON.stringify({ name: "sato-agent", version: process.env.FAKE_NPM }))) : Promise.reject(new Error("offline"));\n`);
  const rpc = http.createServer((_q, s) => s.writeHead(500).end());
  await new Promise((ok) => rpc.listen(0, "127.0.0.1", ok));
  t.after(() => rpc.close());
  const at = `http://127.0.0.1:${rpc.address().port}`;
  const env = { ...process.env, SATO_AGENT_HOME: path.join(dir, "home"), SATO_AGENT_MCP_URL: at, SATO_AGENT_BASE_RPC: at, SATO_AGENT_UPDATE_CHECK: "on" };
  const run = (args, more = {}) =>
    new Promise((ok) => {
      const p = spawn(process.execPath, [`--import=${pathToFileURL(fake)}`, CLI, ...args], { env: { ...env, ...more } });
      const r = { stdout: "", stderr: "" };
      for (const s of ["stdout", "stderr"]) p[s].on("data", (d) => (r[s] += d));
      p.on("close", (status) => ok({ ...r, status }));
    });
  assert.equal((await run(["init"])).status, 0);
  assert.equal((await run(["policy", "set", "--chains", "base"])).status, 0);

  const text = await run(["balance"], { FAKE_NPM: "99.0.0" });
  assert.equal(text.status, 0);
  assert.match(text.stderr, /A newer Sato Agent is out: 99\.0\.0/);
  assert.doesNotMatch(text.stdout, /99\.0\.0/);

  const json = await run(["balance", "--json"], { FAKE_NPM: "99.0.0" });
  assert.match(json.stderr, /99\.0\.0/);
  assert.deepEqual(Object.keys(JSON.parse(json.stdout)).filter((k) => k !== "sato_agent"), ["base"]);

  for (const more of [{ FAKE_NPM: "0.0.1" }, {}, { FAKE_NPM: "99.0.0", SATO_AGENT_UPDATE_CHECK: "off" }]) {
    const r = await run(["balance"], more);
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stderr, /newer Sato Agent/);
  }
});
