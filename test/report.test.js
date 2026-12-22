// The owner report: what it counts from the ledger, hostile text in every format, no secret in it, and that it only looks.
// No network: the RPC addresses point at a closed port and every fetch is refused.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { record } from "../src/ledger.js";
import { byChainKind, fees } from "../src/report/data.js";
import { RENDERERS } from "../src/report/render.js";
import { freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const NO_NETWORK = pathToFileURL(fileURLToPath(new URL("./stubs/no-network.mjs", import.meta.url))).href;
const KEY_LIKE = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])|(?<![0-9a-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9a-z])/gi;
const HOSTILE = '<script>alert(1)</script> | [click](http://evil.example) **x** \u001b[31m\u202e';

const dir = freshHome();
const cli = (args, env = {}) =>
  spawnSync(process.execPath, ["--import=./test/approval-preload.js", `--import=${NO_NETWORK}`, BIN, ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: dir, SATO_AGENT_BASE_RPC: "http://127.0.0.1:9", SATO_AGENT_SOLANA_RPC: "http://127.0.0.1:9", SATO_AGENT_MCP_URL: "http://127.0.0.1:9/x", ...env },
    timeout: 90_000,
  });
assert.equal(cli(["init"]).status, 0);
const KEYS = (cli(["backup", "--reveal"], { SATO_TEST_TTY: "1" }).stdout.match(KEY_LIKE) ?? []).flatMap((k) => [k, k.replace(/^0x/, "")]);

record({ id: "s1", kind: "send", status: "confirmed", chain: "base", asset: "USDC", amount: "2", usd: 2, to: "0x000000000000000000000000000000000000dEaD", tx: `0x${"ab".repeat(32)}` });
record({ id: "o1", kind: "order", status: "confirmed", chain: "base", usd: 9, title: HOSTILE, order_id: "ord-1" });
record({ id: "w1", kind: "swap", status: "submitted", chain: "base", usd: 3, asset_in: HOSTILE });
record({ id: "w1", kind: "swap", status: "signed" });
record({ kind: "approval", status: "requested", code: "c0dec0de", intent: { cmd: "send", amount: "3", chain: "base" } });

test("every format escapes text that came from others, and holds no key and no code", () => {
  const out = {};
  for (const format of ["text", "md", "html", "json"]) {
    const r = cli(["report", "--format", format]);
    assert.equal(r.status, 0, r.stderr);
    out[format] = r.stdout;
    for (const secret of [...KEYS, "c0dec0de"]) assert.ok(!r.stdout.includes(secret), `${format} holds a secret`);
    assert.ok(!r.stdout.includes("\u001b") && !r.stdout.includes("\u202e"), `${format} holds a control character`);
  }
  assert.ok(out.html.includes("&lt;script&gt;"), "the hostile title is shown, as text");
  assert.ok(!out.html.includes("<script"));
  assert.doesNotMatch(out.html, /\s(src|href)="http:\/\/evil/);
  assert.match(out.html, /Content-Security-Policy/);
  assert.ok(!out.md.includes("<script>"));
  assert.ok(!out.md.includes("](http://evil"));
  assert.ok(!out.md.includes("**x**"));
  const report = JSON.parse(out.json);
  assert.equal(report.purchases.length, 1);
  assert.equal(report.held.length, 1);
  assert.ok(report.open_items.some((i) => i.startsWith("Outcome unknown")));
  // The RPC is a closed port: a balance that was not read is unknown, never 0.
  assert.ok(report.balances.chains.length > 0);
  for (const c of report.balances.chains) assert.ok((c.gas?.amount ?? null) === null, `${c.chain} gas must be unknown`);
});

test("--since narrows the window, and bad values are usage errors", () => {
  assert.equal(cli(["report", "--since", "nope"]).status, 2);
  assert.equal(cli(["report", "--format", "pdf"]).status, 2);
  assert.equal(cli(["report", "extra"]).status, 2);
  assert.equal(cli(["status", "--out", "x"]).status, 2);
  const r = JSON.parse(cli(["report", "--since", "2099-01-01", "--json"]).stdout);
  assert.equal(r.report.actions.length, 0);
});

test("--out writes a new private file and never over one; the report changes nothing", () => {
  const before = readFileSync(join(dir, "ledger.jsonl"), "utf8");
  const to = join(mkdtempSync(join(tmpdir(), "sato-agent-report-")), "r.html");
  assert.equal(cli(["report", "--format", "html", "--out", to]).status, 0);
  assert.equal(statSync(to).mode & 0o777, 0o600);
  writeFileSync(to, "mine");
  assert.equal(cli(["report", "--format", "html", "--out", to]).status, 1);
  assert.equal(readFileSync(to, "utf8"), "mine");
  assert.equal(readFileSync(join(dir, "ledger.jsonl"), "utf8"), before);
  assert.ok(!existsSync(join(dir, "notify")));
});

test("nothing is summed across chains, and a fee is only what a line's own rate and size give", () => {
  const actions = [
    { kind: "swap", chain: "base", status: "confirmed", usd: 100, sato_fee_bps: 50 },
    { kind: "swap", chain: "arbitrum", status: "confirmed", usd: 10, sato_fee_bps: 50 },
    { kind: "swap", chain: "solana", status: "confirmed", usd: 10 },
    { kind: "swap", chain: "base", status: "failed", usd: 1000, sato_fee_bps: 50 },
  ];
  const f = fees(actions, []);
  assert.deepEqual(f.rows.map((r) => r.sato_fee_estimate_usd), [0.5, 0.05, null], "a line with no rate is shown as unknown, not as 0");
  assert.equal(f.rows_with_no_fee_recorded, 1);
  assert.ok(byChainKind(actions, []).every((g) => g.chain));
  assert.ok(RENDERERS.text && RENDERERS.md && RENDERERS.html);
});
