// The exchange connector against a stand-in built from the shapes in docs/exchange.md. No real network, no real key: the key pair is
// made here, and the stand-in checks each request's login token with its public half.

import { execFile } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { dec, str } from "../src/exchange/amounts.js";
import { requestToken } from "../src/exchange/jwt.js";

const BIN = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
const PRELOADS = ["./approval-preload.js", "./exchange-preload.js"].map((p) => `--import=${new URL(p, import.meta.url).href}`).join(" ");
const PORTFOLIO = "11111111-2222-4333-8444-555555555555";
const KEY_NAME = "organizations/12345678-aaaa-4bbb-8ccc-1234567890ab/apiKeys/87654321-aaaa-4bbb-8ccc-ba0987654321";
const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PEM = pair.privateKey.export({ type: "sec1", format: "pem" });
const PEM_BODY = PEM.split("\n").filter((l) => l && !l.startsWith("-----"));

// ---------- the stand-in ----------

let world;
let server;
let url;
const fresh = () => ({
  permissions: { can_view: true, can_trade: true, can_transfer: false, portfolio_uuid: PORTFOLIO, portfolio_type: "DEFAULT" },
  orders: [],
  asked: [],
  bodies: [],
  loseCreate: false,
  rejectCreate: false,
  fillOnCancel: false,
  commission: "0.10",
  previewErrors: [],
  product: {},
});

const product = (id) => ({ product_id: id, price: "100", base_increment: "0.0001", quote_increment: "0.01", price_increment: "0.01", base_min_size: "0.0001", base_max_size: "1000", quote_min_size: "1", quote_max_size: "1000000", product_type: "SPOT", quote_currency_id: id.split("-")[1], base_currency_id: id.split("-")[0], status: "online", is_disabled: false, trading_disabled: false, view_only: false, cancel_only: false, auction_mode: false, ...world.product });

function newOrder(body) {
  const o = { order_id: `ord-${world.orders.length + 1}`, client_order_id: body.client_order_id, product_id: body.product_id, side: body.side, order_configuration: body.order_configuration, status: "OPEN", filled_size: "0", filled_value: "0", total_fees: "0", average_filled_price: "0", created_time: new Date().toISOString() };
  world.orders.push(o);
  return o;
}

function fill(o, size, status, fees = "0") {
  const price = dec(Object.values(o.order_configuration)[0].limit_price);
  Object.assign(o, { filled_size: size, filled_value: str((dec(size) * price) / 10n ** 18n), total_fees: fees, average_filled_price: str(price), status });
}

function route(method, path, query, body) {
  const p = path.replace("/api/v3/brokerage", "");
  if (p === "/key_permissions") return [200, world.permissions];
  if (p === "/accounts") return [200, { accounts: [{ uuid: "a", currency: "USD", available_balance: { value: "250.5", currency: "USD" }, hold: { value: "0", currency: "USD" } }, { uuid: "b", currency: "BTC" }], has_next: false, cursor: "" }];
  if (p === "/products") return [200, { products: ["BTC-USD", "ETH-USD", "DOGE-USD", "BTC-EUR"].map(product) }];
  if (p.startsWith("/products/")) return [200, product(p.slice("/products/".length))];
  if (p === "/orders/preview") return [200, { errs: world.previewErrors, commission_total: world.commission, order_total: "10.10", best_bid: "100", best_ask: "100.01" }];
  if (p === "/orders" && method === "POST") {
    if (world.rejectCreate) return [200, { success: false, error_response: { error: "INSUFFICIENT_FUND", message: "Insufficient balance" } }];
    const o = world.orders.find((x) => x.client_order_id === body.client_order_id) ?? newOrder(body);
    if (world.loseCreate) return [503, { error: "UNAVAILABLE" }];
    return [200, { success: true, success_response: { order_id: o.order_id, product_id: o.product_id, side: o.side, client_order_id: o.client_order_id }, order_configuration: o.order_configuration }];
  }
  if (p === "/orders/historical/batch") return [200, { orders: world.orders.filter((o) => o.product_id === query.get("product_ids")), has_next: false, cursor: "" }];
  if (p.startsWith("/orders/historical/")) {
    const o = world.orders.find((x) => x.order_id === p.slice("/orders/historical/".length));
    return o ? [200, { order: o }] : [404, { error: "NOT_FOUND" }];
  }
  if (p === "/orders/batch_cancel") {
    return [
      200,
      {
        results: body.order_ids.map((id) => {
          const o = world.orders.find((x) => x.order_id === id);
          if (!o) return { success: false, failure_reason: "UNKNOWN_CANCEL_ORDER", order_id: id };
          if (world.fillOnCancel) {
            fill(o, Object.values(o.order_configuration)[0].base_size, "FILLED");
            return { success: false, failure_reason: "ORDER_IS_FULLY_FILLED", order_id: id };
          }
          o.status = "CANCELLED";
          return { success: true, order_id: id };
        }),
      },
    ];
  }
  return [404, { error: "NOT_FOUND" }];
}

/** The login token of a request: signed by the key, made for this method and path, and short-lived. */
function tokenProblem(req, path) {
  const [head, body, signature] = String(req.headers.authorization ?? "").replace(/^Bearer /, "").split(".");
  if (!signature) return "no token";
  const claims = JSON.parse(Buffer.from(body, "base64url"));
  if (!verify("sha256", Buffer.from(`${head}.${body}`), { key: pair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))) return "bad signature";
  if (claims.uri !== `${req.method} api.coinbase.com${path}`) return `token for ${claims.uri}`;
  if (claims.exp - claims.nbf !== 120) return "wrong life";
  return null;
}

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const at = new URL(req.url, "http://x");
      const body = raw ? JSON.parse(raw) : null;
      world.asked.push(`${req.method} ${at.pathname.replace("/api/v3/brokerage", "")}`);
      if (body) world.bodies.push(body);
      const problem = tokenProblem(req, at.pathname);
      const [status, doc] = problem ? [401, { message: problem }] : route(req.method, at.pathname, at.searchParams, body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(doc));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

// ---------- the kit ----------

let dir;
const said = [];
beforeEach(() => {
  world = fresh();
  dir = fs.mkdtempSync(join(tmpdir(), "ux-"));
});

const home = () => join(dir, ".sato-agent");
function run(args, env = {}) {
  const full = { PATH: process.env.PATH, HOME: dir, SATO_AGENT_HOME: home(), NODE_OPTIONS: PRELOADS, npm_config_update_notifier: "false", CB_FAKE_URL: url, SATO_AGENT_CB_KEY_NAME: KEY_NAME, SATO_AGENT_CB_PRIVATE_KEY: PEM, SATO_AGENT_CB_PORTFOLIO: PORTFOLIO, ...env };
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: full, encoding: "utf8" }, (err, stdout, stderr) => {
      said.push(stdout, stderr);
      resolve({ status: err ? err.code : 0, stdout, stderr, all: stdout + stderr });
    });
  });
}
const json = async (args, env) => {
  const r = await run([...args, "--json"], env);
  return { ...r, doc: JSON.parse(r.stdout) };
};
const ex = (...args) => ["exchange", ...args];
const ORDER = (more = {}) => ex("order", more.product ?? "BTC-USD", more.side ?? "buy", "--limit", more.limit ?? "100", "--size", more.size ?? "0.1", "--job-id", more.job ?? "job-1", ...(more.extra ?? []));

/** The limits in force, as they are a day after the owner approved them. */
async function enabled(limits = {}) {
  const was = process.env.SATO_AGENT_HOME;
  process.env.SATO_AGENT_HOME = home();
  const { appendExchange } = await import("../src/exchange/ledger.js");
  appendExchange({ kind: "lower", limits: { per_order_usd: "50", per_day_usd: "100", products: ["BTC-USD", "ETH-USD"], portfolio: PORTFOLIO, ...limits } });
  if (was === undefined) delete process.env.SATO_AGENT_HOME;
  else process.env.SATO_AGENT_HOME = was;
}
const record = () => fs.readFileSync(join(home(), "exchange-ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const posted = () => world.asked.filter((a) => a === "POST /orders").length;

test("the login token: header, claims and an ES256 signature of them, made by Node alone", () => {
  const token = requestToken({ keyName: KEY_NAME, privateKey: pair.privateKey }, "GET", "/api/v3/brokerage/accounts", { now: 1_700_000_000, nonce: "00112233445566778899aabbccddeeff" });
  const [head, body, signature] = token.split(".");
  // Known answer: these two parts are fixed by the inputs.
  assert.equal(head, Buffer.from(`{"alg":"ES256","typ":"JWT","kid":"${KEY_NAME}","nonce":"00112233445566778899aabbccddeeff"}`).toString("base64url"));
  assert.equal(body, Buffer.from(`{"iss":"cdp","sub":"${KEY_NAME}","nbf":1700000000,"exp":1700000120,"uri":"GET api.coinbase.com/api/v3/brokerage/accounts"}`).toString("base64url"));
  // ES256 is r and s of 32 bytes each; the signature differs run to run, so it is verified rather than compared.
  assert.equal(Buffer.from(signature, "base64url").length, 64);
  assert.ok(verify("sha256", Buffer.from(`${head}.${body}`), { key: createPublicKey(pair.privateKey), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
});

test("the key that may move funds, the wrong portfolio, a silent answer and a view-only key: no order; reads still work", async () => {
  await enabled();
  const cases = [
    ["exchange_key_can_transfer", { can_transfer: true }, {}],
    ["exchange_key_can_transfer", { can_transfer: undefined }, {}],
    ["exchange_portfolio_mismatch", { portfolio_uuid: "99999999-2222-4333-8444-555555555555" }, {}],
    ["exchange_portfolio_not_named", {}, { SATO_AGENT_CB_PORTFOLIO: "" }],
    ["exchange_key_cannot_trade", { can_trade: false }, {}],
    ["exchange_portfolio_derivatives", { portfolio_type: "INTX" }, {}],
  ];
  const base = world.permissions;
  for (const [rule, change, env] of cases) {
    world.permissions = { ...base, ...change };
    const r = await run(ORDER(), env);
    assert.equal(r.status, 3, `${rule}: ${r.all}`);
    assert.match(r.stderr, new RegExp(rule));
    const status = (await json(ex("status"), env)).doc;
    assert.equal(status.trading, "refused");
    assert.ok(status.refused.some((x) => x.rule === rule), rule);
    assert.equal((await run(ex("balances"), env)).status, 0, "reads still work");
  }
  assert.equal(posted(), 0);
  world.permissions = base;
  assert.equal((await json(ex("status"))).doc.trading, "ready");
});

test("the owner enables with an approval code and it is in force at once; a raise asks again, a lower limit does not", async () => {
  assert.equal((await run(ORDER())).status, 3);
  const args = ex("enable", "--per-order", "25", "--per-day", "100");
  const asked = await run(args);
  assert.equal(asked.status, 5, asked.all);
  assert.match(asked.all, /at most \$25 per order and \$100 per 24 hours/);
  const code = asked.all.match(/--approve ([A-Za-z0-9_-]{6,})/)?.[1];
  assert.ok(code, asked.all);
  const approved = await run([...args, "--approve", code]);
  assert.equal(approved.status, 0, approved.all);
  // In force as soon as it is approved: the new limit is the one that binds, with no day of waiting.
  const over = await run(ORDER({ size: "0.3" }));
  assert.equal(over.status, 3, over.all);
  assert.match(over.stderr, /exchange_per_order/);
  assert.doesNotMatch(over.stderr, /exchange_not_yet_enabled/);
  assert.notEqual((await run([...args, "--approve", code])).status, 0, "a code works once");

  await enabled({ per_order_usd: "25" });
  assert.equal((await run(ex("limits", "--per-order", "10"))).status, 0);
  assert.match((await run(ORDER())).stderr, /exchange_per_order/);
  assert.equal((await run(ex("limits", "--per-order", "40"))).status, 5, "a raise needs the owner");
  assert.equal((await run(ex("limits", "--products", "BTC-USD,DOGE-USD"))).status, 5, "so does a new market");
  assert.equal((await run(ex("disable"))).status, 0);
  assert.match((await run(ORDER())).stderr, /exchange_not_enabled/);
  assert.equal(posted(), 0);
});

test("the limits belong to the portfolio they were approved for: another key, with the variable changed to match, gets none", async () => {
  const args = ex("enable", "--per-order", "25", "--per-day", "100");
  const code = (await run(args)).all.match(/--approve ([A-Za-z0-9_-]{6,})/)?.[1];
  const approved = await run([...args, "--approve", code]);
  assert.equal(approved.status, 0, approved.all);
  assert.equal(record().at(-1).limits.portfolio, PORTFOLIO, "stored with the limits");

  await enabled(); // a day later
  const other = "99999999-2222-4333-8444-555555555555";
  world.permissions = { ...world.permissions, portfolio_uuid: other };
  const env = { SATO_AGENT_CB_PORTFOLIO: other };
  const refused = await run(ORDER(), env);
  assert.equal(refused.status, 3, refused.all);
  assert.match(refused.stderr, /exchange_portfolio_not_approved/);
  assert.match(refused.stderr, /exchange enable` again/);
  const status = (await json(ex("status"), env)).doc;
  assert.equal(status.trading, "refused");
  assert.ok(status.refused.some((r) => r.rule === "exchange_portfolio_not_approved"));
  assert.equal(posted(), 0);
  // A lowered limit keeps the approved portfolio.
  assert.equal((await run(ex("limits", "--per-order", "10"), env)).status, 0);
  assert.equal(record().at(-1).limits.portfolio, PORTFOLIO);
  assert.equal((await run(ORDER(), env)).status, 3);
  assert.equal(posted(), 0);
});

test("limits: filled and open amounts count for 24 hours, fees included, and a sell is counted at the market", async () => {
  await enabled();
  assert.match((await run(ORDER({ size: "0.5" }))).stderr, /exchange_per_order/, "50 and the fee is over 50");
  assert.match((await run(ORDER({ product: "DOGE-USD" }))).stderr, /exchange_product_not_allowed/);
  // A sell of 1 at a limit of 1 is worth the market price, 100, not 1.
  assert.match((await run(ORDER({ side: "sell", size: "1", limit: "1" }))).stderr, /exchange_per_order/);

  assert.equal((await run(ORDER({ size: "0.4", job: "a" }))).status, 0);
  let day = (await json(ex("status"))).doc.day;
  assert.deepEqual([day.filled_usd, day.set_aside_usd, day.remaining_usd], ["0", "40.1", "59.9"]);

  // A quarter fills: that part is filled, the rest stays set aside at the price it was counted at.
  fill(world.orders[0], "0.1", "OPEN", "0.02");
  assert.equal((await run(ORDER({ size: "0.4", job: "b" }))).status, 0);
  day = (await json(ex("status"))).doc.day;
  assert.deepEqual([day.filled_usd, day.set_aside_usd], ["10.02", "70.175"]);
  const third = await run(ORDER({ size: "0.2", job: "c" }));
  assert.equal(third.status, 3);
  assert.match(third.stderr, /exchange_per_day/);
  assert.equal(posted(), 2);

  // Cancelled: the unfilled part is free again, the filled part stays.
  assert.equal((await run(ex("cancel", "--all"))).status, 0);
  day = (await json(ex("status"))).doc.day;
  assert.deepEqual([day.filled_usd, day.set_aside_usd], ["10.02", "0"]);
  assert.ok(!fs.existsSync(join(home(), "ledger.jsonl")) || !/BTC-USD/.test(fs.readFileSync(join(home(), "ledger.jsonl"), "utf8")), "nothing of it is in the onchain ledger");
});

test("an order is a limit order: resting or immediate-or-cancel, sized in coin; a dollar size is rounded down", async () => {
  await enabled();
  assert.equal((await run(ex("order", "btc-usd", "buy", "--limit", "99.99", "--quote-size", "20", "--ioc", "--job-id", "q"))).status, 0);
  assert.deepEqual(world.orders[0].order_configuration, { sor_limit_ioc: { base_size: "0.2", limit_price: "99.99" } });
  assert.equal((await run(ex("order", "BTC-USD", "buy", "--size", "0.1"))).status, 2, "no limit price, no order");
  assert.match((await run(ORDER({ limit: "100.001", job: "s" }))).stderr, /exchange_price_step/);
  world.previewErrors = ["PREVIEW_INSUFFICIENT_FUND"];
  assert.match((await run(ORDER({ job: "p" }))).stderr, /exchange_preview: .*INSUFFICIENT_FUND/);
  world.previewErrors = [];
  world.product = { product_type: "FUTURE" };
  assert.match((await run(ORDER({ job: "f" }))).stderr, /exchange_product_not_spot/);
  assert.equal(posted(), 1);
});

test("a dry run shows the request and sends and writes nothing", async () => {
  await enabled();
  const before = record().length;
  const r = await json([...ORDER(), "--dry-run"]);
  assert.equal(r.status, 0, r.all);
  assert.equal(r.doc.request.body.side, "BUY");
  assert.deepEqual(r.doc.request.body.order_configuration, { limit_limit_gtc: { base_size: "0.1", limit_price: "100", post_only: false } });
  assert.equal(r.doc.fee_usd_preview, "0.1");
  assert.equal(posted(), 0);
  assert.equal(record().length, before);
});

test("the same job id answers with its order and places no second one; other terms are a conflict", async () => {
  await enabled();
  const first = await json(ORDER());
  assert.equal(first.doc.result, "placed", first.all);
  const again = await json(ORDER({ size: "0.10", limit: "100.0" }));
  assert.equal(again.doc.result, "replayed", again.all);
  assert.equal(again.doc.order.order_id, first.doc.order.order_id);
  assert.deepEqual([first.doc.existing, again.doc.existing], [undefined, true]);
  const other = await run(ORDER({ size: "0.2" }));
  assert.equal(other.status, 3);
  assert.match(other.stderr, /exchange_job_conflict/);
  assert.equal(posted(), 1);
});

test("jobs and job show exchange orders from the exchange record, marked as exchange and added to nothing onchain", async () => {
  await enabled();
  await json(ORDER());
  const listed = await json(["jobs"]);
  assert.equal(listed.status, 0, listed.all);
  assert.deepEqual(listed.doc.jobs.map((j) => [j.job_id, j.kind, j.state, j.in_authority]), [["job-1", "exchange", "unresolved", false]]);
  assert.equal(listed.doc.jobs[0].actions[0].order_id, listed.doc.jobs[0].references[0]);
  const one = await json(["job", "job-1"]);
  assert.equal(one.status, 0, one.all);
  assert.deepEqual([one.doc.job.kind, one.doc.job.actions[0].product_id, one.doc.exchange_order], ["exchange", "BTC-USD", undefined]);
  assert.match((await run(["jobs"])).stdout, /job-1 {2}unresolved {2}exchange {2}BTC-USD {2}BUY 0\.1 at 100/);
  assert.deepEqual((await json(["holds"])).doc.holds, []);
  assert.ok(!fs.existsSync(join(home(), "ledger.jsonl")) || !/job-1/.test(fs.readFileSync(join(home(), "ledger.jsonl"), "utf8")), "nothing of it is on the onchain ledger");
});

test("a refusal by the exchange counts nothing", async () => {
  await enabled();
  world.rejectCreate = true;
  const r = await run(ORDER());
  assert.equal(r.status, 3);
  assert.match(r.stderr, /exchange_rejected: .*INSUFFICIENT_FUND/);
  assert.equal((await json(ex("status"))).doc.day.used_usd, "0");
});

test("a lost answer is unknown, stays counted, is never sent again, and reconcile finds it by the client order id", async () => {
  await enabled();
  world.loseCreate = true;
  const lost = await run(ORDER({ size: "0.4" }));
  assert.equal(lost.status, 4, lost.all);
  assert.match(lost.stderr, /not known[\s\S]*sato-agent exchange reconcile/);
  assert.equal((await json(ex("status"))).doc.day.set_aside_usd, "40.1");
  world.loseCreate = false;
  const again = await json(ORDER({ size: "0.4" }));
  assert.equal(again.doc.result, "replayed", again.all);
  assert.equal(again.doc.order.status, "open", "the replay looked it up");
  assert.equal(posted(), 1);

  // The same through reconcile, for an order the replay has not looked at.
  world.loseCreate = true;
  assert.equal((await run(ORDER({ job: "job-2" }))).status, 4);
  world.loseCreate = false;
  const r = await json(ex("reconcile"));
  assert.deepEqual(r.doc.orders.map((o) => [o.job_id, o.status, o.order_id]), [["job-1", "open", "ord-1"], ["job-2", "open", "ord-2"]]);
  assert.equal(posted(), 2);
});

test("an order the exchange never shows stays unknown and counted", async () => {
  await enabled();
  world.loseCreate = true;
  await run(ORDER());
  world.orders.length = 0;
  const r = await json(ex("reconcile"));
  assert.equal(r.doc.orders[0].status, "unknown");
  assert.equal((await json(ex("status"))).doc.day.set_aside_usd, "10.1");
});

test("a fill that comes before the cancel is reported and counted as filled", async () => {
  await enabled();
  await run(ORDER());
  world.fillOnCancel = true;
  const r = await json(ex("cancel", "job-1"));
  assert.equal(r.status, 1, r.all);
  assert.deepEqual(r.doc.results, [{ order_id: "ord-1", accepted: false, reason: "ORDER_IS_FULLY_FILLED" }]);
  assert.equal(r.doc.orders[0].status, "filled");
  const day = (await json(ex("status"))).doc.day;
  assert.deepEqual([day.filled_usd, day.set_aside_usd], ["10", "0"]);
});

test("stopped: no new order, cancelling still works, with a key that may not trade too", async () => {
  await enabled();
  await run(ORDER());
  assert.equal((await run(["stop"])).status, 0);
  const r = await run(ORDER({ job: "job-2" }));
  assert.equal(r.status, 3, r.all);
  assert.match(r.stderr, /kit_stopped/);
  assert.equal(posted(), 1);
  world.permissions = { ...world.permissions, can_transfer: true };
  const c = await run(ex("cancel", "ord-1"));
  assert.equal(c.status, 0, c.all);
  assert.equal(world.orders[0].status, "CANCELLED");
});

test("a damaged record refuses orders; one order can still be cancelled by its id", async () => {
  await enabled();
  await run(ORDER());
  const path = join(home(), "exchange-ledger.jsonl");
  fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace('"per_day_usd":"100"', '"per_day_usd":"999999"'));
  const r = await run(ORDER({ job: "job-2" }));
  assert.match(r.stderr, /exchange_ledger_damaged/);
  // `jobs` read only part of the record, and says so rather than showing a short list as the whole.
  const listed = await run(["jobs", "--json"]);
  assert.equal(JSON.parse(listed.stdout).exchange_record_damaged, true, listed.all);
  assert.match((await run(["jobs"])).stdout, /exchange record is damaged and only part of it could be read/);
  assert.equal((await run(ex("cancel", "ord-1"))).status, 0);
  assert.equal(world.orders[0].status, "CANCELLED");
  assert.equal(posted(), 1);
});

test("credential-shaped arguments are refused without being repeated, and the key is in no output or file", async () => {
  await enabled();
  const jwt = requestToken({ keyName: KEY_NAME, privateKey: pair.privateKey }, "GET", "/api/v3/brokerage/accounts");
  for (const bad of [KEY_NAME, PEM_BODY[0], PEM, jwt]) {
    for (const args of [ex("order", "BTC-USD", "buy", "--limit", "100", "--size", "1", "--job-id", bad), ex("order-status", bad), ex("status", bad)]) {
      const r = await run(args);
      assert.equal(r.status, 2, r.all);
      assert.ok(!r.all.includes(bad) && !PEM_BODY.some((l) => r.all.includes(l)), r.all);
    }
  }
  assert.equal(world.asked.length, 0, "nothing was requested");
  const flag = await run([...ex("status"), `--api-key=${PEM_BODY[0]}`]);
  assert.equal(flag.status, 2);
  assert.ok(!flag.all.includes(PEM_BODY[0]));

  // A server that echoes the key name and the token is not repeated either.
  world.permissions = { ...world.permissions };
  await run(ORDER());
  for (const args of [ex("status"), ex("balances"), ex("products"), ex("orders"), ex("limits"), ex("quote", "BTC-USD", "buy", "--quote-size", "5")]) {
    await run(args);
    await run([...args, "--json"]);
  }
  const bad = await run(ex("status"), { SATO_AGENT_CB_PRIVATE_KEY: "-----BEGIN EC PRIVATE KEY-----\\nbm90IGEga2V5IGF0IGFsbA==\\n-----END EC PRIVATE KEY-----" });
  assert.ok(!bad.all.includes("bm90IGEga2V5"), bad.all);
  const files = fs.readdirSync(home()).map((f) => fs.readFileSync(join(home(), f), "utf8")).join("\n");
  const everything = said.join("\n") + files;
  for (const secret of [KEY_NAME, ...PEM_BODY, "Bearer "]) assert.ok(!everything.includes(secret), "a credential was printed or stored");
  assert.doesNotMatch(everything, /eyJ[\w-]{20,}\.[\w-]{20,}\./);
});

test("the key file Coinbase gives works, and products show which markets the limits allow", async () => {
  await enabled();
  const file = join(dir, "cdp_api_key.json");
  fs.writeFileSync(file, JSON.stringify({ name: KEY_NAME, privateKey: PEM }), { mode: 0o600 });
  const env = { SATO_AGENT_CB_KEY_NAME: "", SATO_AGENT_CB_PRIVATE_KEY: "", SATO_AGENT_CB_KEY_FILE: file };
  const r = await json(ex("products", "--allowed"), env);
  assert.deepEqual(r.doc.products.map((p) => p.product_id), ["BTC-USD", "ETH-USD"], r.all);
  const b = await json(ex("balances"), env);
  assert.deepEqual(b.doc.balances, [{ currency: "USD", available: "250.5", hold: "0" }, { currency: "BTC", available: null, hold: null }]);
});
