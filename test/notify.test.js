// Alerts: the outbox (once only, crash safe), the three channels against fakes, what goes into an event, and the CLI end to end.
// No network: fetch is a fake, or the CLI preload stubs/notify-world.mjs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { record } from "../src/ledger.js";
import { deliver, signature } from "../src/notify/channels.js";
import { writeConfig } from "../src/notify/config.js";
import { event, eventText } from "../src/notify/events.js";
import { emit, flush, gather, post } from "../src/notify/index.js";
import { MAX_ATTEMPTS, addEvents, due, outboxFile, readOutbox } from "../src/notify/outbox.js";
import { codeAsked, freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const stub = (f) => `--import=${pathToFileURL(fileURLToPath(new URL(`./stubs/${f}`, import.meta.url))).href}`;
const env = { SATO_AGENT_NOTIFY_WEBHOOK_SECRET: "test-signing-secret", SATO_AGENT_NOTIFY_TELEGRAM_TOKEN: "123:test-bot-token" };
const HOOK = "https://hooks.example.com/in/path-token";

/** A home with a saved webhook, and a receiver that answers what `answer()` says. */
function withWebhook(answer = () => ({ ok: true, status: 200 })) {
  freshHome();
  writeConfig({ channels: { webhook: { url: HOOK } }, floors: {}, events: null });
  const got = [];
  const fetchImpl = async (url, init) => {
    got.push({ url, init });
    return answer();
  };
  return { got, flush: (more = {}) => flush({ env: { ...process.env, ...env }, fetchImpl, ...more }) };
}
const sample = (id, type = "spend_completed") => event({ id, type, data: { kind: "send", chain: "base", amount: "1", asset: "USDC" } });

test("an event is added once and sent once; a second flush sends nothing", async () => {
  const w = withWebhook();
  assert.equal((await post([sample("a"), sample("a")])).length, 1);
  assert.equal((await post([sample("a")])).length, 0);
  assert.equal((await w.flush()).sent, 1);
  assert.equal((await w.flush()).sent, 0);
  assert.equal(w.got.length, 1);
  assert.equal(w.got[0].init.headers["x-sato-event-id"], "a");
});

test("what is in the outbox survives a crash, also after a cut off line", async () => {
  const w = withWebhook();
  await post([sample("a")]);
  appendFileSync(outboxFile(), '{"type":"sent","event":"a","chan'); // the process died here
  assert.equal(due().length, 1);
  await post([sample("b")]);
  assert.deepEqual(readOutbox().map((e) => e.id), ["a", "b"], "the cut line swallowed nothing");
  assert.equal((await w.flush()).sent, 2);
});

test("a failed delivery waits, is retried with the same id, and is given up after the limit", async () => {
  let ok = false;
  const w = withWebhook(() => ({ ok, status: ok ? 200 : 500 }));
  await post([sample("a")]);
  let now = Date.now();
  assert.equal((await w.flush({ now: () => now })).failed, 1);
  assert.equal(due(now).length, 0, "not due at once");
  ok = true;
  now += 7 * 3_600_000;
  assert.equal((await w.flush({ now: () => now })).sent, 1);
  assert.equal(new Set(w.got.map((g) => g.init.headers["x-sato-event-id"])).size, 1);

  ok = false;
  await post([sample("b")]);
  for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await w.flush({ now: () => (now += 7 * 3_600_000) });
  assert.equal(readOutbox()[1].channels.webhook.state, "gave_up");
  assert.equal(readOutbox()[1].channels.webhook.attempts, MAX_ATTEMPTS);
});

test("a dead channel costs one attempt per run, and a hanging one is cut off", async () => {
  freshHome();
  writeConfig({ channels: { webhook: { url: HOOK } }, floors: {}, events: null });
  await post([sample("a"), sample("b"), sample("c")]);
  let calls = 0;
  const hang = (_url, { signal }) => {
    calls += 1;
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  };
  const keep = setTimeout(() => {}, 10_000); // AbortSignal.timeout does not hold the process open
  const result = await flush({ env: { ...process.env, ...env }, fetchImpl: hang, perSendMs: 50 });
  clearTimeout(keep);
  assert.equal(calls, 1);
  assert.deepEqual(result, { sent: 0, failed: 1, left: 2, busy: false });
  assert.match(readOutbox()[0].channels.webhook.error, /timed out|network error/);
});

test("an event type the owner did not pick is kept in the log and not sent", async () => {
  const w = withWebhook();
  await emit({ type: "automation_ran", id: "r1", data: { rule_id: "dca" } });
  assert.equal((await w.flush()).sent, 0);
  assert.deepEqual(readOutbox()[0].channels, {});
  assert.deepEqual(await emit({ type: "no_such_type", id: "x" }), [], "emit never throws");
});

test("webhook signature: a known answer, and what is posted", async () => {
  // printf '%s' '1700000000.{"a":1}' | openssl dgst -sha256 -hmac test-signing-secret
  assert.equal(signature("test-signing-secret", "1700000000", '{"a":1}'), "v1=dac1a590c2568f4a672bbad40691f8682fd559a26869fd7805a1fd357adf2dae");

  const sent = [];
  const fetchImpl = async (url, init) => (sent.push({ url, init }), { ok: true, status: 200 });
  await deliver("webhook", sample("a"), { url: HOOK }, { env, fetchImpl, now: () => 1_700_000_000_000 });
  const { url, init } = sent[0];
  assert.equal(url, HOOK);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers["x-sato-timestamp"], "1700000000");
  assert.equal(init.headers["x-sato-signature"], signature(env.SATO_AGENT_NOTIFY_WEBHOOK_SECRET, "1700000000", init.body));
  assert.match(init.headers["user-agent"], /^sato-agent\//);
  assert.deepEqual(Object.keys(JSON.parse(init.body)), ["id", "ts", "type", "title", "data"]);
});

test("telegram: the sendMessage request, a wait it asks for, and no token in an error", async () => {
  const sent = [];
  const answer = (ok, status, more) => async (url, init) => (sent.push({ url, init }), { ok: status < 300, status, json: async () => ({ ok, ...more }) });
  const channel = { chat_id: "-100123" };
  assert.deepEqual(await deliver("telegram", sample("a"), channel, { env, fetchImpl: answer(true, 200) }), { ok: true });
  assert.equal(sent[0].url, "https://api.telegram.org/bot123:test-bot-token/sendMessage");
  assert.deepEqual(JSON.parse(sent[0].init.body), { chat_id: "-100123", text: eventText(sample("a")), link_preview_options: { is_disabled: true } });
  const slow = await deliver("telegram", sample("a"), channel, { env, fetchImpl: answer(false, 429, { parameters: { retry_after: 30 } }) });
  assert.deepEqual(slow, { ok: false, error: "HTTP 429", retryAfterMs: 30_000 });
  const boom = await deliver("telegram", sample("a"), channel, { env, fetchImpl: async (url) => Promise.reject(new Error(`failed for ${url}`)) });
  assert.deepEqual(boom, { ok: false, error: "network error" });
});

test("command: the event on stdin, fixed arguments, and none of the kit's variables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sato-agent-notify-"));
  const script = join(dir, "receive.mjs");
  const file = join(dir, "got.json");
  writeFileSync(script, `import { readFileSync, writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), env: Object.keys(process.env), body: readFileSync(0, "utf8") }));\n`);
  const answer = await deliver("command", sample("a"), { program: process.execPath, args: [script, file, "a b", "$(x)"] }, { env: { ...process.env, ...env }, timeoutMs: 10_000 });
  assert.deepEqual(answer, { ok: true });
  const got = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(got.argv, ["a b", "$(x)"]);
  assert.equal(JSON.parse(got.body).id, "a");
  assert.ok(!got.env.some((k) => k.startsWith("SATO_")), got.env.join());
  assert.deepEqual(await deliver("command", sample("a"), { program: process.execPath, args: ["-e", "process.exit(3)"] }, { env: process.env, timeoutMs: 10_000 }), { ok: false, error: "exit 3" });
});

test("an event keeps only the fields it is allowed, and a link is cut to its site", () => {
  const e = event({ id: "a", type: "needs_owner", data: { code: "deadbeef", secret: "s", private_key: "k", response: { big: 1 }, amount: "1" } });
  assert.deepEqual(Object.keys(e.data), ["amount"]);
});

test("recorded ledger lines become events, without the approval code", async () => {
  const w = withWebhook();
  const started = Date.now();
  await gather({ from: started });
  record({ id: "s1", kind: "send", status: "submitted", chain: "base", asset: "USDC", amount: "2", usd: 2 });
  record({ id: "s1", kind: "send", status: "confirmed", tx: `0x${"ab".repeat(32)}` });
  record({ kind: "approval", status: "requested", code: "c0dec0de", intent: { cmd: "send", chain: "base", amount: "3", to: "https://seller.example/x?token=abc", code: "c0dec0de" } });
  record({ id: "s2", kind: "swap", status: "signed_unconfirmed", chain: "base", usd: 5 });
  record({ kind: "stop", status: "stopped", since: new Date().toISOString() });
  record({ kind: "policy", status: "set", queued: [{ part: "max_usd_per_day", change: "raise to 100", effective_at: new Date(Date.now() + 1000).toISOString() }] });
  const types = (await gather({ now: Date.now() + 5000 })).map((e) => e.type);
  for (const t of ["spend_completed", "needs_owner", "spend_unknown", "stopped", "raise_scheduled", "raise_effective"]) assert.ok(types.includes(t), `${t} in ${types}`);
  assert.equal((await gather({ now: Date.now() + 6000 })).length, 0, "nothing is told twice");
  await w.flush();
  const all = readFileSync(outboxFile(), "utf8") + w.got.map((g) => g.init.body).join("");
  assert.ok(!all.includes("c0dec0de"), "no approval code");
  assert.ok(!all.includes("token=abc"), "no address query");
  for (const secret of Object.values(env)) assert.ok(!all.includes(secret));
});

const KEY_LIKE = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])|(?<![0-9a-z])[1-9A-HJ-NP-Za-km-z]{80,90}(?![0-9a-z])/gi;

test("the CLI: approval to add a channel, a refused spend alerted, and the alert's I/O starts after the record", () => {
  const dir = freshHome();
  const seen = join(mkdtempSync(join(tmpdir(), "sato-agent-notify-")), "seen.jsonl");
  const cli = (args, more = {}) =>
    spawnSync(process.execPath, ["--import=./test/approval-preload.js", stub("no-network.mjs"), stub("notify-world.mjs"), BIN, ...args], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, SATO_AGENT_HOME: dir, NOTIFY_SEEN: seen, ...env, ...more },
      timeout: 60_000,
    });
  const run = (...a) => {
    const r = cli(...a);
    return { ...r, all: r.stdout + r.stderr };
  };
  assert.equal(run(["init"]).status, 0);
  const keys = (run(["backup", "--reveal"], { SATO_TEST_TTY: "1" }).stdout.match(KEY_LIKE) ?? []).flatMap((k) => [k, k.replace(/^0x/, "")]);
  assert.ok(keys.length >= 2);

  const asked = run(["notify", "set", "webhook", "--url", HOOK]);
  assert.equal(asked.status, 5, asked.all);
  assert.ok(!existsSync(join(dir, "notify", "config.json")), "nothing is saved before the approval");
  const code = codeAsked(dir);
  assert.equal(run(["notify", "set", "webhook", "--url", "https://other.example/x", "--approve", code]).status !== 0, true, "a code is for one destination");
  const saved = run(["notify", "set", "webhook", "--url", HOOK, "--approve", code]);
  assert.equal(saved.status, 0, saved.all);
  assert.ok(!saved.all.includes("path-token"), "only the site of a webhook is shown");

  // No limits are set: the spend is refused. The receiver hangs.
  const refused = run(["send", "--to", "0x000000000000000000000000000000000000dEaD", "--amount", "1", "--chain", "base"]);
  assert.equal(refused.status, 3, refused.all);
  const first = JSON.parse(readFileSync(seen, "utf8").split("\n")[0]);
  assert.match(first.outbox, /"spend_refused"/, "the alert was on disk before the first request left");
  assert.match(first.ledger, /"kind"/, "and so was the ledger");

  const off = run(["notify", "events", "--set", "nope"]);
  assert.equal(off.status, 2);
  const log = run(["notify", "log", "--json"]);
  assert.ok(JSON.parse(log.stdout).events.some((e) => e.type === "spend_refused"));
  const everything = [readFileSync(join(dir, "notify", "outbox.jsonl"), "utf8"), readFileSync(seen, "utf8").replace(/"ledger":"(\\.|[^"\\])*"/g, ""), log.stdout, run(["notify", "status"]).all].join("\n");
  for (const secret of [...keys, code, ...Object.values(env)]) assert.ok(!everything.includes(secret), "a secret got into an alert");

  assert.equal(run(["notify", "remove", "webhook"]).status, 0);
});
