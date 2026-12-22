// `sell`: the kit's earning side. Receiving needs an address and no key: nothing loaded here opens the wallet file or signs.

import { isIP } from "node:net";
import { getChain, labelOf } from "../chains.js";
import { unitsToText } from "../amount.js";
import { PlainError, UsageError } from "../errors.js";
import { FACILITATOR_ENV, KEY_ENV, NO_FACILITATOR, facilitatorKey, facilitatorUrl, isLoopback, supportFor } from "../sell/facilitator.js";
import { record, sales, salesFile, shown, summary, unreadableLines, unresolved } from "../sell/ledger.js";
import { ALL_ADDRESSES, DEFAULT_PER_MINUTE } from "../sell/limit.js";
import { checkDescription, checkName, encodeHeader, paymentRequired, payToFor, priceUnits, requirementsFor, sellChain } from "../sell/offer.js";
import { lookOnChain } from "../sell/resolve.js";
import { createSellServer } from "../sell/server.js";
import { checkEnvNames, execWork, fileWork, proxyWork, splitCommand } from "../sell/work.js";
import { clean } from "../text.js";
import { flags, out } from "./io.js";

const DEFAULT_PORT = 4021;
const WORK_FLAGS = ["exec", "proxy", "file"];
/** How long a stop waits for sales in hand (work, then settlement) before connections are cut. */
const DRAIN_MS = 120_000;

function port() {
  if (flags.port === undefined) return DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(flags.port) || Number(flags.port) > 65535) throw new UsageError("--port is a number from 0 to 65535");
  return Number(flags.port);
}

function wholeNumber(flag, what) {
  const v = flags[flag];
  if (v === undefined) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(v)) throw new UsageError(`--${flag} is a whole number of ${what}, 1 or more`);
  return Number(v);
}

function publicUrl() {
  const given = flags["public-url"];
  let url = null;
  if (given !== undefined) {
    try {
      url = new URL(given);
    } catch {
      throw new UsageError("--public-url is not a URL");
    }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new UsageError("--public-url is the http(s) address buyers call");
  }
  if (flags.discoverable && !(url?.protocol === "https:" && !isLoopback(url.hostname))) throw new UsageError("--discoverable needs --public-url, the https address other people call: a directory cannot list an address on this computer");
  return url?.href ?? null;
}

/** Everything about the offer but the facilitator's part, checked before any request. */
function terms() {
  if (flags.price === undefined) throw new UsageError("--price is needed, in US dollars");
  if (flags.chain === undefined) throw new UsageError("--chain is needed");
  if (flags.env && flags.exec === undefined) throw new UsageError("--env names variables for the command of --exec");
  const units = priceUnits(flags.price);
  const chain = sellChain(flags.chain);
  return {
    chain,
    units,
    price: unitsToText(units),
    name: checkName(flags.name),
    description: checkDescription(flags.description),
    discoverable: Boolean(flags.discoverable),
    publicUrl: publicUrl(),
    facilitator: facilitatorUrl(flags.facilitator),
    port: port(),
  };
}

/** The `accepts` entry. The facilitator is asked when the offer needs it (Solana) or before selling (`listed`). */
async function requirements(t, { listed, key }) {
  const payTo = payToFor(t.chain, flags.to);
  let feePayer;
  if (listed || t.chain === "solana") {
    if (!t.facilitator) throw new UsageError(NO_FACILITATOR);
    let support;
    try {
      support = await supportFor(t.facilitator, getChain(t.chain).x402.caip2, { key });
    } catch (err) {
      throw new PlainError(`The facilitator ${t.facilitator} could not be asked what it supports: ${clean(err.message, 200)}. Nothing was started.`);
    }
    if (!support) throw new PlainError(`The facilitator ${t.facilitator} does not list ${labelOf(t.chain)} (x402 version 2, scheme exact). Choose another with --facilitator.`);
    feePayer = support.feePayer;
    if (t.chain === "solana" && !feePayer) throw new PlainError(`The facilitator ${t.facilitator} names no fee payer for Solana, so no buyer could pay. Choose another with --facilitator.`);
  }
  return requirementsFor({ chain: t.chain, units: t.units, payTo, feePayer });
}

function work() {
  const given = WORK_FLAGS.filter((f) => flags[f] !== undefined);
  if (given.length !== 1) throw new UsageError("say what is sold with exactly one of --exec, --proxy or --file");
  if (flags.exec !== undefined) return execWork(splitCommand(flags.exec), { env: checkEnvNames(flags.env ?? []) });
  return flags.proxy !== undefined ? proxyWork(flags.proxy) : fileWork(flags.file);
}

async function serve() {
  const t = terms();
  const host = flags.host ?? "127.0.0.1";
  if (!isIP(host)) throw new UsageError("--host is an IP address: 127.0.0.1 (the default), or 0.0.0.0 to listen on every network");
  const cap = wholeNumber("max-per-day", "sales") ?? null;
  const perMinute = wholeNumber("max-unpaid-per-minute", "requests") ?? DEFAULT_PER_MINUTE;
  const key = facilitatorKey();
  const sold = work();
  if (unreadableLines().length) throw new PlainError(`The seller's ledger ${salesFile()} has a line that cannot be read, so a used payment could be taken again. Nothing was started. Tell the owner.`);
  const accepted = await requirements(t, { listed: true, key });
  const server = createSellServer({ offer: { ...t, requirements: accepted }, work: sold, facilitator: t.facilitator, facilitatorKey: key, maxPerDay: cap, maxUnpaidPerMinute: perMinute, log: (line) => console.log(line) });

  await new Promise((ok, fail) => {
    server.once("error", (err) => fail(new PlainError(`Could not listen on ${host} port ${t.port}: ${clean(err.code ?? err.message, 100)}.`)));
    server.listen(t.port, host, ok);
  });
  const at = `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}/`;
  // Listened for before the address is said: whoever reads it may stop the run at once.
  const stopped = new Promise((done) => {
    const stop = () => {
      server.close(() => done()); // sales in hand finish first
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), DRAIN_MS).unref();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  console.log(
    [
      `Selling on ${at} : ${t.price} USDC on ${labelOf(t.chain)}, paid to ${accepted.payTo}.`,
      `Facilitator: ${t.facilitator}.${key ? ` ${KEY_ENV} is sent to it.` : ""} Sales are recorded in ${salesFile()}.`,
      `${cap === null ? "No limit on sales per day." : `At most ${cap} sales in 24 hours.`} Requests with no payment that goes through: ${perMinute} a minute from one address, ${perMinute * ALL_ADDRESSES} in all.`,
      "Stop selling with Ctrl-C. `sato-agent stop` does not stop this: it stops spending, and selling spends nothing.",
      ...(host === "127.0.0.1" || host === "::1" ? [] : ["This listens on the network, not only on this computer."]),
    ].join("\n"),
  );

  await stopped;
  out("Stopped selling.", { stopped: true, url: at, chain: t.chain, price: t.price, pay_to: accepted.payTo });
}

async function offer() {
  const t = terms();
  const given = WORK_FLAGS.filter((f) => flags[f] !== undefined);
  const sold = given.length ? work() : { method: "POST", outputType: "text", mimeType: undefined };
  const accepted = await requirements(t, { listed: false, key: t.chain === "solana" ? facilitatorKey() : null });
  const required = paymentRequired({
    requirements: accepted,
    url: t.publicUrl ?? `http://127.0.0.1:${t.port}/`,
    name: t.name,
    description: t.description,
    mimeType: sold.mimeType,
    discover: t.discoverable ? { method: sold.method, outputType: sold.outputType } : null,
  });
  out(JSON.stringify(required, null, 2), { offer: required, payment_required_header: encodeHeader(required), chain: t.chain, price: t.price, pay_to: accepted.payTo, facilitator: t.facilitator });
}

const line = (x) => `  ${x.ts}  ${x.status.padEnd(13)} ${x.amount} ${x.asset} on ${x.chain}  from ${x.payer ?? "unknown"}  id ${x.id}${x.tx ? `  tx ${clean(x.tx, 100)}` : ""}${x.reason ? `  (${clean(x.reason, 200)}${x.outcome_unknown ? "; the money may still have moved" : ""})` : ""}`;

function status() {
  const s = summary();
  out(
    [
      ...(s.totals.length ? ["Settled, per chain and asset:", ...s.totals.map((t) => `  ${labelOf(t.chain)}: ${t.amount} ${t.asset} in ${t.settled} sale(s)`)] : ["No settled sale yet."]),
      ...(s.recent.length ? ["Last sales:", ...s.recent.map(line)] : []),
      ...(s.failures.length ? ["Not settled:", ...s.failures.map(line)] : []),
      ...(s.unresolved ? [`Unresolved: ${s.unresolved} sale(s) where the money may or may not have moved. Look on the chain:`, ...s.unresolved_sales.map((x) => `  ${x.command}`)] : []),
      ...(s.unreadable_lines.length ? [`The ledger has lines that cannot be read (${s.unreadable_lines.join(", ")}): \`sell serve\` will not start until the owner has looked.`] : []),
    ].join("\n"),
    s,
  );
}

/** The sale a reference names: its id, the transaction the facilitator named, the authorization's nonce or the payment's key. */
function saleFor(ref) {
  const all = sales();
  const same = (v) => typeof v === "string" && (v === ref || (v.startsWith("0x") && v.toLowerCase() === ref.toLowerCase()));
  const matches = all.filter((s) => [s.id, s.tx, s.nonce, s.key].some(same));
  if (matches.length === 1) return matches[0];
  if (matches.length) throw new PlainError(`${matches.length} sales carry that reference. Give the sale's id from \`sato-agent sell status\`.`);
  throw new PlainError("No sale has that id, transaction or nonce. `sato-agent sell status` lists the sales with their ids.");
}

async function resolve(ref) {
  if (!ref) throw new UsageError("sell resolve takes a sale id (or its transaction or nonce), as `sell status` shows it");
  let sale = saleFor(ref);
  if (!unresolved(sale)) {
    // A delivered sale this young has a settlement that may still be answered to the running `sell serve`.
    const [words, reason] =
      sale.status === "delivered"
        ? ["This sale is being settled. If it still says delivered in two minutes, run this again.", "its settlement may still be in hand"]
        : [`Nothing to resolve: this sale is ${sale.status}.`, "there is no doubt about this sale's money to look up"];
    out(words, { sale: shown(sale), outcome: sale.status, resolved: false, reason });
    return;
  }
  const found = await lookOnChain(sale);
  if (found.outcome !== "unknown") {
    record(sale.id, found.outcome, { reason: found.reason, ...(found.tx ? { tx: found.tx } : {}), resolved_from: "chain" });
    sale = saleFor(sale.id);
  }
  const words = {
    settled: `Settled: ${found.reason}. Transaction ${clean(found.tx, 100)}. The ledger now says settled.`,
    not_settled: `Not settled: ${found.reason}. The ledger now says not_settled.`,
    unknown: `Still unknown: ${found.reason}. Nothing was changed.`,
  };
  out(words[found.outcome], { sale: shown(sale), outcome: found.outcome, resolved: found.outcome !== "unknown", reason: found.reason });
}

export async function main(command, args) {
  switch (command) {
    case "sell": {
      const sub = args[0];
      if (sub === "serve") return serve();
      if (sub === "offer") return offer();
      if (sub === "status") return status();
      if (sub === "resolve") return resolve(args[1]);
      throw new UsageError(`sell takes \`serve\`, \`offer\`, \`status\` or \`resolve\`. Run \`sato-agent help\`. (A facilitator can be set with ${FACILITATOR_ENV}.)`);
    }
  }
}
