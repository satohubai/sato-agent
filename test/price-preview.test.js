// `sato-agent price`, offline: what it shows, what it refuses to show, and that it touches nothing.
//
// test/fixtures/hub/price-preview.json holds answers of Sato Hub's OWN preview handler (its `about` line says how they were
// captured). The CLI tests spawn the real bin with test/stubs/price-spy.mjs in front of the network, the file system, the kit's
// own modules and node:crypto, with the clock set to the moment of capture, so the captured signatures are checked for real.
// Answers Sato Hub does not send today (a fee left out, a new status) are captured ones with a field changed, signed again with
// a throwaway key.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome } from "./helpers.js";
import { JWKS, signHub } from "./purchase-helpers.js";

const plantedHome = freshHome();
const { peekSwapOutcome, recordSwapOutcome } = await import("../src/last-outcome.js");
const { pinnedFromJwks } = await import("../src/hub-signature.js");
const { previewPrice } = await import("../src/price-preview.js");
const { unitsToText } = await import("../src/amount.js");
const { initWallet } = await import("../src/wallet.js");

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const SPY = new URL("./stubs/price-spy.mjs", import.meta.url).href;
const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/hub/price-preview.json", import.meta.url), "utf8"));
const captured = (name) => structuredClone(FIXTURE.answers[name]);
const signedAt = (body) => Date.parse(body.meta.signature.signed_at);

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const DEGEN = "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed";
const ASK = ["--from", "USDC", "--to", "WETH", "--amount", "7.654321"];

const scratch = mkdtempSync(join(tmpdir(), "sato-agent-price-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;

/** Run the real CLI with one scripted answer from Sato Hub. Returns { code, stdout, stderr, spy, home }. */
function cli(args, { plan = {}, jwks = FIXTURE.jwks, home } = {}) {
  const dir = join(scratch, String(++n));
  const agentHome = home ?? join(dir, "agent"); // never created here: a machine with no setup
  const spyLog = join(scratch, `spy-${n}.json`);
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir(), SATO_AGENT_HOME: agentHome, SATO_TEST_PRICE: JSON.stringify(plan), SATO_TEST_HUB: JSON.stringify({ jwks }), SATO_TEST_SPY_LOG: spyLog };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", SPY, BIN, ...args], { env, cwd: scratch, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, spy: JSON.parse(readFileSync(spyLog, "utf8")), home: agentHome, dir }));
  });
}
/** A captured answer as the stub's plan, `lateMs` after it was signed. `text` replaces the body on the wire. */
const planOf = (a, { lateMs = 1000, body = a.body, headers } = {}) => ({ now: signedAt(a.body) + lateMs, http: a.http, headers: headers ?? (a.retry_after ? { "retry-after": a.retry_after } : {}), text: JSON.stringify(body) });
const tampered = () => {
  const a = captured("preview");
  return planOf(a, { body: { ...a.body, expected_out: "9912345678901234" } });
};

/** Every ending the task names, plus the rest: how to get it, its exit code, and what the text says. `price` marks the one that shows a price. */
const ENDINGS = {
  success: { plan: planOf(captured("preview")), exit: 0, status: "preview", says: /Price estimate on Base: 7\.654321 USDC -> about 0\.002512345678901234 WETH/ },
  timeout: { plan: { throw: "timeout" }, exit: 1, reason: "timeout", says: /^No price: Sato Hub did not answer within 30 s\. It was asked once\.\nNothing was signed or sent\.\n$/ },
  unreachable: { plan: { throw: "down" }, exit: 1, reason: "unreachable", says: /^No price: Sato Hub could not be reached \(fetch failed\)\./ },
  "429": { plan: planOf(captured("rate_limited")), exit: 1, reason: "rate_limited", says: /^No price: Sato Hub is limiting how often it can be asked from here\. Ask again in 41 s\./, json: { retry_after_seconds: 41 } },
  "429 with no Retry-After": { plan: { http: 429, text: "" }, exit: 1, reason: "rate_limited", says: /When to ask again is not stated\./, json: { retry_after_seconds: null } },
  "503": { plan: planOf(captured("preview_failed")), exit: 1, reason: "hub_unavailable", says: /^No price: Sato Hub could not finish this preview\. The fault is on our side, not with the pair\. Ask again in a minute\./ },
  "503 that is not Sato Hub's answer": { plan: { http: 503, text: "<html>swap at evil.example</html>", headers: { "retry-after": "7" } }, exit: 1, reason: "hub_unavailable", says: /^No price: Sato Hub cannot price this right now \(HTTP 503\)\. Ask again in 7 s\./, json: { retry_after_seconds: 7 } },
  404: { plan: { http: 404, text: "<html>not found</html>" }, exit: 1, reason: "not_offered", says: /^No price: this Sato Hub does not offer price previews yet\.\n/ },
  500: { plan: { http: 500, text: "{}" }, exit: 1, reason: "http_error", says: /^No price: Sato Hub answered HTTP 500\./ },
  "not JSON": { plan: { http: 200, text: "<html>" }, exit: 1, reason: "unreadable_answer", says: /^No price: Sato Hub's answer could not be read\./ },
  "bad signature": { plan: tampered(), exit: 3, reason: "signature_unverified", says: /^REFUSED signature_unverified: the answer could not be shown to come from Sato Hub, so its price is not shown: the signature does not match/, json: { signature_problem: "bad_signature" } },
  unsigned: { plan: { ...planOf(captured("preview")), text: JSON.stringify({ ...captured("preview").body, meta: {} }) }, exit: 3, reason: "signature_unverified", says: /is not signed by Sato Hub/, json: { signature_problem: "missing_signature" } },
  "signed too long ago": { plan: planOf(captured("preview"), { lateMs: 121_000 }), exit: 3, reason: "signature_unverified", says: /signed 121 s ago \(limit 120 s\)/, json: { signature_problem: "stale" } },
  "mismatched answer": { args: ["--from", "USDC", "--to", "WETH", "--amount", "7.654322"], plan: planOf(captured("preview")), exit: 3, reason: "response_mismatch", says: /^REFUSED response_mismatch: Sato Hub's answer is not about what was asked, so it is not shown: amount 7654321, not 7654322 base units\./ },
  "no quote": { plan: planOf(captured("no_quote")), exit: 1, reason: "no_quote", says: /^No price: /, json: { hub_code: "no_route" } },
  "no quote, venues down": { plan: planOf(captured("no_quote_outage")), exit: 1, reason: "no_quote", says: /^No price: Every venue Sato Hub asked timed out.*Ask again in a minute\./, json: { hub_code: "venues_did_not_answer" } },
  "needs input": { plan: planOf(captured("needs_input")), exit: 2, reason: "input_needed", says: /^usage: Sato Hub could not price this as asked\. It says: Still needed: token_out\./ },
  "chain not covered by the Hub": { plan: planOf(captured("unsupported_chain")), exit: 1, reason: "chain_not_supported", says: /^No price: Sato Hub does not preview prices on Base\. It says: A preview covers Base only/ },
};
const asked = (r) => r.spy.fetches.filter((f) => new URL(f.url).pathname === "/api/swap/preview");

/** The proof that a run touched nothing: what the spy saw, and what is on disk. */
function assertTouchedNothing(r, name) {
  assert.deepEqual(r.spy.home, [], `${name}: no file of this agent was looked at`);
  assert.deepEqual(r.spy.writes, [], `${name}: nothing was written anywhere`);
  assert.deepEqual(r.spy.keys, [], `${name}: no key was loaded and nothing was signed`);
  assert.deepEqual(r.spy.calls.filter((c) => c !== "store.js:home"), [], `${name}: no wallet, limit, approval, ledger, swap or swap-note function ran`); // home() only names the folder, for the help text
  for (const f of r.spy.fetches) {
    assert.equal(f.method, "GET", name);
    assert.equal(f.body, null, name);
    assert.deepEqual(Object.keys(f.headers).sort(), ["accept", "user-agent"], `${name}: no outcome note, key or referral in a header`);
  }
  for (const f of asked(r)) {
    const u = new URL(f.url);
    assert.equal(u.origin, "https://satohub.ai");
    assert.deepEqual([...u.searchParams.keys()], ["chain", "token_in", "token_out", "amount"], `${name}: no taker, wallet or referrer field`);
  }
}

for (const [name, e] of Object.entries(ENDINGS)) {
  test(`${name}: the message, exit ${e.exit}, and nothing touched, in text and --json`, async () => {
    const args = ["price", ...(e.args ?? ASK)];
    const text = await cli(args, { plan: e.plan });
    assert.equal(text.code, e.exit, text.stderr);
    const shown = e.exit === 0 ? text.stdout : text.stderr;
    assert.equal(e.exit === 0 ? text.stderr : text.stdout, "", "one stream only");
    assert.match(shown, e.says);

    const j = await cli([...args, "--json"], { plan: e.plan });
    assert.equal(j.code, e.exit);
    assert.equal(j.stderr, "");
    const body = JSON.parse(j.stdout);
    assert.equal(body.status, e.status ?? "no_price");
    assert.equal(body.signed, false);
    assert.equal(body.sent, false);
    if (e.exit !== 0) {
      assert.equal(body.reason, e.reason);
      assert.equal(body.estimated_out, null);
      for (const [k, v] of Object.entries(e.json ?? {})) assert.deepEqual(body[k], v, k);
      if (e.exit === 3) assert.equal(body.refused[0].rule, e.reason);
      // No figure of an answer that was not accepted reaches the screen.
      for (const out of [shown, j.stdout]) assert.doesNotMatch(out, /2512345678901234|9912345678901234|kyberswap|bps|evil\.example/, name);
    }
    for (const r of [text, j]) {
      assertTouchedNothing(r, name);
      assert.equal(existsSync(r.dir), false, "no folder was made");
      assert.equal(asked(r).length, 1, "asked once, never retried");
    }
  });
}

test("the spy can see what it is there to see: `address`, `status` and `backup` in the same harness light it up", async () => {
  const none = await cli(["address"]);
  assert.ok(none.spy.home.length > 0 && none.spy.calls.some((c) => c.startsWith("wallet.js:")), JSON.stringify(none.spy));
  initWallet();
  const status = await cli(["status"], { home: plantedHome });
  assert.ok(status.spy.calls.some((c) => c.startsWith("ledger.js:")) && status.spy.calls.some((c) => c.startsWith("policy.js:")));
  assert.ok(status.spy.home.length > 0 && status.spy.writes.length > 0);
  const sealed = await cli(["backup"], { home: plantedHome });
  assert.ok(sealed.spy.keys.length > 0 || sealed.spy.calls.includes("wallet.js:loadWallet"));
});

test("an earlier swap's note and every other file of a set-up agent are as they were, whatever the answer", async () => {
  recordSwapOutcome({ exit: 3, rules: ["amount_over_limit"] });
  const before = peekSwapOutcome();
  assert.deepEqual(before.rules, ["amount_over_limit"]);
  const snapshot = () => Object.fromEntries(readdirSync(plantedHome).sort().map((f) => { const p = join(plantedHome, f); const s = statSync(p); return [f, s.isDirectory() ? "dir" : `${s.mtimeMs} ${readFileSync(p, "utf8")}`]; }));
  const files = snapshot();
  assert.ok(files["last-outcome.json"] && files["wallet.json"]);
  for (const name of ["success", "timeout", "429", "503", "bad signature", "mismatched answer"]) {
    const e = ENDINGS[name];
    const r = await cli(["price", ...(e.args ?? ASK)], { plan: e.plan, home: plantedHome });
    assert.equal(r.code, e.exit, name);
    assertTouchedNothing(r, name);
    assert.deepEqual(snapshot(), files, name);
  }
  assert.deepEqual(peekSwapOutcome(), before);
});

test("the captured answer: amount, source, fee and age on screen are the answer's own, exactly", async () => {
  const a = captured("preview");
  const { body } = a;
  const r = await cli(["price", ...ASK, "--json"], { plan: planOf(a, { lateMs: 4000 }) });
  const j = JSON.parse(r.stdout);
  assert.equal(new URL(asked(r)[0].url).search, new URL(a.url).search, "the request is the one the answer was captured for");
  assert.equal(j.amount_in_units, body.amount_in);
  assert.equal(j.amount_in, "7.654321");
  assert.equal(j.estimated_out_units, body.expected_out);
  assert.equal(j.estimated_out, unitsToText(body.expected_out, 18));
  assert.equal(j.source, body.venue);
  assert.deepEqual(j.sato_fee, { state: "stated", bps: body.sato_fee.bps, percent: "0.15%", token: body.sato_fee.token.symbol, included_in_estimate: true });
  assert.equal(j.quote.quoted_at, body.freshness.quoted_at);
  assert.equal(j.quote.stale_after_seconds, body.freshness.stale_after_seconds);
  assert.equal(j.quote.stale, false);
  assert.equal(j.quote.age_seconds, Math.floor((signedAt(body) + 4000 - Date.parse(body.freshness.quoted_at)) / 1000));
  assert.equal(j.hub_signature.kid, FIXTURE.jwks.keys[0].kid);
  assert.equal(j.chain, "base");
  assert.equal(j.to.address, WETH);

  const t = (await cli(["price", ...ASK], { plan: planOf(a, { lateMs: 4000 }) })).stdout;
  assert.match(t, new RegExp(`Source:  ${body.venue} \\(through Sato Hub\\)`));
  assert.match(t, /Sato Hub fee: 0\.15% \(15 bps\), taken in USDC; the estimate already has it taken out/);
  assert.match(t, /Quote: {3}asked \d+ s ago; treat it as old after 30 s/);
  assert.match(t, /This is an estimate\. Nothing was signed or sent\. A real swap gets a new quote, and its amount can differ\./);
  assert.doesNotMatch(t, /\bsafe\b|\bbest\b|guarantee/i);
});

// ---- the rest runs in process

/** Ask with a stubbed Sato Hub. `answer`: { http, headers, body | text }. */
function ask(input, answer = {}, { now, jwks = FIXTURE.jwks, ...deps } = {}) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    if (answer.throw) throw answer.throw;
    return new Response(answer.text ?? JSON.stringify(answer.body), { status: answer.http ?? 200, headers: answer.headers ?? {} });
  };
  const at = now ?? (answer.body?.meta?.signature ? signedAt(answer.body) + 500 : Date.now());
  return previewPrice({ from: "USDC", to: "WETH", amount: "7.654321", ...input }, { fetchImpl, now: () => at, jwks, pinned: pinnedFromJwks(jwks), ...deps }).then((r) => ({ ...r, urls, text: r.lines.join("\n") }));
}
/** The captured preview with fields changed, signed again. */
const changed = (edit, name = "preview") => {
  const { body } = captured(name);
  edit(body);
  return { body: signHub(body, body.meta.signature.signed_at) };
};
const again = { jwks: JWKS };

test("a fee the answer does not state is \"not stated\", never zero; a quote that carried none says so in words", async () => {
  for (const edit of [(b) => delete b.sato_fee, (b) => (b.sato_fee = null), (b) => (b.sato_fee.bps = null), (b) => (b.sato_fee.bps = 0), (b) => (b.sato_fee.bps = "15"), (b) => (b.sato_fee.state = "unknown"), (b) => (b.sato_fee.state = "new")]) {
    const r = await ask({}, changed(edit), again);
    assert.equal(r.exit, 0);
    assert.match(r.text, /Sato Hub fee: not stated\n/);
    assert.deepEqual(r.json.sato_fee, { state: "not_stated", bps: null, percent: null, token: null, included_in_estimate: null });
  }
  const none = await ask({}, changed((b) => Object.assign(b.sato_fee, { state: "none_sent", bps: null })), again);
  assert.match(none.text, /Sato Hub says this quote carried none, so there is no rate to show; a real swap's quote can carry the scheduled 0\.15% \(15 bps\)/);
  assert.equal(none.json.sato_fee.bps, null);
  assert.doesNotMatch(none.text, /\b0%|\b0 bps/);
});

test("a venue whose quote does not say where the fee is taken: both gaps are said (captured)", async () => {
  const a = captured("preview_relay");
  const r = await ask({}, a);
  assert.equal(r.json.source, "relay");
  assert.equal(r.json.estimated_out_units, a.body.expected_out);
  assert.match(r.text, /0\.15% \(15 bps\), the token it is taken in is not stated; whether the estimate already has it taken out is not stated/);
  assert.equal(r.json.sato_fee.included_in_estimate, null);
});

test("an age the answer does not state is \"not stated\"; a quote past its own limit is marked OLD", async () => {
  const noAge = await ask({}, changed((b) => delete b.freshness), again);
  assert.match(noAge.text, /Quote: {3}age not stated; when it goes stale is not stated/);
  assert.deepEqual(noAge.json.quote, { quoted_at: null, age_seconds: null, stale_after_seconds: null, stale: null });
  const noLimit = await ask({}, changed((b) => delete b.freshness.stale_after_seconds), again);
  assert.match(noLimit.text, /asked 0 s ago; when it goes stale is not stated/);
  assert.equal(noLimit.json.quote.stale, null);
  const future = await ask({}, changed((b) => (b.freshness.quoted_at = "2099-01-01T00:00:00.000Z")), again);
  assert.equal(future.json.quote.age_seconds, null);

  const a = captured("preview");
  const quoted = Date.parse(a.body.freshness.quoted_at);
  assert.equal((await ask({}, a, { now: quoted + 29_999 })).json.quote.stale, false);
  const old = await ask({}, a, { now: quoted + 30_000 });
  assert.equal(old.json.quote.stale, true);
  assert.match(old.text, /asked 30 s ago; OLD: past its 30 s limit, so ask again for a current one/);
  assert.equal((await ask({}, changed((b) => (b.freshness.stale_after_seconds = 5)), { ...again, now: quoted + 6000 })).json.quote.stale, true, "the limit is the answer's, not the kit's");
});

test("a source the answer does not name is \"not stated\", and outside text is one clean line", async () => {
  const r = await ask({}, changed((b) => (b.venue = null)), again);
  assert.match(r.text, /Source: {2}not stated\n/);
  const odd = await ask({}, changed((b) => (b.venue = "kyber\u001b[31m\nswap")), again);
  assert.equal(odd.json.source, "kyber [31m swap");
});

test("an answer about another chain, token, amount or decimals, or one that could be signed, is refused", async () => {
  const cases = [
    [(b) => (b.chain = "Arbitrum"), /chain Arbitrum, not Base/],
    [(b) => delete b.chain, /chain not stated, not Base/],
    [(b) => (b.asset_in.address = DEGEN), /token sold 0x4ed4/],
    [(b) => (b.asset_out.address = DEGEN), /token bought 0x4ed4/],
    [(b) => (b.amount_in = 7654321), /amount not stated/],
    [(b) => (b.asset_out.decimals = 8), /WETH with 8 decimals, not 18/],
    [(b) => (b.signable = true), /not marked as a price preview/],
    [(b) => (b.kind = "swap_quote"), /not marked as a price preview/],
  ];
  for (const [edit, says] of cases) {
    const r = await ask({}, changed(edit), again);
    assert.equal(r.exit, 3);
    assert.equal(r.json.reason, "response_mismatch");
    assert.match(r.text, says);
    assert.doesNotMatch(r.text, /0\.0025/);
  }
  // A genuine captured answer for another token bought, and a "no quote" about another amount.
  assert.equal((await ask({}, captured("preview_eth_out"))).json.reason, "response_mismatch");
  assert.equal((await ask({ amount: "1" }, captured("no_quote"))).json.reason, "response_mismatch");
});

test("a verified answer that has no amount, or a status the kit does not know, shows no price", async () => {
  for (const v of [null, "0", "", "1.5", 25, "-1", undefined]) {
    const r = await ask({}, changed((b) => (b.expected_out = v)), again);
    assert.equal(r.exit, 1);
    assert.equal(r.json.reason, "unreadable_answer");
  }
  const later = await ask({}, changed((b) => (b.status = "preview_v2")), again);
  assert.equal(later.exit, 1);
  assert.match(later.text, /of a kind this version of the kit does not know/);
});

test("a key the kit does not pin is refused, even when the published list has it", async () => {
  const r = await ask({}, captured("preview"), { pinned: undefined });
  assert.equal(r.exit, 3);
  assert.equal(r.json.signature_problem, "unknown_kid");
});

test("Retry-After as a date is read; a real timeout is reported once", async () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const r = await ask({}, { http: 429, text: "", headers: { "retry-after": "Mon, 21 Dec 2026 12:01:30 GMT" } }, { now });
  assert.equal(r.json.retry_after_seconds, 90);
  let calls = 0;
  const keepAlive = setTimeout(() => {}, 5000); // the abort timer alone does not hold the process open
  const slow = await previewPrice({ from: "USDC", to: "WETH", amount: "1" }, { timeoutMs: 20, fetchImpl: (_u, { signal }) => (calls++, new Promise((_res, rej) => signal.addEventListener("abort", () => rej(signal.reason)))) });
  clearTimeout(keepAlive);
  assert.equal(slow.json.reason, "timeout");
  assert.equal(calls, 1);
});

test("a token by address, ETH, and a bought token whose decimals the person gave (captured answers)", async () => {
  const byAddress = await ask({ from: USDC.toLowerCase(), to: WETH }, captured("preview"));
  assert.equal(byAddress.exit, 0);
  assert.equal(byAddress.json.from.symbol, "USDC");
  const eth = await ask({ to: "eth" }, captured("preview_eth_out"));
  assert.equal(eth.exit, 0);
  assert.match(eth.text, /0\.002512345678901234 ETH[^]*ETH \(the chain's own coin\)/);
  const btc = await ask({ to: "BTC" }, captured("preview_cbbtc_out")); // Sato Hub does not state cbBTC's decimals; the kit pins them
  assert.equal(btc.json.to.symbol, "cbBTC");
  assert.equal(btc.json.estimated_out, "25123456.78901234");
  const token = await ask({ to: DEGEN, toDecimals: "18" }, captured("preview_unknown_token_out"));
  assert.equal(token.exit, 0);
  assert.equal(token.json.to.decimals_from, "you");
  assert.match(token.text, /18 decimals \(the number you gave; the kit did not check it\)/);
});

test("amounts are exact: a large one keeps every digit, one unit is one unit", async () => {
  const big = "90071992547409931234567890123456789";
  const r = await ask({}, changed((b) => (b.expected_out = big)), again);
  assert.equal(r.json.estimated_out, "90071992547409931.234567890123456789");
  const sent = async (input) => new URL((await ask(input, { http: 404, text: "" })).urls[0]).searchParams.get("amount");
  assert.equal(await sent({ from: "WETH", to: "USDC", amount: "9007199254740993.000000000000000001" }), "9007199254740993000000000000000001");
  assert.equal(await sent({ amount: "0.000001" }), "1");
});

test("what is missing or wrong is asked for before any request: exit 2", async () => {
  const cases = [
    [{ from: undefined, to: undefined, amount: undefined }, /still needed: --from, --to, --amount/, ["--from", "--to", "--amount"]],
    [{ words: ["USDC", "WETH"] }, /flags only, not "USDC WETH"/],
    [{ to: DEGEN }, /does not know how many decimals the token at 0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed has.*Add --to-decimals <n>\. The token's page on the explorer shows it: https:\/\//, ["--to-decimals"]],
    [{ from: DEGEN, to: "USDC" }, /Add --from-decimals <n>/, ["--from-decimals"]],
    [{ to: DEGEN, toDecimals: "18.5" }, /--to-decimals must be a whole number from 0 to 36/],
    [{ to: DEGEN, toDecimals: "37" }, /--to-decimals must be a whole number from 0 to 36/],
    [{ fromDecimals: "18" }, /USDC on Base has 6 decimals, not 18/],
    [{ to: "PEPE" }, /Many tokens can share a name, so it is not guessed: give the token's 0x contract address/],
    [{ to: "https://dexscreener.com/base/0xabc" }, /give the token's 0x contract address/],
    [{ to: "WBTC" }, /is a different token there/],
    [{ to: "0x4ED4e862860bed51a9570b96d89af5e1b0efefed" }, /do not match the checksum/],
    [{ to: `0x${"0".repeat(40)}` }, /the zero address is not a token/],
    [{ to: "usdc" }, /the same token/],
    [{ amount: "all" }, /this command reads no wallet: give a number/],
    [{ amount: "0" }, /not a positive USDC amount/],
    [{ amount: "1.0000001" }, /at most 6 decimals/],
    [{ amount: "1e6" }, /not a USDC amount/],
    [{ amount: "-5" }, /not a USDC amount/],
    [{ chain: "dogechain" }, /--chain must be base for a price preview/],
  ];
  for (const [input, says, needed] of cases) {
    const r = await ask(input);
    assert.equal(r.exit, 2, JSON.stringify(input));
    assert.deepEqual(r.urls, [], "nothing was requested");
    assert.match(r.text, says);
    assert.match(r.text, /^usage: /);
    if (needed) assert.deepEqual(r.json.needed, needed);
  }
});

test("another chain the kit knows: not supported yet, and nothing is requested", async () => {
  for (const [chain, label] of [["bnb", "BNB Chain"], ["arbitrum", "Arbitrum"], ["polygon", "Polygon"], ["solana", "Solana"]]) {
    const r = await cli(["price", ...ASK, "--chain", chain]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, new RegExp(`^No price: price previews are not supported on ${label} yet, only on Base\\. Sato Hub was not asked\\.\n`));
    assert.deepEqual(r.spy.fetches, []);
    assertTouchedNothing(r, chain);
  }
  assert.equal((await cli(["price", ...ASK, "--chain", "BASE"], { plan: ENDINGS.success.plan })).code, 0);
});

test("a usage mistake on the command line reads no file either", async () => {
  const r = await cli(["price", "--from", "USDC", "--json"]);
  assert.equal(r.code, 2);
  assert.deepEqual(JSON.parse(r.stdout).needed, ["--to", "--amount"]);
  assert.deepEqual(r.spy.fetches, []);
  assertTouchedNothing(r, "usage");
  assert.equal(existsSync(r.dir), false);
});

test("help and README list the command; the fixture keeps no private key", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /^\| `price --from <symbol\\\|0xToken>/m);
  for (const k of FIXTURE.jwks.keys) assert.equal(k.d, undefined);
});
