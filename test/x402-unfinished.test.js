// An x402 payment after it was signed: was the money moved, did the service answer, and how is an answer asked for again without a
// second signature. A local server plays every way a service can fail. Nothing settles: no facilitator, no chain.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { codeAsked, freshHome, raisesInForce } from "./helpers.js";

const HOME = freshHome();
const { initWallet } = await import("../src/wallet.js");
const { setPolicy: setPolicyAt } = await import("../src/policy.js");
const setPolicy = raisesInForce(setPolicyAt);
const { COLLECT_HINT, Pending, Refused } = await import("../src/errors.js");
const { collect, giveUp, pay } = await import("../src/x402.js");
const { actions, entries, read, record, spentLast24h } = await import("../src/ledger.js");
const { KEEP_DAYS, duplicateRefusals, giveUpPlan, paymentsKnown, tidyKept, x402Facts, x402FactsText, x402Rows } = await import("../src/x402-unfinished.js");
const { reconcile, reconcileLines } = await import("../src/reconcile.js");
const { evmChain } = await import("../src/chains.js");
const { USDC_BASE } = await import("../src/base.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PAY_TO = "0x1111111111111111111111111111111111111111";
const TX = `0x${"ab".repeat(32)}`;
const micro = () => Math.round(spentLast24h().usd * 1e6);
const row = (id) => x402Rows(read()).find((r) => r.id === id);
const lastId = () => x402Rows(read()).at(-1).id;
const kept = () => (existsSync(join(HOME, "x402-unfinished")) ? readdirSync(join(HOME, "x402-unfinished")) : []);
const isKept = (id) => kept().includes(`${id}.json`);
const signedLines = () => entries().filter((e) => e.status === "signed").length;
const rule = (name) => (e) => e instanceof Refused && e.refusals[0].rule === name;

let server;
let origin;
/** Every request, per path + query: { paid: [header values], unpaid: count, last: headers/body }. */
const got = new Map();
const at = (url) => got.get(url) ?? got.set(url, { paid: [], unpaid: 0, requests: [] }).get(url);
/** What the server does with the n-th paid request for a path (the last one repeats). */
const plays = new Map();
let gate = null; // holds an unpaid request back (two runs at once)
let onHang = null; // told when a paid request has arrived that will get no answer

const offer = (path, amount = "10000") =>
  path.startsWith("/v1/")
    ? { x402Version: 1, error: "payment required", accepts: [{ scheme: "exact", network: "base", maxAmountRequired: amount, resource: "http://x/", description: "", mimeType: "application/json", payTo: PAY_TO, maxTimeoutSeconds: 60, asset: USDC_BASE, extra: { name: "USD Coin", version: "2" } }] }
    : { x402Version: 2, resource: { url: `${origin}${path}` }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: USDC_BASE, amount, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
function ask(res, path, amount) {
  const o = offer(path, amount);
  if (o.x402Version === 1) return res.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify(o));
  return res.writeHead(402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(o) }).end("{}");
}
const receipt = (path, over = {}) => ({ [path.startsWith("/v1/") ? "X-PAYMENT-RESPONSE" : "PAYMENT-RESPONSE"]: encodePaymentResponseHeader({ success: true, transaction: TX, network: "eip155:8453", payer: PAY_TO, ...over }) });
const play = {
  ok: (res, path) => res.writeHead(200, { "content-type": "application/json", ...receipt(path) }).end('{"data":"the goods"}'),
  okNoReceipt: (res) => res.writeHead(200).end("the goods"),
  reset: (res) => res.socket.destroy(),
  hang: () => onHang?.(), // no answer, ever
  rejected: (res, path) => ask(res, path),
  dearer: (res, path) => ask(res, path, "20000"),
  status: (code, withReceipt) => (res, path) => res.writeHead(code, withReceipt ? receipt(path) : {}).end("broken"),
  saysFailed: (res, path) => res.writeHead(200, receipt(path, { success: false, errorReason: "nope", transaction: "" })).end("an answer"),
  unreadable: (res) => res.writeHead(200, { "PAYMENT-RESPONSE": "%%%not base64%%%" }).end("an answer"),
  cut: (res, path) => {
    res.writeHead(200, { "content-length": "1000", ...receipt(path) });
    res.write("the first half", () => res.socket.destroy()); // once the half has left
  },
  redirect: (to) => (res) => res.writeHead(302, { location: to }).end(),
};

before(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const path = new URL(req.url, "http://x").pathname;
      const seen = at(req.url);
      const value = req.headers["payment-signature"] ?? req.headers["x-payment"];
      seen.requests.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString(), paid: Boolean(value) });
      if (path === "/free") return res.writeHead(200).end("free");
      if (!value) {
        seen.unpaid += 1;
        if (gate) await gate(req);
        return ask(res, path);
      }
      seen.paid.push(value);
      const list = plays.get(path) ?? [play.ok];
      (list[seen.paid.length - 1] ?? list.at(-1))(res, path);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  initWallet();
  setPolicy({ chains: "base", perTx: "1", perDay: "100" });
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const cli = (...args) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: process.env });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    p.on("exit", (code) => resolve({ code, stdout, stderr }));
  });

// ---------------------------------------------------------------- every way a service can fail

test("each way a service can fail: one signature, one reservation, two separate facts, and the way to ask again", async (t) => {
  const cases = [
    // [name, what the server does, thrown?, status, payment, delivery]
    ["reset after the payment was sent", play.reset, "pending", null, "unknown", "awaiting"],
    ["a timeout", play.hang, "pending", null, "unknown", "awaiting"],
    ["402 again: rejected", play.rejected, null, 402, "unknown", "failed"],
    ["402 again: another price", play.dearer, null, 402, "unknown", "failed"],
    ["400 without a receipt", play.status(400, false), null, 400, "unknown", "failed"],
    ["500 without a receipt", play.status(500, false), null, 500, "unknown", "failed"],
    ["404 with a receipt", play.status(404, true), null, 404, "settled", "failed"],
    ["500 with a receipt", play.status(500, true), null, 500, "settled", "failed"],
    ["a receipt that says failed", play.saysFailed, null, 200, "unknown", "delivered"],
    ["a receipt nobody can read", play.unreadable, null, 200, "unknown", "delivered"],
    ["200 without a receipt", play.okNoReceipt, null, 200, "unknown", "delivered"],
    ["a body that breaks off", play.cut, null, 200, "settled", "failed"],
    ["200 with a receipt", play.ok, null, 200, "settled", "delivered"],
  ];
  for (const version of ["", "/v1"]) {
    for (const [i, [name, does, thrown, status, payment, delivery]] of cases.entries()) {
      if (version && name === "a receipt nobody can read") continue; // the same reader, one header name
      await t.test(`${version || "/v2"}: ${name}`, async (sub) => {
        const path = `${version}/fail-${i}`;
        plays.set(path, [does]);
        const url = `${origin}${path}`;
        const [total, signatures] = [micro(), signedLines()];
        if (does === play.hang) {
          // The time limit `pay` sets comes up when the service has the payment: not by the clock, which a busy machine can run out
          // while the payment is still being signed.
          const limit = new AbortController();
          const real = AbortSignal.timeout;
          sub.mock.method(AbortSignal, "timeout", (ms) => (ms === 400 ? limit.signal : real.call(AbortSignal, ms)));
          onHang = () => limit.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
        }
        let r;
        try {
          r = await pay(url, { timeoutMs: does === play.hang ? 400 : 60_000 });
          assert.equal(thrown, null, "it returned");
          assert.equal(r.status, status);
          assert.equal(r.settled, payment === "settled");
        } catch (err) {
          assert.ok(err instanceof Pending && thrown, String(err));
          r = err.details;
          assert.match(err.message, /Do NOT retry/);
          assert.ok(err.message.includes(COLLECT_HINT));
        }
        assert.deepEqual([r.payment, r.delivery], [payment, delivery]);
        assert.equal(at(path).paid.length, 1, "one payment left this computer");
        assert.equal(signedLines(), signatures + 1, "one signature");
        assert.equal(micro(), total + 10_000, "one reservation, and it stays counted");
        // The ledger says the same as the answer, on its own.
        const facts = x402Facts(row(r.ledger_id));
        assert.deepEqual([facts.payment, facts.delivery], [payment, delivery]);
        assert.equal(r.collect, delivery !== "delivered");
        assert.equal(isKept(r.ledger_id), delivery !== "delivered", "kept only while an answer is due");
        // A second `pay`: only after a payment that is settled AND delivered.
        if (payment === "settled" && delivery === "delivered") {
          const again = await pay(url);
          assert.equal(again.settled, true, "buying the same thing again works as before");
          assert.notEqual(at(path).paid[0], at(path).paid[1], "a payment of its own");
        } else {
          await assert.rejects(pay(url), rule("duplicate_request"));
          assert.equal(at(path).paid.length, 1);
          assert.equal(signedLines(), signatures + 1);
          assert.equal(micro(), total + 10_000);
        }
      });
    }
  }
});

test("reset before the paid request reached the server: the same states, because nobody can tell from here", async () => {
  const url = `${origin}/never-reached`;
  const lose = async (req) => {
    if (req.headers.get("payment-signature")) throw Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" });
    return fetch(req);
  };
  await assert.rejects(pay(url, { fetchImpl: lose }), (e) => e instanceof Pending && e.details.payment === "unknown" && e.details.delivery === "awaiting");
  assert.equal(at("/never-reached").paid.length, 0);
  const r = await collect(url);
  assert.deepEqual([r.payment, r.delivery], ["settled", "delivered"], "the first payment is the one that arrives");
  assert.equal(at("/never-reached").paid.length, 1);
});

test("a redirect is followed with the same payment, and a server behind it that asks for payment gets no second one", async () => {
  plays.set("/moved", [play.redirect("/free")]);
  const r = await pay(`${origin}/moved`);
  assert.deepEqual([r.status, r.payment, r.delivery], [200, "unknown", "delivered"]);
  plays.set("/moved-to-a-shop", [play.redirect("/another-shop")]);
  plays.set("/another-shop", [play.rejected]);
  const signatures = signedLines();
  const q = await pay(`${origin}/moved-to-a-shop`);
  assert.deepEqual([q.status, q.payment, q.delivery], [402, "unknown", "failed"]);
  assert.equal(signedLines(), signatures + 1);
  for (const v of at("/another-shop").paid) assert.equal(v, at("/moved-to-a-shop").paid[0], "never another payment");
  // A server that redirects in a circle is an answer that never came.
  plays.set("/circle", [play.redirect("/circle")]);
  await assert.rejects(pay(`${origin}/circle`), (e) => e instanceof Pending && e.details.payment === "unknown");
  assert.equal(new Set(at("/circle").paid).size, 1);
});

test("the library makes at most one payment in a run: two requests, the first without one", async () => {
  plays.set("/asks-forever", [play.rejected]);
  await pay(`${origin}/asks-forever`);
  assert.deepEqual([at("/asks-forever").unpaid, at("/asks-forever").paid.length], [1, 1]);
  // The kit's own guard, had the library asked for another: the hook refuses it.
  const src = readFileSync(new URL("../src/x402.js", import.meta.url), "utf8");
  assert.match(src, /if \(signed \|\| rejected \|\| stoppedAfter \|\| heldBack\) return \{ abort: true/);
});

// ---------------------------------------------------------------- asking again

test("--collect sends the same request with the same payment, byte for byte, in both versions; then the kept payment is deleted", async () => {
  for (const [path, name] of [["/lost", "payment-signature"], ["/v1/lost", "x-payment"]]) {
    plays.set(path, [play.reset, play.status(503, false), play.ok]);
    const url = `${origin}${path}?q=1#part`;
    const request = { method: "POST", body: '{"ask":"secret-body"}', headers: { "content-type": "application/json", "x-api-key": "secret-header" } };
    await assert.rejects(pay(url, request), Pending);
    const id = lastId();
    const [total, signatures] = [micro(), signedLines()];
    const file = join(HOME, "x402-unfinished", `${id}.json`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(HOME, "x402-unfinished")).mode & 0o777, 0o700);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8"))), ["v", "id", "header", "value"], "the payment and nothing else");

    const first = await collect(url, request);
    assert.deepEqual([first.status, first.new_signature, first.payment, first.delivery, first.collect], [503, false, "unknown", "failed", true]);
    assert.ok(isKept(id), "still due, still kept");
    const second = await collect(url, request);
    assert.deepEqual([second.status, second.payment, second.payment_basis, second.delivery, second.collect], [200, "settled", "the server's receipt", "delivered", false]);
    assert.match(second.body, /the goods/);

    const { paid, requests } = at(`${path}?q=1`);
    assert.equal(paid.length, 3);
    assert.equal(new Set(paid).size, 1, "one payment, sent three times");
    const sent = requests.filter((r) => r.paid);
    for (const r of sent) {
      assert.deepEqual([r.method, r.body, r.headers["x-api-key"], r.headers["content-type"], r.headers[name]], ["POST", request.body, "secret-header", "application/json", paid[0]]);
    }
    assert.equal(signedLines(), signatures, "nothing new was signed");
    assert.equal(micro(), total, "it counts once");
    assert.ok(!isKept(id), "deleted when the answer arrived");
    assert.equal(x402FactsText(row(id)), "payment: settled (the server's receipt) · delivery: delivered (the service answered HTTP 200)");
    await assert.rejects(collect(url, request), rule("nothing_to_collect"));
    assert.equal((await pay(url, request)).settled, true, "and the same thing can be bought again");
  }
});

test("--collect wants the same request: another link, method, body or header sends nothing", async () => {
  plays.set("/same", [play.reset, play.ok]);
  const url = `${origin}/same`;
  const request = { method: "POST", body: "a", headers: { "x-key": "1" } };
  await assert.rejects(pay(url, request), Pending);
  for (const [u, over, expected] of [
    [`${url}?x`, {}, "nothing_to_collect"],
    [url, { method: "PUT" }, "nothing_to_collect"],
    [url, { body: "b" }, "nothing_to_collect"],
    [url, { headers: {} }, "request_changed"],
    [url, { headers: { "x-key": "2" } }, "request_changed"],
    [url, { chain: "solana" }, "nothing_to_collect"],
  ]) {
    await assert.rejects(collect(u, { ...request, ...over }), (e) => rule(expected)(e) && e.message.length < 600 && !/"1"|"2"/.test(e.message), JSON.stringify(over));
  }
  assert.equal(at("/same").paid.length, 1);
  // Header names do not differ by their case or order.
  assert.equal((await collect(url, { ...request, headers: { "X-Key": "1" } })).delivery, "delivered");
  // A `pay` with another header is still the same request.
  plays.set("/same-2", [play.reset]);
  await assert.rejects(pay(`${origin}/same-2`, { headers: { "x-key": "1" } }), Pending);
  await assert.rejects(pay(`${origin}/same-2`, { headers: { "x-key": "2" } }), rule("duplicate_request"));
  assert.equal(at("/same-2").paid.length, 1);
});

test("a kept payment that is not the one the ledger recorded is never sent", async () => {
  plays.set("/swapped", [play.reset, play.ok]);
  await assert.rejects(pay(`${origin}/swapped`), Pending);
  const file = join(HOME, "x402-unfinished", `${lastId()}.json`);
  const o = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...o, value: Buffer.from("{}").toString("base64") }));
  await assert.rejects(collect(`${origin}/swapped`), rule("nothing_to_collect"));
  writeFileSync(file, "junk");
  await assert.rejects(collect(`${origin}/swapped`), rule("nothing_to_collect"));
  assert.equal(at("/swapped").paid.length, 1);
  await assert.rejects(pay(`${origin}/swapped`), rule("duplicate_request"), "losing the file does not open the way to a second payment");
});

test("--collect obeys the stop, the owner's choice of modules and the owner's limits; its own amount is not counted twice", async () => {
  const { setStop } = await import("../src/stop.js");
  const { unstop } = await import("./stop-helpers.js");
  plays.set("/limits", [play.reset, play.ok]);
  const url = `${origin}/limits`;
  await assert.rejects(pay(url), Pending);
  setStop();
  await assert.rejects(collect(url), (e) => e instanceof Refused && /stop/.test(e.refusals[0].rule));
  assert.equal((await cli("pay", url, "--collect")).code, 3);
  assert.equal(at("/limits").paid.length, 1, "nothing was sent while stopped");
  unstop();
  setPolicy({ modules: "trading" });
  await assert.rejects(collect(url), rule("module_not_enabled"));
  assert.equal(at("/limits").paid.length, 1);
  setPolicy({ modules: "trading,payments,identity,automation" });
  setPolicy({ perTx: "0.005" });
  await assert.rejects(collect(url), rule("max_usd_per_tx"));
  // The 24-hour limit is exactly used up, and this payment is part of it.
  setPolicy({ perTx: "1", perDay: String(micro() / 1e6) });
  await assert.rejects(pay(`${origin}/limits?other`), rule("max_usd_per_day"));
  assert.equal((await collect(url)).delivery, "delivered");
  setPolicy({ perTx: "1", perDay: "100" });
});

// ---------------------------------------------------------------- the same request twice

test("two runs at once for the same request: one payment", async () => {
  plays.set("/twins", [play.ok]);
  // The quote goes out without the caller's headers; the payment's own ask carries them. That ask is held until the other run is there
  // too, so both have passed the early look at the ledger and only the one under the lock is left.
  const asked = new Set();
  let open;
  const both = new Promise((r) => (open = r));
  gate = async (req) => {
    if (!req.headers["x-run"]) return;
    asked.add(req.headers["x-run"]);
    if (asked.size === 2) open();
    await both;
  };
  const total = micro();
  const runs = await Promise.all(["a", "b"].map((who) => cli("pay", `${origin}/twins`, "--skip-check", "--json", "--header", `x-run: ${who}`)));
  gate = null;
  assert.equal(at("/twins").paid.length, 1, "one payment");
  assert.equal(micro(), total + 10_000, "one reservation");
  assert.deepEqual(runs.map((r) => r.code).sort(), [0, 3], runs.map((r) => r.stderr).join("\n"));
  assert.equal(JSON.parse(runs.find((r) => r.code === 3).stdout).refused[0].rule, "duplicate_request");
  // A run that starts after a finished one buys it again; one that was already getting ready does not.
  const request = { method: "GET", url: `${origin}/twins` };
  assert.deepEqual(duplicateRefusals(read(), request, Date.now(), paymentsKnown(read())), []);
  const [late] = duplicateRefusals(read(), request, Date.now(), new Set());
  assert.match(late.message, /another run paid for this same request while this one was getting ready .* To buy it a second time on purpose, run the command again\./);
  assert.equal(late.earlier.collect, false);
});

test("a reservation of a run at work is in the way; one that ended without signing is not; an older kit's open row is, for half an hour", async () => {
  const request = { method: "GET", url: `${origin}/rows` };
  const { requestDigest } = await import("../src/x402-unfinished.js");
  const first = { kind: "x402", status: "submitted", chain: "base", asset: "USDC", usd: 0.01, to: PAY_TO, url: request.url };
  const now = Date.now();
  const running = record({ ...first, request_hmac: requestDigest(request) });
  assert.match(duplicateRefusals(read(), request, now)[0].message, /another run is paying for this same request/);
  assert.deepEqual(duplicateRefusals(read(), request, now + 11 * 60_000), []);
  record({ id: running.id, status: "failed", reason: "nothing signed" });
  assert.deepEqual(duplicateRefusals(read(), request, now), []);
  const old = record(first); // no digest: written by an older kit
  record({ id: old.id, status: "signed_unconfirmed" });
  assert.equal(duplicateRefusals(read(), request, now)[0].earlier.collect, false);
  assert.deepEqual(duplicateRefusals(read(), request, now + 31 * 60_000), []);
  record({ id: old.id, status: "confirmed", http_status: 500 });
  assert.deepEqual(duplicateRefusals(read(), request, now), [], "an older kit called that finished");
});

// ---------------------------------------------------------------- the local key is lost

const KEY = join(HOME, "local-hmac.key");
/** Run `f` with the local key gone (the kit then makes another one), and put the first key back. */
async function withoutKey(f) {
  renameSync(KEY, `${KEY}.aside`);
  try {
    return await f();
  } finally {
    renameSync(`${KEY}.aside`, KEY);
  }
}
const CANNOT_TELL = /cannot tell whether it was for this same request/;

test("the local key is lost: an earlier payment at the same link stays in the way, and the refusal says what the kit cannot tell", async () => {
  plays.set("/key-open", [play.reset, play.ok]);
  plays.set("/key-settled", [play.status(500, true), play.ok]);
  const open = { method: "POST", url: `${origin}/key-open#a`, body: "secret-body-a" };
  const settled = { method: "GET", url: `${origin}/key-settled` };
  await assert.rejects(pay(open.url, open), Pending);
  const openId = lastId();
  await pay(settled.url);
  const settledId = lastId();
  assert.match(row(openId).key_hmac, /^[0-9a-f]{16}$/);
  let secondId;
  await withoutKey(async () => {
    const signatures = signedLines();
    // The same request, and another one at the same link: the kit cannot tell them apart now, so neither is paid.
    for (const over of [{}, { url: `${origin}/key-open` }, { body: "b" }, { method: "PUT" }]) {
      const r = { ...open, ...over };
      await assert.rejects(pay(r.url, r), (e) => rule("duplicate_request")(e) && CANNOT_TELL.test(e.refusals[0].message) && /`sato-agent reconcile` looks up whether the money moved/.test(e.refusals[0].message) && /--give-up/.test(e.refusals[0].message) && !/--collect/.test(e.refusals[0].message), JSON.stringify(over));
    }
    await assert.rejects(pay(settled.url), (e) => rule("duplicate_request")(e) && CANNOT_TELL.test(e.refusals[0].message) && /reconcile/.test(e.refusals[0].message) && /--give-up/.test(e.refusals[0].message));
    for (const [request, id] of [[open, openId], [settled, settledId]]) {
      const [r] = duplicateRefusals(read(), request);
      assert.deepEqual([r.earlier.id, r.earlier.collect, r.earlier.same_request], [id, false, null]);
      assert.ok(r.message.length <= 480, `${r.message.length}: Refused prints 500 characters`);
      // A signed payment is never sent because a link is the same.
      await assert.rejects(collect(request.url, request), (e) => rule("nothing_to_collect")(e) && CANNOT_TELL.test(e.message) && /never sent because the link is the same/.test(e.message) && e.refusals[0].message.length <= 480);
    }
    assert.deepEqual([at("/key-open").paid.length, at("/key-settled").paid.length, signedLines()], [1, 1, signatures], "nothing was signed or sent");
    const doc = JSON.parse((await cli("pay", settled.url, "--skip-check", "--json")).stdout);
    assert.deepEqual([doc.sato_agent.next.by, doc.sato_agent.next.action], ["agent", "check_outcome"]);
    assert.match(doc.sato_agent.next.message, CANNOT_TELL);
    // Another link is not in the way.
    assert.deepEqual(duplicateRefusals(read(), { ...open, url: `${origin}/key-open?other` }), []);
    assert.equal((await pay(`${origin}/key-other`)).settled, true);
    assert.equal((await reconcile(chain(false, -3600))).spends.find((s) => s.id === openId).what_next, null, "no hint to an ask that would be refused");

    // The owner's way out finds that same payment.
    assert.match(giveUpPlan(read(), open).refusal.message, /from 30 minutes after it was signed/);
    const later = giveUpPlan(read(), open, Date.now() + 31 * 60_000);
    assert.equal(later.row.id, openId);
    assert.match(later.card.join("\n"), CANNOT_TELL);
    const asked = await cli("pay", settled.url, "--give-up");
    assert.equal(asked.code, 5, asked.stderr);
    assert.match(asked.stdout + asked.stderr, CANNOT_TELL);
    const done = await cli("pay", settled.url, "--give-up", "--approve", codeAsked());
    assert.equal(done.code, 0, done.stderr);
    assert.equal(row(settledId).given_up, true);
    assert.equal((await pay(settled.url)).delivery, "delivered");

    plays.set("/key-new", [play.reset]);
    await assert.rejects(pay(`${origin}/key-new`), Pending);
    secondId = lastId();
    assert.notEqual(row(secondId).key_hmac, row(openId).key_hmac);
  });
  // The first key is back: its own rows are known again, and those of the key in between are not.
  assert.equal((await collect(open.url, open)).delivery, "delivered");
  assert.deepEqual(duplicateRefusals(read(), { ...open, body: "b" }), []);
  const [r] = duplicateRefusals(read(), { method: "GET", url: `${origin}/key-new` });
  assert.deepEqual([r.earlier.id, r.earlier.same_request], [secondId, null]);
});

test("a run at work under another key, and one that finished meanwhile, are in the way by their link", async () => {
  const { requestDigest } = await import("../src/x402-unfinished.js");
  const request = { method: "GET", url: `${origin}/key-rows` };
  const known = paymentsKnown(read());
  const first = { kind: "x402", status: "submitted", chain: "base", asset: "USDC", usd: 0.01, to: PAY_TO, url: request.url };
  const running = record({ ...first, request_hmac: "a".repeat(64), key_hmac: "b".repeat(16) });
  assert.match(duplicateRefusals(read(), request)[0].message, /another run is paying at this same link.*cannot tell whether it is for this same request/);
  record({ id: running.id, status: "confirmed", http_status: 200, delivery: "delivered" });
  assert.deepEqual(duplicateRefusals(read(), request), [], "finished: another payment is as good as a first one");
  assert.match(duplicateRefusals(read(), request, Date.now(), known)[0].message, /another run paid at this same link while this one was getting ready/);
  assert.deepEqual(duplicateRefusals(read(), request, Date.now(), paymentsKnown(read())), []);
  // A row of this same key keeps its exact match.
  const own = record({ ...first, request_hmac: requestDigest(request) });
  record({ id: own.id, status: "signed" });
  assert.equal(duplicateRefusals(read(), request)[0].earlier.same_request, true);
});

test("a row with a digest and no key id: the same digest is the same request; a different one counts only when this key can vouch for the row", async () => {
  const { headersDigest, requestDigest } = await import("../src/x402-unfinished.js");
  const url = `${origin}/no-key-id`;
  const [a, b] = [{ method: "GET", url }, { method: "GET", url: `${url}#x`, body: "b" }];
  const open = (more) => {
    const r = record({ kind: "x402", status: "submitted", chain: "base", asset: "USDC", usd: 0.01, to: PAY_TO, url, ...more });
    record({ id: r.id, status: "signed_unconfirmed" });
    return r.id;
  };
  const close = (id) => record({ id, given_up: true });
  let id = open({ request_hmac: requestDigest(a), headers_hmac: headersDigest({}) });
  assert.equal(duplicateRefusals(read(), a)[0].earlier.same_request, true);
  assert.deepEqual(duplicateRefusals(read(), b), [], "this key made the row, so its digest is of another request");
  close(id);
  id = open({ request_hmac: requestDigest(a), headers_hmac: headersDigest({ "x-key": "1" }) });
  assert.equal(duplicateRefusals(read(), a)[0].earlier.same_request, true);
  const [r] = duplicateRefusals(read(), b, Date.now() + 40 * 60_000);
  assert.deepEqual([r.earlier.id, r.earlier.same_request], [id, null], "nothing here shows which key made it");
  assert.match(r.message, CANNOT_TELL);
  assert.equal(giveUpPlan(read(), b, Date.now() + 31 * 60_000).row.id, id);
  close(id);
  assert.deepEqual(duplicateRefusals(read(), b), []);
});

test("a gift card is told apart by its invoice when the local key is lost, because all of them are paid at one address", async () => {
  plays.set("/card-key", [play.reset]);
  const request = (n) => ({ method: "POST", url: `${origin}/card-key`, body: JSON.stringify({ invoice_id: `inv-key-${n}` }) });
  await assert.rejects(pay(request(1).url, { ...request(1), tag: { purchase: "giftcard", invoice_id: "inv-key-1" } }), Pending);
  await withoutKey(() => {
    assert.match(duplicateRefusals(read(), request(1))[0].message, /giftcard status inv-key-1/);
    assert.deepEqual(duplicateRefusals(read(), request(2)), []);
  });
});

test("a damaged local key: nothing is paid, the error says what a new key costs, and reconcile still works", async () => {
  plays.set("/key-damaged", [play.reset]);
  await assert.rejects(pay(`${origin}/key-damaged`), Pending);
  await withoutKey(async () => {
    writeFileSync(KEY, "junk\n");
    await assert.rejects(pay(`${origin}/key-damaged`), (e) => /is not a 32-byte key/.test(e.message) && /Put the original back/.test(e.message) && /can no longer tell which paid requests are the same/.test(e.message) && !/junk/.test(e.message));
    assert.ok((await reconcile(chain(false, -3600))).spends.length > 0);
    assert.equal((await cli("status")).code, 0);
  });
  assert.equal(at("/key-damaged").paid.length, 1);
});

test("--collect for a payment of an older kit says that no signed payment is kept, not that the headers differ", async () => {
  const url = `${origin}/older-kit`;
  const old = record({ kind: "x402", status: "submitted", chain: "base", asset: "USDC", usd: 0.01, to: PAY_TO, url });
  record({ id: old.id, status: "signed_unconfirmed" });
  await assert.rejects(collect(url), (e) => rule("nothing_to_collect")(e) && /no signed payment is kept here/.test(e.message) && !/headers/.test(e.message));
});

test("the card of --give-up names who says that the payment is settled", async () => {
  const card = (over, more = {}) => {
    const url = `${origin}/card-${Math.random()}`;
    const r = record({ kind: "x402", status: "submitted", chain: "base", asset: "USDC", usd: 0.01, to: PAY_TO, url, ...over });
    record({ id: r.id, status: "confirmed", ...more });
    return giveUpPlan(read(), { method: "GET", url }).card.join("\n");
  };
  const other = { request_hmac: "a".repeat(64), key_hmac: "b".repeat(16) };
  const byServer = card(other, { http_status: 500, delivery: "failed" });
  assert.match(byServer, /The service's receipt says that this payment is settled\. That is the service's word; the kit has not looked at the chain\. The service did not deliver\. Giving up does not bring the money back\./);
  const byChain = card(other, { reconciled: true, delivery: "awaiting" });
  assert.match(byChain, /The chain shows that this payment is settled\. No answer has arrived\. Giving up does not bring the money back\./);
  assert.match(card(other, { http_status: 200, delivery: "unknown" }), /Nobody knows whether the answer arrived\./);
});

// ---------------------------------------------------------------- what the chain proves

/** A Base client that answers one question: was the nonce used? `later`: how far past now its finalized block is. */
const chain = (used, later = 3600) => ({
  evm: () => ({
    getChainId: async () => evmChain("base").chainId,
    getBlock: async ({ blockTag }) => ({ number: blockTag === "latest" ? 1050n : 1000n, hash: `0x${"0b".repeat(32)}`, timestamp: BigInt(Math.floor(Date.now() / 1000) + later) }),
    readContract: async () => used,
  }),
});

test("reconcile proves the payment and says nothing about the delivery: the answer can still be collected", async () => {
  plays.set("/proved", [play.reset, play.ok]);
  const url = `${origin}/proved`;
  await assert.rejects(pay(url), Pending);
  const id = lastId();
  const res = await reconcile(chain(true));
  const s = res.spends.find((x) => x.id === id);
  assert.deepEqual([s.payment, s.payment_basis, s.delivery, s.what_next], ["settled", "the chain", "awaiting", COLLECT_HINT]);
  const text = reconcileLines(res).join("\n");
  assert.ok(text.includes("    payment: settled (the chain) · delivery: awaiting an answer\n") && text.includes(COLLECT_HINT));
  assert.ok(isKept(id), "the answer is still due");
  const [refusal] = duplicateRefusals(read(), { method: "GET", url });
  assert.match(refusal.message, /already paid for and not delivered/);
  const r = await collect(url);
  assert.deepEqual([r.payment, r.payment_basis, r.delivery], ["settled", "the chain", "delivered"], "the server's word does not replace the chain's");
});

test("expired and never used: a recoverable failure, and only then can the same request be paid for again", async () => {
  plays.set("/expired", [play.reset, play.ok]);
  const url = `${origin}/expired`;
  await assert.rejects(pay(url), Pending);
  const id = lastId();
  // Not expired yet by the chain's clock: nothing changes.
  await reconcile(chain(false, -3600));
  assert.equal(row(id).status, "signed_unconfirmed");
  await assert.rejects(pay(url), rule("duplicate_request"));
  const total = micro();
  const res = await reconcile(chain(false));
  const s = res.spends.find((x) => x.id === id);
  assert.deepEqual([s.payment, s.payment_basis, s.delivery], ["not_settled", "the chain", null]);
  assert.match(reconcileLines(res).join("\n"), /payment: proven not settled \(the chain\) · delivery: none due\n {4}This request can be paid for again: that is a new payment, with the usual checks\./);
  assert.ok(!isKept(id), "the signed payment has no use left");
  assert.equal(at("/expired").paid.length, 1);
  await assert.rejects(collect(url), (e) => rule("nothing_to_collect")(e) && /never moved money and never can/.test(e.message));
  const again = await pay(url);
  assert.equal(again.settled, true);
  assert.notEqual(at("/expired").paid[0], at("/expired").paid[1], "a new payment");
  const nonces = at("/expired").paid.map((v) => decodePaymentSignatureHeader(v).payload.authorization.nonce);
  assert.notEqual(nonces[0], nonces[1]);
  assert.ok(micro() <= total, "the released amount made room for it");
});

// ---------------------------------------------------------------- giving up, and tidying

test("the owner can give up: settled and not delivered at once, an open one from half an hour; the money keeps counting", async () => {
  plays.set("/lemon", [play.status(500, true), play.ok]);
  const url = `${origin}/lemon`;
  const request = { method: "GET", url };
  await pay(url);
  const id = lastId();
  const total = micro();
  const plan = giveUpPlan(read(), request);
  assert.equal(plan.row.id, id);
  assert.match(plan.card.join("\n"), /The service's receipt says that this payment is settled\. .* Giving up does not bring the money back\./);
  // The command: a preview, then the owner's one-time code. Without a code nothing changes.
  assert.equal((await cli("pay", url, "--give-up", "--dry-run")).code, 0);
  const asked = await cli("pay", url, "--give-up", "--json");
  assert.equal(asked.code, 5, asked.stderr);
  assert.ok(isKept(id));
  await assert.rejects(pay(url), rule("duplicate_request"));
  const done = await cli("pay", url, "--give-up", "--approve", codeAsked());
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /^Given up: 0\.01 USDC on Base to 0x1{40}, signed .* UTC\.\n {2}payment: settled \(the server's receipt\) · delivery: failed \(HTTP 500; the owner gave it up\)\n/);
  assert.ok(!isKept(id));
  assert.equal(micro(), total, "what was paid still counts");
  await assert.rejects(collect(url), rule("nothing_to_collect"));
  assert.equal((await pay(url)).delivery, "delivered");

  plays.set("/open", [play.reset]);
  const open = { method: "GET", url: `${origin}/open` };
  await assert.rejects(pay(open.url), Pending);
  assert.match(giveUpPlan(read(), open).refusal.message, /from 30 minutes after it was signed/);
  assert.throws(() => giveUp(open, lastId()), rule("nothing_to_give_up"));
  const later = giveUpPlan(read(), open, Date.now() + 31 * 60_000);
  assert.match(later.card.join("\n"), /Nobody knows whether this payment moved money/);
  assert.equal(giveUpPlan(read(), { method: "GET", url: `${origin}/unheard-of` }).refusal.rule, "nothing_to_give_up");
});

test("a kept payment is deleted when it has no use left, and after a week whatever happened", async () => {
  plays.set("/old", [play.reset]);
  await assert.rejects(pay(`${origin}/old`), Pending);
  const id = lastId();
  tidyKept(read());
  assert.ok(isKept(id), "an answer is due");
  const past = new Date(Date.now() - (KEEP_DAYS * 86_400_000 + 60_000));
  utimesSync(join(HOME, "x402-unfinished", `${id}.json`), past, past);
  tidyKept(read());
  assert.ok(!isKept(id));
  await assert.rejects(collect(`${origin}/old`), (e) => rule("nothing_to_collect")(e) && /not kept here any more/.test(e.message));
  await assert.rejects(pay(`${origin}/old`), rule("duplicate_request"), "still open: the deletion does not say how it ended");
});

test("a folder that cannot take the signed payment stops it before anything is signed", async () => {
  const { chmodSync, rmSync } = await import("node:fs");
  const dir = join(HOME, "x402-unfinished");
  const aside = `${dir}.aside`;
  if (existsSync(dir)) renameSync(dir, aside);
  writeFileSync(dir, "in the way");
  const [total, signatures] = [micro(), signedLines()];
  try {
    await assert.rejects(pay(`${origin}/no-room`), (e) => !(e instanceof Pending));
  } finally {
    rmSync(dir);
    if (existsSync(aside)) renameSync(aside, dir);
    chmodSync(dir, 0o700);
  }
  assert.deepEqual([micro(), signedLines(), at("/no-room").paid.length], [total, signatures, 0]);
});

// ---------------------------------------------------------------- the command line, and what leaves it

test("the commands: a lost answer, the refusal of a second payment, --collect, and a service that failed after it was paid", async () => {
  plays.set("/cli", [play.reset, play.ok]);
  const url = `${origin}/cli`;
  const more = ["--method", "POST", "--data", "secret-body", "--header", "x-api-key: secret-header"];
  const lost = await cli("pay", url, ...more, "--skip-check");
  assert.equal(lost.code, 4);
  assert.match(lost.stderr, /It may still land\. It stays counted against the limits\. Do NOT retry/);
  assert.ok(lost.stderr.includes(COLLECT_HINT));
  const second = await cli("pay", url, ...more, "--skip-check", "--json");
  assert.equal(second.code, 3);
  const doc = JSON.parse(second.stdout);
  assert.deepEqual([doc.refused[0].rule, doc.refused[0].earlier.collect, doc.sato_agent.next.by, doc.sato_agent.next.action, doc.sato_agent.next.args], ["duplicate_request", true, "agent", "collect", null]);
  assert.equal(doc.refused[0].earlier.payment, "unknown");

  const before = readFileSync(join(HOME, "ledger.jsonl"), "utf8");
  const dry = await cli("pay", url, ...more, "--collect", "--dry-run");
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /^DRY RUN: --collect would send this request again .* Nothing new would be signed\. Nothing was sent\./);
  assert.equal(at("/cli").paid.length, 1);
  assert.equal(readFileSync(join(HOME, "ledger.jsonl"), "utf8"), before);

  // While it is open: the payment, the digests, the body and the header are in no output and no other file.
  const value = at("/cli").paid[0];
  const outputs = [lost, second, dry, ...(await Promise.all([["history"], ["history", "--json"], ["status"], ["status", "--json"], ["proof"], ["proof", "--json"]].map((a) => cli(...a))))];
  for (const [i, o] of outputs.entries()) {
    for (const [name, word] of [["payment", value], ["part of the payment", value.slice(20, 60)], ["body", "secret-body"], ["header", "secret-header"], ["digest", "_hmac"]]) {
      assert.ok(!`${o.stdout}${o.stderr}`.includes(word), `output ${i} prints the ${name}`);
    }
  }
  const files = readdirSync(HOME, { recursive: true }).map((f) => join(HOME, f)).filter((f) => statSync(f).isFile());
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const word of ["secret-body", "secret-header"]) assert.ok(!text.includes(word), f);
    if (!f.includes("x402-unfinished")) assert.ok(!text.includes(value.slice(20, 60)), f);
  }
  const history = JSON.parse((await cli("history", "--json")).stdout);
  const shown = (history.actions ?? history.spends ?? Object.values(history).find(Array.isArray)).at(-1);
  assert.deepEqual([shown.payment, shown.delivery], ["unknown", "awaiting"]);
  assert.match((await cli("status")).stdout, /payment: signed, outcome not known · delivery: awaiting an answer/);

  const got = await cli("pay", url, ...more, "--collect", "--approve", "whatever", "--skip-check");
  assert.equal(got.code, 0, got.stderr);
  assert.match(got.stdout, /^Asked again with the payment of 0\.01 USDC on Base to 0x1{40}, signed .*\. Nothing new was signed\.\n {2}payment: {2}settled \(the server's receipt\)\n {2}delivery: delivered \(the service answered HTTP 200\)\n/);
  assert.match(got.stdout, /the goods/);
  assert.equal(at("/cli").paid[1], value);

  plays.set("/cli-500", [play.status(500, true), play.status(402, false), play.ok]);
  const failed = await cli("pay", `${origin}/cli-500`, "--skip-check", "--json");
  assert.equal(failed.code, 0, "the payment itself went through, as before");
  const f = JSON.parse(failed.stdout);
  assert.deepEqual([f.settled, f.payment, f.payment_basis, f.delivery, f.collect, f.sato_agent.next.action, f.sato_agent.next.args], [true, "settled", "the server's receipt", "failed", true, "collect", null]);
  const used = await cli("pay", `${origin}/cli-500`, "--collect");
  assert.equal(used.code, 0);
  assert.match(used.stdout, /The service did not deliver \(HTTP 402\)\. HTTP 402 to a payment that was already used can mean that the server took it the first time\. Do NOT pay for it again\./);
  assert.match(used.stdout, /payment: {2}settled \(the server's receipt\)/, "a 402 does not take the settlement back");
  assert.equal((await cli("pay", `${origin}/cli-500`, "--collect", "--json")).code, 0);

  // Lost again.
  plays.set("/cli-lost", [play.reset]);
  await cli("pay", `${origin}/cli-lost`, "--skip-check");
  const again = await cli("pay", `${origin}/cli-lost`, "--collect", "--json");
  assert.equal(again.code, 4);
  const p = JSON.parse(again.stdout);
  assert.deepEqual([p.pending.new_signature, p.pending.payment, p.pending.delivery], [false, "unknown", "awaiting"]);

  for (const args of [["pay", url, "--collect", "--give-up"], ["send", "--collect"], ["history", "--give-up"], ["buy", "a gift card", "--collect"]]) assert.equal((await cli(...args)).code, 2, args.join(" "));
});

test("a skipped check: the ledger says which command and link, never the data or the headers, and an older line that has them is not shown", async () => {
  plays.set("/skipped", [play.ok]);
  const url = `${origin}/skipped`;
  assert.equal((await cli("pay", url, "--method", "POST", "--data", "new-secret-body", "--header", "x-api-key: new-secret-header", "--skip-check")).code, 0);
  const row = read().rows.findLast((r) => r.kind === "check");
  assert.deepEqual([row.status, row.intent.cmd, row.intent.url, row.intent.method, row.intent.skip_check], ["skipped", "pay", url, "POST", true]);
  assert.ok(!("data" in row.intent) && !("headers" in row.intent), JSON.stringify(row.intent));
  assert.ok(!readFileSync(join(HOME, "ledger.jsonl"), "utf8").includes("new-secret-body"));

  // A line of an older kit stays as it is in the sealed ledger; no command prints what it should not have kept.
  record({ kind: "check", status: "skipped", intent: { cmd: "pay", chain: "base", url, method: "POST", headers: { "x-api-key": "sha256:0123456789abcdef" }, data: "old-secret-body", skip_check: true } });
  const line = readFileSync(join(HOME, "ledger.jsonl"), "utf8");
  assert.ok(line.includes("old-secret-body"));
  const shown = JSON.parse((await cli("status", "--json")).stdout).checks.at(-1);
  assert.deepEqual([shown.status, shown.intent], ["skipped", { cmd: "pay", chain: "base", url, method: "POST", skip_check: true }]);
  for (const args of [["status"], ["status", "--json"], ["history"], ["history", "--json"], ["proof", "--json"]]) {
    const o = await cli(...args);
    for (const word of ["old-secret-body", "sha256:0123456789abcdef"]) assert.ok(!`${o.stdout}${o.stderr}`.includes(word), `${args.join(" ")} prints ${word}`);
  }
  assert.equal(readFileSync(join(HOME, "ledger.jsonl"), "utf8"), line, "the ledger is not rewritten");
});

test("rows of a purchase keep their own delivery check: never kept, never collected here", async () => {
  plays.set("/card", [play.reset]);
  const request = { method: "POST", url: `${origin}/card`, body: '{"invoice_id":"inv-1"}' };
  await assert.rejects(pay(request.url, { ...request, tag: { purchase: "giftcard", invoice_id: "inv-1" } }), (e) => e instanceof Pending && e.details.collect === false && !e.message.includes("--collect"));
  const id = lastId();
  assert.ok(!isKept(id));
  await assert.rejects(collect(request.url, request), (e) => rule("nothing_to_collect")(e) && /giftcard status inv-1/.test(e.message));
  const [r] = duplicateRefusals(read(), request);
  assert.ok(/giftcard status inv-1/.test(r.message) && !/--collect/.test(r.message));
  assert.equal(giveUpPlan(read(), request, Date.now() + 40 * 60_000).refusal.rule, "nothing_to_give_up");
  assert.match(x402FactsText(actions().find((a) => a.id === id)), /delivery: see `sato-agent giftcard status inv-1`/);
});
