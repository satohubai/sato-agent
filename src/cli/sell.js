// `sell`: the kit's earning side. Receiving needs an address and no key: nothing loaded here opens the wallet file or signs.

import { isIP } from "node:net";
import { getChain, labelOf } from "../chains.js";
import { unitsToText } from "../amount.js";
import { PlainError, UsageError } from "../errors.js";
import { facilitatorUrl, isLoopback, supportFor } from "../sell/facilitator.js";
import { salesFile, summary, unreadableLines } from "../sell/ledger.js";
import { checkDescription, checkName, encodeHeader, paymentRequired, payToFor, priceUnits, requirementsFor, sellChain } from "../sell/offer.js";
import { createSellServer } from "../sell/server.js";
import { execWork, fileWork, proxyWork, splitCommand } from "../sell/work.js";
import { clean } from "../text.js";
import { flags, out } from "./io.js";

const DEFAULT_PORT = 4021;
const WORK_FLAGS = ["exec", "proxy", "file"];

function port() {
  if (flags.port === undefined) return DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(flags.port) || Number(flags.port) > 65535) throw new UsageError("--port is a number from 0 to 65535");
  return Number(flags.port);
}

function maxPerDay() {
  const v = flags["max-per-day"];
  if (v === undefined) return null;
  if (!/^[1-9]\d{0,8}$/.test(v)) throw new UsageError("--max-per-day is a whole number of sales, 1 or more");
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
async function requirements(t, { listed }) {
  const payTo = payToFor(t.chain, flags.to);
  let feePayer;
  if (listed || t.chain === "solana") {
    let support;
    try {
      support = await supportFor(t.facilitator, getChain(t.chain).x402.caip2);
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
  if (flags.exec !== undefined) return execWork(splitCommand(flags.exec));
  return flags.proxy !== undefined ? proxyWork(flags.proxy) : fileWork(flags.file);
}

async function serve() {
  const t = terms();
  const host = flags.host ?? "127.0.0.1";
  if (!isIP(host)) throw new UsageError("--host is an IP address: 127.0.0.1 (the default), or 0.0.0.0 to listen on every network");
  const cap = maxPerDay();
  const sold = work();
  if (unreadableLines().length) throw new PlainError(`The seller's ledger ${salesFile()} has a line that cannot be read, so a used payment could be taken again. Nothing was started. Tell the owner.`);
  const accepted = await requirements(t, { listed: true });
  const server = createSellServer({ offer: { ...t, requirements: accepted }, work: sold, facilitator: t.facilitator, maxPerDay: cap, log: (line) => console.log(line) });

  await new Promise((ok, fail) => {
    server.once("error", (err) => fail(new PlainError(`Could not listen on ${host} port ${t.port}: ${clean(err.code ?? err.message, 100)}.`)));
    server.listen(t.port, host, ok);
  });
  const at = `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}/`;
  console.log(
    [
      `Selling on ${at} : ${t.price} USDC on ${labelOf(t.chain)}, paid to ${accepted.payTo}.`,
      `Facilitator: ${t.facilitator}. Sales are recorded in ${salesFile()}.`,
      `${cap === null ? "No limit on sales per day." : `At most ${cap} sales in 24 hours.`} Stop with Ctrl-C.`,
      ...(host === "127.0.0.1" || host === "::1" ? [] : ["This listens on the network, not only on this computer."]),
    ].join("\n"),
  );

  await new Promise((stopped) => {
    const stop = () => {
      server.close(() => stopped()); // sales in hand finish first
      server.closeIdleConnections();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  out("Stopped selling.", { stopped: true, url: at, chain: t.chain, price: t.price, pay_to: accepted.payTo });
}

async function offer() {
  const t = terms();
  const given = WORK_FLAGS.filter((f) => flags[f] !== undefined);
  const sold = given.length ? work() : { method: "POST", outputType: "text", mimeType: undefined };
  const accepted = await requirements(t, { listed: false });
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

function status() {
  const s = summary();
  const line = (x) => `  ${x.ts}  ${x.status.padEnd(13)} ${x.amount} ${x.asset} on ${x.chain}  from ${x.payer ?? "unknown"}${x.tx ? `  tx ${clean(x.tx, 100)}` : ""}${x.reason ? `  (${clean(x.reason, 200)}${x.outcome_unknown ? "; the money may still have moved" : ""})` : ""}`;
  out(
    [
      ...(s.totals.length ? ["Settled, per chain and asset:", ...s.totals.map((t) => `  ${labelOf(t.chain)}: ${t.amount} ${t.asset} in ${t.settled} sale(s)`)] : ["No settled sale yet."]),
      ...(s.recent.length ? ["Last sales:", ...s.recent.map(line)] : []),
      ...(s.failures.length ? ["Not settled:", ...s.failures.map(line)] : []),
      ...(s.unreadable_lines.length ? [`The ledger has lines that cannot be read (${s.unreadable_lines.join(", ")}): \`sell serve\` will not start until the owner has looked.`] : []),
    ].join("\n"),
    s,
  );
}

export async function main(command, args) {
  switch (command) {
    case "sell": {
      const sub = args[0];
      if (sub === "serve") return serve();
      if (sub === "offer") return offer();
      if (sub === "status") return status();
      throw new UsageError("sell takes `serve`, `offer` or `status`. Run `sato-agent help`.");
    }
  }
}
