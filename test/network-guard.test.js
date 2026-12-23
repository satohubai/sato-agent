// The suite's own guard (test/network-guard.js): no test reaches a real network. Every check runs in a child process given a
// clean env of its own, which is the case a preload alone would miss. The hosts used here cannot be reached even without the
// guard (.invalid and the documentation range 192.0.2.0/24).
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const dir = mkdtempSync(join(tmpdir(), "sato-guard-"));
const probe = `
  import http from "node:http";
  const said = async (url) => { try { await fetch(url); return "sent"; } catch (e) { return String(e.cause?.code ?? e.code ?? e.message); } };
  const server = http.createServer((req, res) => res.end("ok")).listen(0, "127.0.0.1", async () => {
    const out = { local: await (await fetch("http://127.0.0.1:" + server.address().port)).text(), away: await said("http://guard-check.invalid/"), ip: await said("https://192.0.2.1/"), testnet: await said(process.env.PROBE_HL || "http://guard-check.invalid/") };
    server.close();
    process.stdout.write(JSON.stringify(out));
  });`;
const env = (more = {}) => ({ PATH: process.env.PATH, HOME: dir, SATO_TEST_GUARD_LOG: join(dir, "caught.ndjson"), ...more });

test("a child given a clean env is guarded: this computer is reached, everything else is refused and recorded", () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env: env(), encoding: "utf8" });
  const out = JSON.parse(r.stdout);
  assert.equal(out.local, "ok");
  for (const where of ["away", "ip", "testnet"]) assert.equal(out[where], "ERR_TEST_NETWORK_GUARD", where);
  assert.match(r.stderr, /TEST NETWORK GUARD: refused a connection to guard-check\.invalid:80/);
  const rows = readFileSync(join(dir, "caught.ndjson"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual([...new Set(rows.map((x) => x.host))].sort(), ["192.0.2.1", "guard-check.invalid"]);
});

test("a name with a resolver of the caller's own is judged by the address it resolves to, and the resolver may refuse first", () => {
  const own = `
    import http from "node:http";
    const get = (port, address, failWith) => new Promise((done) => {
      const lookup = (_h, o, cb) => (failWith ? cb(new Error(failWith)) : o.all ? cb(null, [{ address, family: 4 }]) : cb(null, address, 4));
      // No agent: a kept-alive connection would be used again without a new look at the name.
      const req = http.request({ host: "guard-check.invalid", port, lookup, agent: false }, (res) => { res.resume(); res.on("end", () => done("sent")); });
      req.on("error", (e) => done(e.code ?? e.message));
      req.end();
    });
    const server = http.createServer((req, res) => res.end("ok")).listen(0, "127.0.0.1", async () => {
      const port = server.address().port;
      const out = { here: await get(port, "127.0.0.1"), away: await get(port, "192.0.2.1"), first: await get(port, "", "the caller refused it") };
      server.close();
      process.stdout.write(JSON.stringify(out));
    });`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", own], { env: env(), encoding: "utf8" });
  assert.deepEqual(JSON.parse(r.stdout), { here: "sent", away: "ERR_TEST_NETWORK_GUARD", first: "the caller refused it" }, r.stderr);
});

test("choosing Hyperliquid testnet is not an opt-in: without the testnet run's keys file its host is refused too", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", probe], { env: env({ SATO_AGENT_HL_TESTNET: "1", PROBE_HL: "https://api.hyperliquid-testnet.xyz/info" }), encoding: "utf8" });
  assert.equal(JSON.parse(stdout).testnet, "ERR_TEST_NETWORK_GUARD");
});
