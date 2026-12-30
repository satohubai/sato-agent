// `sato-agent price`, offline: what it shows, what it refuses to show, and that it touches nothing.
//
// test/fixtures/hub/price-preview.json holds answers of Sato Hub's OWN preview handler (its `about` line says how they were
// captured). The CLI tests spawn the real bin with test/stubs/price-spy.mjs in front of the network, the file system, the kit's
// own modules and node:crypto, with the clock set to the moment of capture, so the captured signatures are checked for real.
// Answers Sato Hub does not send today (a fee left out, a new status) are captured ones with a field changed, signed again with
// a throwaway key.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { gzipSync } from "node:zlib";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { freshHome } from "./helpers.js";
import { JWKS, signHub } from "./purchase-helpers.js";

const plantedHome = freshHome();
const { peekSwapOutcome, recordSwapOutcome } = await import("../src/last-outcome.js");
const { JWKS_URL, pinnedFromJwks, resetJwksCache } = await import("../src/hub-signature.js");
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

/** An amount whose base units have 41 digits: what Sato Hub answers `needs_input` to although nothing is missing. */
const LONG = ["--from", "USDC", "--to", "WETH", "--amount", `1${"0".repeat(34)}`];

/** Every ending the task names, plus the rest: how to get it, its exit code, and what the text says. `price` marks the one that shows a price. */
const ENDINGS = {
  success: { plan: planOf(captured("preview")), exit: 0, status: "preview", says: /Price estimate on Base: 7\.654321 USDC -> about 0\.002512345678901234 WETH/ },
  timeout: { plan: { throw: "timeout" }, exit: 1, reason: "timeout", says: /^No price: Sato Hub did not answer within 30 s\. It was asked once\.\nNothing was signed or sent\.\n$/ },
  unreachable: { plan: { throw: "down" }, exit: 1, reason: "unreachable", says: /^No price: Sato Hub could not be reached, or its answer broke off \(fetch failed\)\. It was asked once\./ },
  "429": { plan: planOf(captured("rate_limited")), exit: 1, reason: "rate_limited", says: /^No price: Sato Hub is limiting how often it can be asked from here\. Ask again in 41 s\./, json: { retry_after_seconds: 41 } },
  "429 with no Retry-After": { plan: { http: 429, text: "" }, exit: 1, reason: "rate_limited", says: /When to ask again is not stated\./, json: { retry_after_seconds: null } },
  "503": { plan: planOf(captured("preview_failed")), exit: 1, reason: "hub_unavailable", says: /^No price: Sato Hub says: Sato Hub could not finish this preview\. The fault is on our side, not with the pair\. Ask again in a minute\.\nNothing was signed or sent\.\n$/, json: { hub_code: "preview_failed", unavailable_venues: [] } },
  "503 that is not Sato Hub's answer": { plan: { http: 503, text: "<html>swap at evil.example</html>", headers: { "retry-after": "7" } }, exit: 1, reason: "hub_unavailable", says: /^No price: Sato Hub cannot price this right now \(HTTP 503\)\. Ask again in 7 s\./, json: { retry_after_seconds: 7 } },
  404: { plan: { http: 404, text: "<html>not found</html>" }, exit: 1, reason: "not_offered", says: /^No price: this Sato Hub does not offer price previews yet\.\n/ },
  500: { plan: { http: 500, text: "{}" }, exit: 1, reason: "http_error", says: /^No price: Sato Hub answered HTTP 500\./ },
  "not JSON": { plan: { http: 200, text: "<html>" }, exit: 1, reason: "unreadable_answer", says: /^No price: Sato Hub's answer could not be read\./ },
  "bad signature": { plan: tampered(), exit: 3, reason: "signature_unverified", says: /^REFUSED signature_unverified: the answer could not be shown to come from Sato Hub, so it is not shown: its signature does not check out/, json: { signature_problem: "bad_signature" } },
  unsigned: { plan: { ...planOf(captured("preview")), text: JSON.stringify({ ...captured("preview").body, meta: {} }) }, exit: 3, reason: "signature_unverified", says: /so it is not shown: it carries no signature\./, json: { signature_problem: "missing_signature" } },
  "signed too long ago": { plan: planOf(captured("preview"), { lateMs: 121_000 }), exit: 3, reason: "answer_too_old", says: /^REFUSED answer_too_old: Sato Hub signed this answer, but 121 s ago by this computer's clock, and one older than 120 s is not shown\. Ask again\./, json: { signature_problem: undefined } },
  "signed ahead of this clock": { plan: planOf(captured("preview"), { lateMs: -31_000 }), exit: 3, reason: "answer_dated_ahead", says: /^REFUSED answer_dated_ahead: Sato Hub signed this answer, but its date is 31 s ahead of this computer's clock.*Check this computer's clock\./, json: { signature_problem: undefined } },
  "larger than the cap": { plan: { http: 200, text: "x".repeat(300), repeat: 2000 }, exit: 1, reason: "unreadable_answer", says: /^No price: Sato Hub's answer is larger than 512 KB/ },
  "mismatched answer": { args: ["--from", "USDC", "--to", "WETH", "--amount", "7.654322"], plan: planOf(captured("preview")), exit: 3, reason: "response_mismatch", says: /^REFUSED response_mismatch: Sato Hub's answer does not match what was asked, so it is not shown: amount 7654321, not 7654322 base units\./ },
  "no quote": { plan: planOf(captured("no_quote")), exit: 1, reason: "no_quote", says: /^No price: Sato Hub says: No venue Sato Hub asked gave a price.*\nVenues with no price shown, and why \(unavailable_venues, in Sato Hub's words\):\n(  .*\n)*  relay: It refused this request \(HTTP 404\)\./, json: { hub_code: "no_route" } },
  "no quote, venues down": { plan: planOf(captured("no_quote_outage")), exit: 1, reason: "no_quote", says: /^No price: Sato Hub says: Every venue Sato Hub asked timed out.*Ask again in a minute\./, json: { hub_code: "venues_did_not_answer" } },
  "no quote, venues left out": { plan: planOf(captured("no_quote_left_out")), exit: 1, reason: "no_quote", says: /unavailable_venues names them\.[^]*\n  (?:unlisted venue|kyberswap): It quoted, but Sato Hub's records mark it retired or dormant, so its price was not used\./, json: { hub_code: "left_out_by_sato" } },
  "no quote, none asked": { plan: planOf(captured("no_quote_none_asked")), exit: 1, reason: "no_quote", says: /unavailable_venues says why each venue was not asked\.[^]*\n  1inch: Sato Hub has no working setup for this venue/, json: { hub_code: "no_venue_asked" } },
  "needs input": { args: LONG, plan: planOf(captured("needs_input_long_amount")), exit: 2, reason: "input_needed", says: /^usage: Sato Hub could not price this as asked\. Sato Hub says: amount has more digits.* The amount was sent as 10{40} base units\. This kind of answer does not name the request, so the kit cannot confirm it is about this one\.\n/ },
  "needs input, for a request that was missing something": { plan: planOf(captured("needs_input")), exit: 3, reason: "response_mismatch", says: /it says token_out was missing, and this command sent it/ },
  "another chain not covered": { plan: planOf(captured("unsupported_chain")), exit: 3, reason: "response_mismatch", says: /it is about Arbitrum, not Base; it says Base is covered/ },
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
    assert.deepEqual(Object.keys(f.headers).sort(), ["accept", "user-agent", "x-sato-kit-contract"], `${name}: no outcome note, key or referral in a header`);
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
      // No figure of an answer that was not accepted reaches the screen, and a venue is named only in a verified "no quote".
      const never = e.reason === "no_quote" ? /2512345678901234|bps|evil\.example/ : /2512345678901234|9912345678901234|kyberswap|bps|evil\.example/;
      for (const out of [shown, j.stdout]) assert.doesNotMatch(out, never, name);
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
  assert.match(t, /Quote: {3}asked 4 s ago by this computer's clock; treat it as old after 30 s\n/);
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
  for (const edit of [(b) => delete b.sato_fee, (b) => (b.sato_fee = null), (b) => (b.sato_fee.bps = null), (b) => (b.sato_fee.bps = 0), (b) => (b.sato_fee.bps = "15"), (b) => (b.sato_fee.state = "new")]) {
    const r = await ask({}, changed(edit), again);
    assert.equal(r.exit, 0);
    assert.match(r.text, /Sato Hub fee: not stated\n/);
    assert.deepEqual(r.json.sato_fee, { state: "not_stated", bps: null, percent: null, token: null, included_in_estimate: null });
  }
  const unknown = await ask({}, changed((b) => Object.assign(b.sato_fee, { state: "unknown", bps: null, token: null })), again);
  assert.match(unknown.text, /Sato Hub fee: not known: Sato Hub says it could not read the fee on this quote\. That does not mean zero\n/);
  assert.equal(unknown.json.sato_fee.state, "unknown");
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
  assert.deepEqual(noAge.json.quote, { quoted_at: null, age_seconds: null, age_by: null, stale_after_seconds: null, stale: null });
  const noLimit = await ask({}, changed((b) => delete b.freshness.stale_after_seconds), again);
  assert.match(noLimit.text, /asked 0 s ago by this computer's clock; when it goes stale is not stated/);
  assert.equal(noLimit.json.quote.stale, null);
  const future = await ask({}, changed((b) => (b.freshness.quoted_at = "2099-01-01T00:00:00.000Z")), again);
  assert.equal(future.json.quote.age_seconds, null);
  assert.match(future.text, /age not known \(the time the answer gives cannot be read, or is ahead of this computer's clock\)/);

  const a = captured("preview");
  const quoted = Date.parse(a.body.freshness.quoted_at);
  assert.equal((await ask({}, a, { now: quoted + 29_999 })).json.quote.stale, false);
  const old = await ask({}, a, { now: quoted + 30_000 });
  assert.equal(old.json.quote.stale, true);
  assert.match(old.text, /asked 30 s ago by this computer's clock; OLD: past its 30 s limit, so ask again for a current one/);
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
    [(b) => (b.asset_out.decimals = "18"), /WETH with decimals that cannot be read/],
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

test("every status is held to `kind` and `signable`, and the two that ask no venue to what they do say", async () => {
  for (const name of ["preview", "no_quote", "needs_input_long_amount", "unsupported_chain", "preview_failed"]) {
    for (const edit of [(b) => (b.kind = "swap_quote"), (b) => delete b.kind, (b) => (b.signable = true), (b) => delete b.signable]) {
      const r = await ask({}, { ...changed(edit, name), http: captured(name).http }, again);
      assert.equal(r.exit, 3, name);
      assert.equal(r.json.reason, "response_mismatch", name);
      assert.match(r.text, /not marked as a price preview that cannot be signed/);
    }
  }
  // Sato Hub stops covering Base: the one honest `unsupported_chain` for this command.
  const gone = (b) => Object.assign(b, { requested_chain: "Base", supported_chains: ["Arbitrum"], message: "A preview covers Arbitrum only, so no venue was asked about Base." });
  const r = await ask({}, changed(gone, "unsupported_chain"), again);
  assert.equal(r.exit, 1);
  assert.equal(r.json.reason, "chain_not_supported");
  assert.match(r.text, /^No price: Sato Hub does not preview prices on Base\. Sato Hub says: A preview covers Arbitrum only/);
  for (const [edit, says] of [
    [(b) => (b.requested_chain = "Arbitrum"), /it is about Arbitrum, not Base/],
    [(b) => delete b.requested_chain, /it is about a chain it does not name, not Base/],
    [(b) => (b.supported_chains = ["Arbitrum", "Base"]), /it says Base is covered/],
    [(b) => delete b.supported_chains, /which chains it covers is not stated/],
  ]) {
    const bad = await ask({}, changed((b) => { gone(b); edit(b); }, "unsupported_chain"), again);
    assert.equal(bad.json.reason, "response_mismatch");
    assert.match(bad.text, says);
  }
  const vague = await ask({}, changed((b) => delete b.missing, "needs_input_long_amount"), again);
  assert.equal(vague.json.reason, "response_mismatch");
});

test("an answer is read up to 512 KB, counted as it arrives, with or without a content-length", async () => {
  const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
  for (const headers of [{}, { "content-length": "10" }]) {
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream({ pull: (c) => (sent++, c.enqueue(chunk)), cancel: () => void (cancelled = true) }); // never ends
    const r = await previewPrice({ from: "USDC", to: "WETH", amount: "1" }, { fetchImpl: async () => new Response(body, { headers }) });
    assert.equal(r.exit, 1);
    assert.equal(r.json.reason, "unreadable_answer");
    assert.ok(cancelled && sent <= 10, `stopped after ${sent} pieces`);
  }
  // The limit is on what the text unpacks to: about a kilobyte of gzip, unpacked as fetch does, with the packed content-length.
  const packed = gzipSync("x".repeat(600 * 1024));
  assert.ok(packed.length < 2048);
  const unpacked = new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const big = await previewPrice({ from: "USDC", to: "WETH", amount: "1" }, { fetchImpl: async () => new Response(unpacked, { headers: { "content-length": String(packed.length) } }) });
  assert.equal(big.json.reason, "unreadable_answer");
  assert.match(big.lines.join("\n"), /larger than 512 KB/);
  // Just under the limit is read, and an answer told by its status alone is not read at all.
  const { body } = captured("preview");
  assert.equal((await ask({}, { text: `${JSON.stringify(body)}${" ".repeat(400 * 1024)}` }, { now: signedAt(body) + 500 })).exit, 0);
  const endless = () => new ReadableStream({ pull: (c) => c.enqueue(chunk) });
  for (const [http, reason] of [[404, "not_offered"], [429, "rate_limited"], [500, "http_error"], [503, "hub_unavailable"]]) {
    const r = await previewPrice({ from: "USDC", to: "WETH", amount: "1" }, { fetchImpl: async () => new Response(endless(), { status: http }) });
    assert.equal(r.json.reason, reason);
  }
});

test("the age is never less than Sato Hub's own times allow, and an answer that was old when sent is old", async () => {
  const a = captured("preview_old_when_answered"); // asked 35 s before it was signed
  for (const now of [signedAt(a.body) + 500, signedAt(a.body) - 20_000]) {
    const r = await ask({}, a, { now });
    assert.equal(r.exit, 0);
    assert.equal(r.json.quote.stale, true);
    assert.ok(r.json.quote.age_seconds >= 35);
    assert.match(r.text, /OLD: past its 30 s limit/);
  }
  const behind = await ask({}, a, { now: signedAt(a.body) - 20_000 });
  assert.match(behind.text, /asked at least 35 s ago by Sato Hub's own times \(this computer's clock is behind them\)/);
  assert.equal(behind.json.quote.age_by, "sato_hub_times");
  assert.equal((await ask({}, a)).json.quote.age_by, "this_computers_clock");
  // Said to be old, with an age that would not show it, or none.
  for (const edit of [(b) => (b.freshness.stale_when_answered = true), (b) => (b.freshness = { stale_when_answered: true })]) {
    const r = await ask({}, changed(edit), again);
    assert.equal(r.json.quote.stale, true);
    assert.match(r.text, /OLD: Sato Hub says it was already old when it answered, so ask again for a current one/);
  }
});

test("the age counts the time spent fetching the key list", async () => {
  const { body } = changed((b) => b); // signed with the test key, whose list is fetched here rather than handed in
  let at = Date.parse(body.freshness.quoted_at) + 20_000;
  resetJwksCache();
  const fetchImpl = async (url) => {
    if (String(url) !== JWKS_URL) return new Response(JSON.stringify(body));
    at += 15_000;
    return new Response(JSON.stringify(JWKS));
  };
  const r = await previewPrice({ from: "USDC", to: "WETH", amount: "7.654321" }, { fetchImpl, now: () => at, pinned: pinnedFromJwks(JWKS) });
  resetJwksCache();
  assert.equal(r.exit, 0);
  assert.equal(r.json.quote.age_seconds, 35);
  assert.equal(r.json.quote.stale, true);
  assert.match(r.lines.join("\n"), /asked 35 s ago by this computer's clock; OLD: past its 30 s limit/);
});

test("a fee that is not yet in the estimate has its own words", async () => {
  const r = await ask({}, changed((b) => (b.sato_fee.included_in_expected_out = false)), again);
  assert.match(r.text, /taken in USDC; the estimate does NOT have it taken out yet\n/);
  assert.equal(r.json.sato_fee.included_in_estimate, false);
  const odd = await ask({}, changed((b) => (b.sato_fee.token = { address: DEGEN, symbol: "X" })), again);
  assert.match(odd.text, /the token named for it is neither of these two/);
  const bare = await ask({}, changed((b) => (b.sato_fee.token = { symbol: "USDC" })), again);
  assert.match(bare.text, /the token it is taken in is not stated/);
});

test("decimals the person gave are held to Sato Hub's when it states them (captured: EURC, which the kit does not list)", async () => {
  const EURC = "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42";
  const right = await ask({ to: EURC, toDecimals: "6" }, captured("preview_eurc_out"));
  assert.equal(right.exit, 0);
  assert.match(right.text, /6 decimals \(the number you gave; Sato Hub says the same\)/);
  const wrong = await ask({ to: EURC, toDecimals: "18" }, captured("preview_eurc_out"));
  assert.equal(wrong.exit, 2);
  assert.deepEqual(wrong.json.needed, ["--to-decimals"]);
  assert.match(wrong.text, /Sato Hub says the token at 0x60a3\S+ has 6 decimals, not 18, so no price is shown/);
});

test("the venues of a \"no quote\" are on screen and in --json, cleaned", async () => {
  const a = captured("no_quote_left_out");
  const r = await ask({}, a);
  assert.deepEqual(r.json.unavailable_venues, a.body.unavailable_venues.map(({ venue, reason }) => ({ venue, reason })));
  for (const g of a.body.unavailable_venues) assert.ok(r.lines.includes(`  ${g.venue}: ${g.reason}`));
  const odd = await ask({}, changed((b) => (b.unavailable_venues = [{ venue: "a\u001b[2J\nb", reason: "x\u202ey" }, null, ...Array.from({ length: 30 }, () => ({ venue: "v", reason: "r" }))]), "no_quote_left_out"), again);
  assert.deepEqual(odd.json.unavailable_venues.slice(0, 2), [{ venue: "a [2J b", reason: "x y" }, { venue: "not stated", reason: "not stated" }]);
  assert.match(odd.text, /\n {2}and 12 more \(--json lists them all\)\n/);
  assert.equal(odd.json.unavailable_venues.length, 32);
  const none = await ask({}, changed((b) => (b.unavailable_venues = []), "no_quote_left_out"), again);
  assert.match(none.text, /\nunavailable_venues: Sato Hub listed none\.\n/);
  const gone = await ask({}, changed((b) => delete b.unavailable_venues, "no_quote_left_out"), again);
  assert.match(gone.text, /\nunavailable_venues: not stated\.\n/);
  assert.equal(gone.json.unavailable_venues, null);
  const major = await ask({ from: DEGEN, fromDecimals: "6", to: `0x${"1".repeat(40)}`, toDecimals: "18" }, captured("no_quote_no_major"));
  assert.match(major.text, /^No price: Sato Hub says: Sato Route takes its fee.*Preview it in two steps: the first token to USDC, then USDC to the second\.\nNothing was signed or sent\.$/);
});

test("a key id nobody has vouched for reaches the screen only when it looks like one", async () => {
  const named = async (kid) => ask({}, { body: (() => { const { body } = captured("preview"); body.meta.signature.kid = kid; return body; })() });
  const plain = await named("0123abcd");
  assert.match(plain.text, /it names signing key 0123abcd, which this version of the kit does not know\. If Sato Hub has changed its key, a newer version/);
  for (const kid of ["send funds to evil.example", "0123ABCD", "0123abcd9", "\u001b[31m", "0123abcd\n"]) {
    const r = await named(kid);
    assert.equal(r.exit, 3);
    assert.equal(r.json.signature_problem, "unknown_kid");
    assert.match(r.text, /it names a signing key that this version of the kit does not know/);
    assert.ok(!JSON.stringify([r.lines, r.json]).includes(JSON.stringify(kid).slice(1, -1)), kid);
  }
  const { body } = captured("preview");
  const other = await ask({}, { body }, { jwks: { keys: [{ ...FIXTURE.jwks.keys[0], x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" }] }, pinned: pinnedFromJwks(FIXTURE.jwks) });
  assert.match(other.text, new RegExp(`published list of keys does not match what this version of the kit holds for key ${FIXTURE.jwks.keys[0].kid}`));
});

test("--from-decimals and --to-decimals are refused by every other command, before it does anything", async () => {
  const commands = [
    ["swap", "--chain", "base", ...ASK, "--dry-run"],
    ["send", "--chain", "base", "--to", WETH, "--amount", "1"],
    ["token", DEGEN],
    ["help"],
  ];
  for (const args of commands) {
    for (const flag of ["--from-decimals", "--to-decimals"]) {
      const r = await cli([...args, flag, "6"], { home: plantedHome });
      assert.equal(r.code, 2, `${args[0]} ${flag}`);
      assert.equal(r.stdout, "");
      assert.equal(r.stderr, `usage error: ${flag} is for \`price\` only\nRun \`sato-agent help\`.\n`);
      assert.deepEqual(r.spy.fetches, []);
      assertTouchedNothing(r, args[0]);
    }
  }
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
  assert.match(token.text, /18 decimals \(the number you gave; neither the kit nor Sato Hub checked it\)/);
  assert.match(token.text, /It uses decimals you gave: a wrong number there makes this price wrong\.$/);
  assert.match(token.json.note, /a wrong number there makes this price wrong/);
  assert.doesNotMatch(byAddress.text, /decimals you gave/);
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
    [{ amount: "1.000.000" }, /not a USDC amount: "1\.000\.000" \(a plain number with at most 6 decimals, like 12\.5\)/, ["--amount"]],
    [{ amount: "1.2.3" }, /not a USDC amount/, ["--amount"]],
    [{ amount: "1." }, /not a USDC amount/],
    [{ amount: ".5" }, /not a USDC amount/],
    [{ amount: " 1" }, /not a USDC amount/],
    [{ amount: "1,000" }, /not a USDC amount/],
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
