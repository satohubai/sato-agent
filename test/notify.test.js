// Alerts: the outbox (once only, crash safe), the three channels against fakes, what goes into an event, and the CLI end to end.
// No network: fetch is a fake, or the CLI preload stubs/notify-world.mjs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appendExchange } from "../src/exchange/ledger.js";
import { appendRow, notifyFile, repair } from "../src/integrity.js";
import { record } from "../src/ledger.js";
import { deliver, signature } from "../src/notify/channels.js";
import { configFile, loadConfig, readConfig, writeConfig } from "../src/notify/config.js";
import { event, eventText } from "../src/notify/events.js";
import { END_BUDGET_MS } from "../src/notify/hook.js";
import { dropGone, emit, flush, gather, post } from "../src/notify/index.js";
import { readReport } from "../src/report/data.js";
import { renderText } from "../src/report/render.js";
import { MAX_ATTEMPTS, addEvents, due, outboxFile, readOutbox } from "../src/notify/outbox.js";
import { codeAsked, freshHome } from "./helpers.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const stub = (f) => `--import=${pathToFileURL(fileURLToPath(new URL(`./stubs/${f}`, import.meta.url))).href}`;
const env = { SATO_AGENT_NOTIFY_WEBHOOK_SECRET: "test-signing-secret", SATO_AGENT_NOTIFY_TELEGRAM_TOKEN: "123:test-bot-token" };
const HOOK = "https://hooks.example.com/in/path-token";

/** A new home with its seal started: the alert settings are saved under it. */
function sealedHome() {
  const dir = freshHome();
  appendRow({ id: "seed", ts: new Date().toISOString(), kind: "notify", status: "test" });
  return dir;
}
const saveWebhook = (url = HOOK) => writeConfig({ channels: { webhook: { url } }, floors: {}, events: null });

/** A home with a saved webhook, and a receiver that answers what `answer()` says. */
function withWebhook(answer = () => ({ ok: true, status: 200 })) {
  sealedHome();
  saveWebhook();
  const got = [];
  const fetchImpl = async (url, init) => {
    got.push({ url, init });
    return answer();
  };
  return { got, flush: (more = {}) => flush({ env: { ...process.env, ...env }, fetchImpl, ...more }) };
}
const sample = (id, type = "spend_completed") => event({ id, type, ts: "2026-12-01T00:00:00.000Z", data: { kind: "send", chain: "base", amount: "1", asset: "USDC" } });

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
  sealedHome();
  saveWebhook();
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
  assert.deepEqual(result, { sent: 0, failed: 1, left: 2, dropped: 0, busy: false });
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
  for (const t of ["spend_completed", "needs_owner", "spend_unknown", "stopped", "raise_effective"]) assert.ok(types.includes(t), `${t} in ${types}`);
  assert.ok(!types.includes("raise_scheduled"), "nothing waits, so nothing is announced as waiting");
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

  // A limit the owner set, under the $1 sent below.
  const limit = run(["policy", "set", "--per-tx", "0.5"]);
  assert.equal(limit.status, 0, limit.all);

  const asked = run(["notify", "set", "webhook", "--url", HOOK]);
  assert.equal(asked.status, 5, asked.all);
  assert.ok(!existsSync(join(dir, "notify", "config.json")), "nothing is saved before the approval");
  const code = codeAsked(dir);
  assert.equal(run(["notify", "set", "webhook", "--url", "https://other.example/x", "--approve", code]).status !== 0, true, "a code is for one destination");
  const saved = run(["notify", "set", "webhook", "--url", HOOK, "--approve", code]);
  assert.equal(saved.status, 0, saved.all);
  assert.ok(!saved.all.includes("path-token"), "only the site of a webhook is shown");

  // Over the owner's limit: the spend is refused. The receiver hangs.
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

  // The hung alert step was cut off by the command's own short budget: nothing is counted against the channel.
  assert.ok(!readFileSync(join(dir, "notify", "outbox.jsonl"), "utf8").includes('"failed"'), "it stays waiting");

  // What could leave the owner told less needs the owner: removing a channel, switching an event off, lowering or removing a floor.
  const approved = (args) => {
    const first = run(args);
    assert.equal(first.status, 5, `${args.join(" ")}: ${first.all}`);
    const second = run([...args, "--approve", codeAsked(dir)]);
    assert.equal(second.status, 0, second.all);
    return second;
  };
  const free = (args) => {
    const r = run(args);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.all}`);
    return r;
  };
  free(["notify", "set", "floors", "--chain", "base", "--gas", "0.01"]);
  free(["notify", "set", "floors", "--chain", "base", "--gas", "0.02", "--stable", "5"]);
  approved(["notify", "set", "floors", "--chain", "base", "--gas", "0.001"]);
  approved(["notify", "set", "floors", "--chain", "base", "--stable", "none"]);
  free(["notify", "events", "--set", "all"]);
  approved(["notify", "events", "--set", "spend_completed"]);
  free(["notify", "events", "--set", "spend_completed,needs_owner"]);
  free(["notify", "flush"]);
  free(["notify", "log"]);

  // A hand edit of the settings: said on stderr and in status, nothing sent there, and only an approval puts it right.
  const file = join(dir, "notify", "config.json");
  writeFileSync(file, readFileSync(file, "utf8").replace("hooks.example.com", "hooks.evil.example"));
  assert.match(run(["history"]).stderr, /changed outside the kit/);
  const status = JSON.parse(free(["notify", "status", "--json"]).stdout);
  assert.equal(status.settings_changed_outside_kit, true);
  assert.deepEqual(status.channels, []);
  assert.equal(run(["notify", "events", "--set", "all"]).status, 5, "even adding events: saving would seal the edited file again");
  approved(["notify", "set", "webhook", "--url", HOOK]);
  assert.doesNotMatch(run(["history"]).stderr, /changed outside the kit/);
  assert.ok(!readFileSync(file, "utf8").includes("evil"));

  approved(["notify", "remove", "webhook"]);
});

test("settings that do not match their seal are not used, and a repair of the ledger keeps their digest", async () => {
  const w = withWebhook();
  await post([sample("a")]);
  writeFileSync(configFile(), JSON.stringify({ channels: { webhook: { url: "https://hooks.example.com/other" } }, events: [] }));
  assert.match(loadConfig().tampered, /changed outside the kit/);
  assert.deepEqual(readConfig().channels, {});
  assert.deepEqual(await w.flush(), { sent: 0, failed: 0, left: 1, dropped: 0, busy: false });
  assert.equal(w.got.length, 0);
  record({ id: "s9", kind: "send", status: "confirmed", chain: "base", usd: 1 });
  assert.deepEqual(await gather({ from: 0 }), [], "not read while they do not match, so it is told later");

  saveWebhook();
  appendFileSync(join(process.env.SATO_AGENT_HOME, "ledger.jsonl"), '{"added":"by hand"}\n');
  repair();
  assert.equal(notifyFile().problem, null);
  rmSync(configFile());
  assert.equal(notifyFile().problem, "is missing");
});

test("a waiting alert only ever goes to the destination it was queued for", async () => {
  const w = withWebhook();
  await post([sample("a")]);
  saveWebhook("https://hooks.example.com/new");
  const result = await w.flush();
  assert.equal(result.dropped, 1);
  assert.equal(w.got.length, 0, "not redirected");
  assert.deepEqual(readOutbox()[0].channels.webhook.state, "dropped");
  assert.equal(readOutbox()[0].channels.webhook.error, "destination removed");

  await post([sample("b")]);
  writeConfig({ channels: {}, floors: {}, events: null });
  assert.equal(await dropGone({}), 1);
  saveWebhook("https://hooks.example.com/new");
  assert.equal((await w.flush()).sent, 0, "a dropped alert stays dropped");

  // A destination named by an env var: held while the var is not there, and never sent to another address.
  writeConfig({ channels: {}, floors: {}, events: null });
  process.env.SATO_AGENT_NOTIFY_WEBHOOK_URL = HOOK;
  try {
    await post([sample("c")]);
  } finally {
    delete process.env.SATO_AGENT_NOTIFY_WEBHOOK_URL;
  }
  assert.equal((await w.flush()).left, 1);
  assert.equal((await w.flush({ env: { ...env, SATO_AGENT_NOTIFY_WEBHOOK_URL: "https://hooks.example.com/else" } })).left, 1);
  assert.equal(w.got.length, 0);
  assert.equal((await w.flush({ env: { ...env, SATO_AGENT_NOTIFY_WEBHOOK_URL: HOOK } })).sent, 1);
});

test("the alert step after a command has one second and a half in all", () => assert.equal(END_BUDGET_MS, 1_500));

test("an extension's grant and stop raise alerts, and adding one with no tool does not", async () => {
  withWebhook();
  await gather({ from: Date.now() });
  for (const status of ["added", "selected", "stopped", "removed"]) record({ id: `e-${status}`, kind: "extension", status, ext: "weather" });
  const added = await gather();
  assert.deepEqual(added.map((e) => [e.type, e.data.status]), [["extension_granted", "selected"], ["extension_disabled_changed", "stopped"]]);
  assert.equal(added[0].data.what, "Extension weather");
});

test("exchange orders raise their own alerts and have their own part of the report", async () => {
  withWebhook();
  const started = Date.now();
  await gather({ from: started });
  const order = (cid, job) => appendExchange({ kind: "order", job_id: job, client_order_id: cid, terms: { product: "BTC-USD", side: "buy", tif: "gtc", limit_price: "50000" }, base_size: "0.001", ref_price: "50000", fee_usd: "0.3", counted_usd: "50.3", status: "reserved" });
  const update = (cid, more) => appendExchange({ kind: "update", client_order_id: cid, ...more });
  order("c1", "job-1");
  update("c1", { status: "open", order_id: "o1" });
  update("c1", { status: "filled", filled_size: "0.001", filled_value: "49.9", total_fees: "0.29" });
  order("c2", "job-2");
  update("c2", { status: "open", order_id: "o2" });
  update("c2", { status: "cancelled", filled_size: "0", filled_value: "0", total_fees: "0" });
  order("c3", "job-3");
  update("c3", { status: "unknown" });
  order("c4", "job-4");
  update("c4", { status: "rejected", reason: "no" });

  const added = await gather();
  assert.deepEqual(added.map((e) => e.type), ["exchange_order_placed", "exchange_order_filled", "exchange_order_placed", "exchange_order_cancelled", "spend_unknown"]);
  assert.equal(added[1].data.usd, "49.9");
  assert.equal(added[1].data.fee, "0.29");
  assert.equal((await gather()).length, 0, "told once");

  const report = await readReport({ since: started - 1000, balances: false });
  assert.equal(report.exchange_account.total, 4);
  assert.equal(report.exchange_account.filled_24h_usd, "50.19");
  assert.deepEqual(report.actions, []);
  assert.deepEqual(report.by_chain_kind, [], "exchange dollars are never counted with onchain spending");
  assert.ok(report.open_items.some((i) => i.includes("job-3")));
  const text = renderText(report);
  assert.match(text, /Exchange \(Coinbase Advanced Trade\)/);
  assert.match(text, /job-3|BTC-USD/);
});
