// Payments: everything that sends money to someone else, and the orders it paid for.

import { isAddress as isEvmAddress } from "viem";
import { unitsToUsd, usdcUnits } from "../amount.js";
import { consumeApproval, requestApproval } from "../approvals.js";
import * as baseChain from "../base.js";
import { buyGiftcard, codesLine, giftcardChain, invoiceStatus, productDetail, saveCodes, savedCodes, searchProducts } from "../bitrefill.js";
import { chainsWith, defaultStable, getChain, isEvm, labelList, labelOf, stableBySymbol } from "../chains.js";
import { BUY_ACCEPTS, classifyBuy, parseEip681, parseSolanaPay, prepareSolanaPayTransaction, prepareSolanaPayTransfer } from "../checkout.js";
import { localOrders, ordersAvailable, orderStatus, placeOrder, statusLines } from "../commerce.js";
import { COLLECT_HINT, NeedsApproval, Refused, UsageError } from "../errors.js";
import { read, spentLast24h } from "../ledger.js";
import { evaluate, loadPolicy } from "../policy.js";
import { purchaseChain } from "../purchase.js";
import { authorityMode, noteSendTerms, standingCapCovers } from "../authority/send.js";
import { noteSpend } from "../jobs.js";
import { practiceFlag } from "../practice/suggest.js";
import { digestOf, holdPreview, urlTerms } from "../preview.js";
import { approvalBound, executeSend, isAll, planSend, sendFields, sendIntent, sendLines, verifyBound } from "../send/index.js";
import * as solana from "../solana.js";
import { STOP_ASKING_LINE, stoppingFindings } from "../swap/warnings.js";
import { clean, cleanBody } from "../text.js";
import { addresses, addressFor } from "../wallet.js";
import { collect, giveUp, pay, quoteX402, resolvePayChain } from "../x402.js";
import { duplicateRefusals, giveUpPlan, paymentsKnown, paymentText, x402Facts, x402FactsText } from "../x402-unfinished.js";
import { errLine, flags, machine, out, say } from "./io.js";
import { authorizeOwner, beforeSpend, parseHeaders, redactHeaders, untrustedBody } from "./sign.js";
import { CHAIN_BUY, CHAIN_PAY, CHAIN_SEND } from "./usage.js";

let viaBuy = false; // set by `buy` before it hands a link to `pay`

/** The next step in JSON mode when a payment is settled and its answer did not arrive. No `args`: those are only ever a command that reads. */
const COLLECT_NEXT = Object.freeze({ by: "agent", action: "collect", args: null, message: `The payment is settled and the service did not deliver. Do not pay for it again. ${COLLECT_HINT}` });

/** Paid and delivered, as two lines, and how to ask again when the answer is still due. */
function factLines(r) {
  if (!r.signed && r.new_signature !== false) return [];
  const paid = { settled: `settled (${r.payment_basis})`, unknown: "signed, outcome not known", not_settled: "proven not settled (the chain)" }[r.payment];
  const got = { delivered: `delivered (the service answered HTTP ${r.status})`, failed: `failed (HTTP ${r.status}${r.body_cut ? ", and the answer broke off" : ""})` }[r.delivery] ?? "not known";
  return [`  payment:  ${paid}`, `  delivery: ${got}`, ...(r.collect ? [`  ${COLLECT_HINT}`] : [])];
}

/** `pay … --collect`: ask for the answer again with the payment that is already signed (collect in src/x402.js has the rules). */
async function collectAnswer(url, request) {
  const r = await collect(url, { ...request, chain: flags.chain, dryRun: Boolean(flags["dry-run"]) });
  const what = `the payment of ${r.usd} USDC on ${labelOf(r.chain)} to ${r.pay_to}, signed ${clean(r.signed_at, 40)}`;
  if (r.dry_run) return out(`DRY RUN: --collect would send this request again with ${what}. Nothing new would be signed. Nothing was sent.`, { ...r, url });
  const said = {
    settled: `The payment is settled (${r.payment_basis}).`,
    unknown: "Nobody knows yet whether the payment settled: `sato-agent reconcile` looks it up.",
    not_settled: "The chain proves that the payment never settled.",
  }[r.payment];
  const again = r.status === 402 ? " HTTP 402 to a payment that was already used can mean that the server took it the first time." : "";
  const head = [`Asked again with ${what}. Nothing new was signed.`, r.delivery === "delivered" ? "" : `The service did not deliver (HTTP ${r.status}).${again} Do NOT pay for it again.`].filter(Boolean).join("\n");
  if (r.payment === "unknown") process.exitCode = 4;
  if (flags.json) return out("", { ...r, body: cleanBody(r.body) }, { code: "signed_unsettled", message: `The service answered HTTP ${r.status}. Nothing new was signed. ${said}`, ...(r.payment === "settled" && r.collect ? { next: COLLECT_NEXT } : {}) });
  console.log(`${[head, ...factLines(r), ...(r.explorer ? [`  ${r.explorer}`] : []), ...(r.payment === "unknown" ? [`  ${said}`] : [])].join("\n")}\n\n${untrustedBody(url, r.body)}`);
}

/** `pay … --give-up`: the owner stops waiting for an answer, so that the same request can be paid for again. */
async function giveUpPayment(request) {
  const plan = giveUpPlan(read(), request);
  if (plan.refusal) throw new Refused([plan.refusal]);
  if (flags["dry-run"]) return out(`DRY RUN: nothing was changed.\n${plan.card.join("\n")}`, { dry_run: true, ledger_id: plan.row.id, card: plan.card });
  await authorizeOwner(plan.intent, plan.card);
  const row = giveUp(request, plan.row.id);
  const next = plan.unsure ? "It is no longer in the way of a payment at this link. If that is for the same request, it is a second payment." : "The same request can be paid for again, as a second payment.";
  return out(`Given up: ${paymentText(row)}.\n  ${x402FactsText(row)}\n${next} Nothing was signed or sent.`, { given_up: true, ledger_id: row.id, ...x402Facts(row) });
}

/**
 * `--max-price`: the most this run may pay, in dollars. It is the same cap an MCP call's `max_price` passes (src/x402.js reads it
 * from SATO_AGENT_MAX_PRICE_USD), so it only narrows what the owner's limits allow. Returns the cap in force, or null.
 */
function runCap() {
  const given = flags["max-price"];
  if (given !== undefined) {
    if (!/^\d{1,9}(\.\d{1,6})?$/.test(given) || !(Number(given) > 0)) throw new UsageError("--max-price takes an amount in dollars above 0, for example 0.5");
    const set = process.env.SATO_AGENT_MAX_PRICE_USD;
    if (set === undefined || Number(set) > Number(given)) process.env.SATO_AGENT_MAX_PRICE_USD = given;
  }
  const cap = Number(process.env.SATO_AGENT_MAX_PRICE_USD ?? NaN);
  return Number.isFinite(cap) ? cap : null;
}

// What a preview over MCP showed for a transfer (src/preview.js): who is paid, in what, and no more than that much.
const sendTerms = (cmd, chain, to, asset, units) => ({ eq: { cmd, chain, to, asset }, max: { units: String(units) } });

/** Why the authority waits for the owner on a send with no price (docs/authority.md, `unit_caps`). */
const noUnitCap = () => `it has no known price, and the spending authority has no standing cap in the token's own units that covers it (\`policy set --unit-cap${practiceFlag()}\`).`;

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "send": {
      const chain = (flags.chain || "").toLowerCase();
      if (!chainsWith("send").includes(chain) || !flags.to || !flags.amount) throw new UsageError(`send --chain ${CHAIN_SEND} --to <address> --amount <n|all> [--asset <symbol|0xToken|mint>]`);
      const a = addresses();
      // Any asset, or the whole balance: the plan reads the chain, and the approval binds exactly what it found. With neither,
      // the stablecoin send below is what v0.4.0 did, unchanged.
      if (flags.asset !== undefined || isAll(flags.amount)) {
        if (flags.asset === "") throw new UsageError("--asset needs a symbol, a token's 0x contract address or a Solana mint");
        const rawCheck = { address: flags.to, chain: getChain(chain).hubName, from: addressFor(chain, a) };
        if (isEvm(chain) && !isEvmAddress(flags.to)) throw new Error(`not a ${labelOf(chain)} address: ${flags.to}`);
        const check = await beforeSpend({
          chain,
          intent: { cmd: "send", chain, to: flags.to, amount: flags.amount },
          checkArgs: rawCheck,
          expectKind: "address",
          to: flags.to,
          precheck: chain === "solana" ? () => solana.assertWalletRecipient(flags.to) : undefined,
          deferApproval: true,
        });
        const plan = await planSend({ chain, to: flags.to, amount: flags.amount, asset: flags.asset });
        // The limits again, now that the figure the limits see is known (a token with no price counts $0).
        const policy = loadPolicy();
        noteSpend({ kind: "send", chain, usd: plan.usd, to: flags.to });
        const late = evaluate(policy, { usd: plan.usd, unpriced: plan.unpriced, to: flags.to, chain, kind: "send" }, spentLast24h());
        if (late.length) throw new Refused(late);
        const lines = sendLines(plan);
        // A send with no price asks through its warning alone (sendWarnings, src/send/common.js): the owner set a limit in dollars it
        // cannot be counted against, and is asked about flagged trades. With neither, it goes ahead and is recorded as unpriced.
        // The spending authority (SATO_AGENT_AUTHORITY=on, opt-in) allows such a send only with a standing cap in the token's own units
        // or the owner's yes for it: with the cap nothing is asked, and without it the owner is asked, or it could only be refused.
        const byAuthority = plan.unpriced && authorityMode() === "on";
        const flagged = byAuthority ? !standingCapCovers(policy, plan, read().rows) : stoppingFindings(policy, plan.warnings).length > 0;
        const needsYes = policy?.approval === "ask" || flagged;
        const whyAsked = policy?.approval === "ask" || !flagged ? null : byAuthority ? noUnitCap() : plan.warnings.map((w) => w.message).join(" ");
        noteSendTerms({ amount_units: plan.units.toString(), decimals: plan.asset.decimals });
        holdPreview(sendTerms("send", chain, plan.to, plan.asset.address ?? plan.asset.mint ?? plan.asset.label, plan.units), { dryRun: Boolean(flags["dry-run"]) });
        if (flags["dry-run"]) {
          say(lines.join("\n"));
          const would = whyAsked ? ` Run for real, it will stop for the owner's yes (exit 5): ${whyAsked}` : "";
          return out(`DRY RUN: the checks and the simulation passed for ${plan.amountText} ${plan.asset.label} on ${chain} to ${plan.to}. Nothing was signed or sent, and nothing counts against the limits.${would}`, { dry_run: true, simulated: true, would_need_approval: needsYes, ...sendFields(plan), sato_hub_check: check });
        }
        const intent = { ...sendIntent(plan), skip_check: Boolean(flags["skip-check"]) };
        if (needsYes) {
          if (!flags.approve) {
            const bound = approvalBound(plan);
            const err = new NeedsApproval(intent, await requestApproval(intent, bound ? { bound, ledgerIntent: { ...intent, max_units: bound.max_units } } : {}));
            err.card = lines;
            err.warnings = plan.warnings;
            if (whyAsked) {
              err.reasons = [whyAsked];
              // The setting is no way out of the authority's own rule, so that rule is named instead.
              err.message = `${err.message}\n${byAuthority ? `Why it asks: ${noUnitCap()}` : STOP_ASKING_LINE}`;
            }
            throw err;
          }
          await consumeApproval(flags.approve, intent, { verify: verifyBound(plan) });
          noteSendTerms({ approved: true }); // for a token with no price: a cap of exactly these units, for this job alone
        }
        say(lines.join("\n"));
        const r = await executeSend(plan);
        return out(`Sent ${plan.amountText} ${plan.asset.label} on ${chain} to ${plan.to}\n  ${r.explorer}`, { ...r, ...sendFields(plan), sato_hub_check: check });
      }
      // One Preflight call checks ONE target, and `token` outranks `address`, so
      // never pass a token here: this must be the recipient check (Sato Scan).
      const checkArgs = { address: flags.to, chain: getChain(chain).hubName, from: addressFor(chain, a) };
      const stable = defaultStable(chain);
      const usd = unitsToUsd(usdcUnits(flags.amount, stable.decimals, stable.symbol), stable.decimals); // refuses malformed amounts before anything else
      holdPreview(sendTerms("send", chain, flags.to, stable.address ?? stable.mint ?? stable.symbol, usdcUnits(flags.amount, stable.decimals, stable.symbol)), { dryRun: Boolean(flags["dry-run"]) });
      const check = await beforeSpend({
        chain,
        intent: { cmd: "send", chain, to: flags.to, amount: flags.amount },
        checkArgs,
        expectKind: "address",
        usd,
        to: flags.to,
        precheck: chain === "solana" ? () => solana.assertWalletRecipient(flags.to) : undefined,
      });
      if (flags["dry-run"]) {
        const d = isEvm(chain) ? await baseChain.dryRunSendStable({ to: flags.to, amount: flags.amount, chain }) : await solana.dryRunSendUsdc({ to: flags.to, amount: flags.amount });
        return out(`DRY RUN: the checks and the simulation passed for ${d.usd} ${stable.symbol} on ${chain} to ${d.to}. Nothing was signed or sent, and nothing counts against the limits.`, { ...d, sato_hub_check: check });
      }
      const r = isEvm(chain) ? await baseChain.sendStable({ to: flags.to, amount: flags.amount, chain }) : await solana.sendUsdc({ to: flags.to, amount: flags.amount });
      return out(`Sent ${r.usd} ${stable.symbol} on ${chain} to ${r.to}\n  ${r.explorer}`, { ...r, chain, sato_hub_check: check });
    }
    case "pay": {
      const url = rest[0];
      if (!url) throw new UsageError(`pay <url> [--chain ${CHAIN_PAY}] [--method POST --data <body> --header 'k: v'] [--max-price <usd>] [--dry-run]`);
      const headers = parseHeaders();
      const method = (flags.method || "GET").toUpperCase();
      // GET and HEAD only read. Any other request acts when it is sent, so no price can be asked for it beforehand.
      const reading = method === "GET" || method === "HEAD";
      const cap = runCap();
      const request = { method, url, body: flags.data };
      if (flags["give-up"]) return giveUpPayment(request);
      if (flags.collect) return collectAnswer(url, { method, body: flags.data, headers });
      // The chain comes from the owner's policy, exactly like `send`: --chain must be
      // one the owner chose, and without it the policy's one chain is used. A policy
      // with both chains needs --chain; nothing is ever paid on a chain picked for the owner.
      // A policy that cannot be read is an error (exit 1), never a usage error.
      const policy = loadPolicy();
      let resolved;
      try {
        resolved = resolvePayChain(policy, flags.chain);
      } catch (err) {
        throw new UsageError(err.message);
      }
      if (resolved.refusals.length) throw new Refused(resolved.refusals);
      const payChain = resolved.chain;
      // An earlier payment for this same request is in the way: said before the server is asked and before the owner is. (`pay` looks
      // again when it reserves, under the locks.)
      const soFar = read();
      const earlier = duplicateRefusals(soFar, request);
      if (earlier.length) throw new Refused(earlier);
      const known = paymentsKnown(soFar);
      const perTx = policy?.max_usd_per_tx ?? null;
      // A preview of a request that acts sends nothing: not to the server, and not to Sato Hub, whose check would ask the server.
      // The checks that need no request (the owner's limits, the purchase setting) still run.
      if (!reading && flags["dry-run"]) {
        await beforeSpend({
          chain: payChain,
          intent: { cmd: "pay", chain: payChain, url, method, data: flags.data ?? null, headers: redactHeaders(headers) },
          expectKind: "x402",
          purchase: viaBuy,
          card: viaBuy ? [`Pay a link: ${clean(url, 300)}`, "Price: not known until the request is sent."] : [],
        });
        const needs = perTx === null && cap === null ? " Executing it needs --max-price <usd>, or a per-transaction limit set by the owner." : "";
        return out(`DRY RUN: nothing was sent. The price of a ${method} request is not known until it is executed, because sending it can act on the server. It is checked against your limits then, before anything is paid.${needs} Nothing was asked of the server or of Sato Hub.`, { dry_run: true, request_made: false, price_usd: null, url, terms: null, sato_hub_check: null });
      }
      if (!reading && perTx === null && cap === null) {
        throw new Refused([{ rule: "max_price_required", limit: "a per-transaction limit or --max-price", observed: null, message: `the price of a ${method} request is not known before it is sent, and there is no per-transaction limit to cap it; nothing was sent or paid. Give the most this one may pay with --max-price <usd>, or the owner sets \`policy set --per-tx <usd>${practiceFlag()}\`.` }]);
      }
      // Ask the server what it charges FIRST: one unpaid request, nothing reserved or
      // signed. The owner is then asked about a real price and payee, and a server that
      // only takes another chain or asset is refused before anyone is asked.
      const quote = await quoteX402(url, { chain: payChain, method, body: flags.data, headers });
      // What a preview over MCP showed, or what this execute of one would now pay (src/preview.js). The body and headers are digests.
      const asked = { cmd: "pay", chain: payChain, ...urlTerms("url", url), method, body: digestOf(flags.data ?? null), headers: digestOf(headers) };
      if (quote.free) holdPreview({ eq: asked, max: { usd: 0 }, free: true }, { dryRun: Boolean(flags["dry-run"]) });
      if (quote.free) {
        // Nothing was asked for, so there is nothing to approve, reserve or pay.
        if (flags.json) return out("", { free: true, signed: false, settled: false, status: quote.status, chain: payChain, usd: 0, content_type: quote.content_type, body: cleanBody(quote.body) });
        console.log(`The server did not ask for payment (HTTP ${quote.status}). Nothing was paid or signed.\n\n${untrustedBody(url, quote.body)}`);
        return;
      }
      if (!quote.unquoted && !quote.offers.length) throw new Refused(quote.refusals);
      // Unquoted: a non-GET request whose terms an empty-body ask did not show. The real
      // request goes out only after approval; the price is then the server's, capped by
      // the per-transaction limit or --max-price, the lower of the two (the approval says so).
      const chosen = quote.unquoted ? null : quote.offers[0]; // cheapest first
      // Before the owner is asked and before anything is signed. `pay` below is then held to this quote's price and payee.
      holdPreview(chosen ? { eq: { ...asked, pay_to: chosen.pay_to, network: chosen.network }, max: { usd: chosen.usd } } : { eq: asked }, { dryRun: Boolean(flags["dry-run"]) });
      // An unknown price needs a cap: with neither it could be anything.
      if (!chosen && perTx === null && cap === null) {
        throw new Refused([{ rule: "price_unknown_no_limit", limit: "a per-transaction limit", observed: null, message: `the server did not state its price before the real request, and there is no per-transaction limit to cap it; nothing was sent or paid. The owner can set one with \`policy set --per-tx <usd>${practiceFlag()}\`.` }]);
      }
      const capText = cap !== null && (perTx === null || cap < perTx) ? `$${cap} (the max price given)` : `$${perTx} (the per-transaction limit)`;
      const check = await beforeSpend({
        chain: payChain,
        // The approval covers the quoted price and payee; `pay` refuses a higher price
        // (or another payee) at pay time.
        intent: {
          cmd: "pay",
          chain: payChain,
          url,
          method,
          data: flags.data ?? null,
          headers: redactHeaders(headers),
          price: chosen ? `${chosen.usd} USDC on ${payChain} to ${chosen.pay_to}` : `not stated before the real request; set by the server at pay time, up to ${capText}; payee not bound`,
          price_bound: Boolean(chosen),
          ...(chosen ? {} : { price_cap: capText }),
        },
        // Sato Hub probes with GET unless told the method (never the body or headers).
        checkArgs: { x402: url, ...(method !== "GET" ? { x402_method: method } : {}) },
        expectKind: "x402",
        usd: chosen?.usd,
        to: chosen?.pay_to,
        // Reached through `buy`, a paid link (an x402 resource, a Coinbase Business checkout) is a purchase: the purchase
        // setting applies (ask unless both choices are auto), with a price card.
        purchase: viaBuy,
        card: viaBuy
          ? [
              `Pay a link: ${clean(url, 300)}`,
              chosen ? `Price: ${chosen.usd} USDC on ${labelOf(payChain)}, paid to ${chosen.pay_to} (the price the server asked just now; a higher one at pay time is refused).` : `Price: not stated before the real request; the server can charge up to ${capText}, and the payee is not known yet.`,
            ]
          : [],
      });
      if (flags["dry-run"]) {
        if (!chosen) {
          return out(`DRY RUN: the checks passed. The price is not known until the real request, which is sent only after approval; the server can then charge up to ${capText}, and the price and payee are not bound. Nothing was paid or signed.`, { dry_run: true, url, terms: null, sato_hub_check: check });
        }
        const terms = { usd: chosen.usd, chain: payChain, pay_to: chosen.pay_to, network: chosen.network, x402_version: chosen.version, offers: quote.offers };
        return out(`DRY RUN: the server asks ${chosen.usd} USDC on ${payChain} to ${chosen.pay_to}, and the checks passed (Sato Hub's check is above). Nothing was paid or signed.`, { dry_run: true, url, terms, sato_hub_check: check });
      }
      if (chosen) say(`The server asks ${chosen.usd} USDC on ${payChain} to ${chosen.pay_to}.`);
      const r = await pay(url, { chain: payChain, method, body: flags.data, headers, known, ...(chosen ? { maxUsd: chosen.usd, payTo: chosen.pay_to } : {}) });
      const head = r.settled
        ? `Paid ${r.usd} USDC on ${r.chain} to ${r.pay_to} (HTTP ${r.status})\n  ${r.explorer}`
        : r.signed
          ? `Signed a payment of ${r.usd} USDC on ${r.chain} to ${r.pay_to}, but the server returned HTTP ${r.status} with no settlement receipt. It stays counted against the limits (the server may still settle it). Do NOT retry.${r.status === 402 ? ` A seller that answers 402 after receiving a signed payment may have collected it without delivering: check the wallet link for the USDC leaving, and tell the owner which seller it was.` : ""}${r.explorer ? `\n  Check: ${r.explorer}` : ""}`
          : `No payment made (HTTP ${r.status}).`;
      const bodyText = untrustedBody(url, r.body);
      const facts = factLines(r);
      if (r.signed && !r.settled) process.exitCode = 4; // signed, unsettled: do NOT retry (also in --json mode)
      if (flags.json) return out("", { ...r, body: cleanBody(r.body), sato_hub_check: check }, { code: "signed_unsettled", message: [`The payment was signed and sent, but the server answered HTTP ${r.status} with no settlement receipt. It stays counted against the limits.`, r.collect ? COLLECT_HINT : ""].filter(Boolean).join(" "), ...(r.settled && r.collect ? { next: COLLECT_NEXT } : {}) });
      console.log(`${[head, ...facts].join("\n")}\n\n${bodyText}`);
      return;
    }
    case "buy": {
      const input = rest[0];
      const accepts = `buy takes one of:\n${BUY_ACCEPTS.map((a) => `  - ${a}`).join("\n")}\nGift cards, eSIMs and top-ups are bought by name: \`giftcard search <words>\`, then \`giftcard buy <product id> --value <one of its values>\`.`;
      if (!input || rest.length > 1) throw new UsageError(accepts);
      const c = classifyBuy(input);
      if (!c.route) throw new UsageError(`that is not something buy can pay for. ${accepts}`);
      if ((flags.collect || flags["give-up"]) && c.route !== "pay") throw new UsageError("--collect and --give-up are for an x402 link only");
      // Any other route would not read it, and a cap that is silently dropped is no cap.
      if (flags["max-price"] !== undefined && c.route !== "pay") throw new UsageError("--max-price is for an x402 link only");
      say({ checkout: `Reading this as a payment request (${c.kind}).`, order: "Reading this as an Amazon product.", pay: "Reading this as an x402 link (a server that asks for payment in USDC)." }[c.route]);
      if (c.route === "pay") viaBuy = true; // a link paid through buy is a purchase (see the pay case)
      return main(c.route, [input]);
    }
    case "checkout": {
      const input = rest[0];
      if (!input && rest.length === 0 && (flags.to !== undefined || flags.amount !== undefined)) {
        // An exact amount to a deposit address (a Stripe crypto deposit address): a purchase, with its card and the owner's yes.
        if (!flags.to || !flags.amount || !flags.chain) throw new UsageError(`checkout --to <address> --amount <usdc> --chain ${CHAIN_BUY}`);
        const chain = purchaseChain(flags.chain);
        const stable = defaultStable(chain);
        const usd = unitsToUsd(usdcUnits(flags.amount, stable.decimals, stable.symbol), stable.decimals); // refuses a malformed amount
        const a = addresses();
        const card = [`Deposit payment: pay exactly ${flags.amount} ${stable.symbol} on ${labelOf(chain)} to ${flags.to}. Only this exact amount, on this network, is matched to the order.`];
        holdPreview(sendTerms("deposit", chain, flags.to, stable.address ?? stable.mint ?? stable.symbol, usdcUnits(flags.amount, stable.decimals, stable.symbol)), { dryRun: Boolean(flags["dry-run"]) });
        const check = await beforeSpend({
          chain,
          intent: { cmd: "checkout", kind: "deposit", chain, to: flags.to, amount: flags.amount },
          checkArgs: { address: flags.to, chain: getChain(chain).hubName, from: addressFor(chain, a) },
          expectKind: "address",
          usd,
          to: flags.to,
          precheck: chain === "solana" ? () => solana.assertWalletRecipient(flags.to) : undefined,
          purchase: true,
          card,
        });
        const mod = isEvm(chain)
          ? { dryRun: (x) => baseChain.dryRunSendStable({ ...x, chain }), send: (x) => baseChain.sendStable({ ...x, chain }) }
          : { dryRun: solana.dryRunSendUsdc, send: solana.sendUsdc };
        if (flags["dry-run"]) {
          const d = await mod.dryRun({ to: flags.to, amount: flags.amount });
          return out(`${card.join("\n")}\nDRY RUN: the checks and the simulation passed. Nothing was signed or sent, and nothing counts against the limits.`, { ...d, card, sato_hub_check: check });
        }
        say(card.join("\n"));
        const r = await mod.send({ to: flags.to, amount: flags.amount, checkout: "deposit" });
        return out(`Paid ${r.usd} ${stable.symbol} on ${labelOf(chain)} to ${r.to}\n  ${r.explorer}`, { ...r, chain, kind: "deposit", sato_hub_check: check });
      }
      if (!input || rest.length > 1) throw new UsageError(`checkout <solana:...|ethereum:...> | checkout --to <address> --amount <usdc> --chain ${CHAIN_BUY}  [--approve <code>] [--dry-run]`);
      const { kind } = classifyBuy(input);
      if (kind === "eip681") {
        const req = parseEip681(input);
        const chain = purchaseChain(req.chain); // the chain the link names, if the owner chose it
        const stable = req.symbol ? stableBySymbol(chain, req.symbol) : defaultStable(chain);
        const a = addresses();
        const card = [`Payment link: pay exactly ${req.amount} ${stable.symbol} on ${labelOf(chain)} to ${req.to} (the amount written in the link).`];
        holdPreview(sendTerms("eip681", chain, req.to, stable.address, req.units), { dryRun: Boolean(flags["dry-run"]) });
        // The approval binds WHICH token as well as how much: on BNB Chain 10 USDC and 10 USDT are different payments, and a code given
        // for one must not pay the other. The token is named by its contract address (a symbol is a label), with the chain.
        const check = await beforeSpend({ chain, intent: { cmd: "checkout", kind, chain, token: stable.address, asset: stable.symbol, to: req.to, amount: req.amount }, checkArgs: { address: req.to, chain: getChain(chain).hubName, from: addressFor(chain, a) }, expectKind: "address", usd: unitsToUsd(req.units, stable.decimals), to: req.to, purchase: true, card });
        if (flags["dry-run"]) {
          const d = await baseChain.dryRunSendStable({ to: req.to, amount: req.amount, chain, symbol: stable.symbol });
          return out(`${card.join("\n")}\nDRY RUN: the checks and the simulation passed. Nothing was signed or sent, and nothing counts against the limits.`, { ...d, card, sato_hub_check: check });
        }
        say(card.join("\n"));
        const r = await baseChain.sendStable({ to: req.to, amount: req.amount, checkout: "eip681", chain, symbol: stable.symbol });
        return out(`Paid ${r.usd} ${stable.symbol} on ${labelOf(chain)} to ${r.to}\n  ${r.explorer}`, { ...r, chain, kind, sato_hub_check: check });
      }
      if (kind === "solana-pay-transfer" || kind === "solana-pay-transaction") {
        purchaseChain("solana");
        const req = parseSolanaPay(input);
        const prepared = req.type === "transfer" ? await prepareSolanaPayTransfer(req) : await prepareSolanaPayTransaction(req.link);
        // A transaction request is built by the merchant's server each time: its payees and what it takes are held to the preview.
        const i = prepared.intent;
        holdPreview(
          req.type === "transfer"
            ? { eq: { cmd: "checkout", kind: "solana-pay-transfer", to: i.to, asset: i.token, memo: i.memo ?? null, references: i.references }, max: { amount: i.amount } }
            : { eq: { cmd: "checkout", kind: "solana-pay-transaction", ...urlTerms("link", i.link), payees: i.payees }, max: { usdc_units: i.usdc_units, lamports: i.lamports } },
          { dryRun: Boolean(flags["dry-run"]) },
        );
        const check = await beforeSpend({ chain: "solana", intent: prepared.intent, checkArgs: prepared.checkArgs, expectKind: "address", usd: prepared.usd, to: req.type === "transfer" ? req.recipient : undefined, purchase: true, card: prepared.card });
        if (flags["dry-run"]) {
          const d = await prepared.dryRun();
          return out(`${prepared.card.join("\n")}\nDRY RUN: the checks and the simulation passed. Nothing was signed or sent, and nothing counts against the limits.`, { ...d, card: prepared.card, sato_hub_check: check });
        }
        say(prepared.card.join("\n"));
        const r = await prepared.execute();
        return out(`Paid on Solana (about $${r.usd}).\n  ${r.explorer}`, { ...r, chain: "solana", kind, sato_hub_check: check });
      }
      throw new UsageError("checkout takes a Solana Pay request (solana:...) or a stablecoin payment link on " + labelList(chainsWith("checkout").filter(isEvm)) + " (ethereum:...). For an x402 link, including a Coinbase Business checkout's x402_url, use `pay <url>`. For a Stripe deposit address, use `send --to <address> --amount <the exact amount>`.");
    }
    case "giftcard": {
      const sub = rest[0];
      if (sub === "search") {
        const q = rest.slice(1).join(" ");
        if (!q) throw new UsageError("giftcard search <words> [--country US] [--kind giftcard|esim|topup]");
        const gc = giftcardChain(flags.chain); // Base, Arbitrum or Polygon; a bot that cannot buy cards here is told so (exit 3)
        const list = await searchProducts(q, { country: flags.country, kind: flags.kind ?? "giftcard" }, { chain: gc });
        // The values on offer for the first few in-stock results, so the next step picks a value that exists.
        let looked = 0;
        for (const p of list) {
          if (!p.in_stock || looked >= 3) continue;
          looked++;
          try {
            p.values = (await productDetail(p.slug, { chain: gc })).packages.map((x) => x.value);
          } catch {
            p.values = null;
          }
        }
        const line = (p) => `  ${p.slug.padEnd(28)} ${p.name}${p.country ? ` (${p.country})` : ""}${p.in_stock ? "" : " (out of stock)"}${p.values?.length ? `\n${" ".repeat(31)}values: ${p.values.join(", ")}` : ""}`;
        return out(list.length ? `Bitrefill (paid in USDC on ${labelOf(gc)}; product id, then name):\n${list.map(line).join("\n")}\nNext: \`giftcard buy <product id> --value <one of its values>\` (\`giftcard detail <product id>\` lists the values; the price is shown before anything is paid).` : "Bitrefill found nothing for that.", { products: list });
      }
      if (sub === "detail") {
        const product = rest[1];
        if (!product || rest.length > 2) throw new UsageError("giftcard detail <product id>");
        const d = await productDetail(product, { chain: giftcardChain(flags.chain) });
        const lines = [`${d.name} (${d.id})${d.in_stock ? "" : " (out of stock)"}`, `values: ${d.packages.map((p) => `${p.value}${p.currency ? ` ${p.currency}` : ""}`).join(", ") || "none right now"}`, ...(d.recipient_required ? ["needs --refill <the number or account it goes to>"] : []), `Next: \`giftcard buy ${d.id} --value <one of the values>\` (the price is shown before anything is paid).`];
        return out(lines.join("\n"), d);
      }
      if (sub === "buy") {
        const product = rest[1];
        if (!product || rest.length > 2 || !flags.value) throw new UsageError("giftcard buy <product id> --value <n> [--refill <number>] [--wait <seconds>] [--approve <code>] [--dry-run]");
        let waitS;
        if (flags.wait !== undefined) {
          if (!/^\d+$/.test(flags.wait) || Number(flags.wait) > 240) throw new UsageError("--wait must be a whole number of seconds from 0 to 240");
          waitS = Number(flags.wait);
        }
        // Over MCP a dry run has no outside effect: no sign-in, no invoice (src/bitrefill.js previewGiftcard).
        const priceOnly = process.env.SATO_AGENT_MCP === "1";
        const r = await buyGiftcard({ product, value: flags.value, refill: flags.refill, approve: flags.approve, dryRun: Boolean(flags["dry-run"]), priceOnly, chain: flags.chain }, waitS === undefined ? {} : { waitMs: waitS * 1000 });
        if (r.dry_run && priceOnly) return out(`Gift card ${r.name ?? r.product}, value ${r.value}${r.value_currency ? ` ${r.value_currency}` : ""}, paid in USDC on ${labelOf(r.chain)} to Bitrefill (${r.pay_to}).\nDRY RUN (${r.label}): nothing was signed, sent or saved. ${r.note}`, r);
        if (r.dry_run) return out(`${r.card.join("\n")}\nDRY RUN: nothing was paid and no payment was signed (the kit did sign in to Bitrefill: a sign-in message, not a payment). Bitrefill holds an unpaid invoice for the price above; it expires on its own.`, r);
        // A payment is signed from here on: whatever happens below ends as exit 4 ("do not buy again"), never exit 1.
        const notYet = `Paid, not delivered yet — do not buy again; check with \`giftcard status ${r.invoice_id}\`.`;
        // --json names the chain that paid: with two gift card chains, `giftcard status` works only when it is told which.
        const look = ["giftcard", "status", String(r.invoice_id), "--chain", r.chain];
        machine?.set({ invoice_id: r.invoice_id }, { code: "paid_not_delivered", message: `Paid, not delivered yet. Do not buy again; check with \`${look.join(" ")}\`.`, verify: look });
        try {
          const p = r.payment;
          const paid = p.settled ? `Paid ${p.usd} USDC on ${labelOf(r.chain)} to Bitrefill.\n  ${p.explorer}` : `Signed a payment of ${p.usd} USDC on ${labelOf(r.chain)} to Bitrefill (HTTP ${p.status}), with no settlement receipt yet. It stays counted against the limits.${p.explorer ? `\n  Check: ${p.explorer}` : ""}`;
          const st = r.delivery;
          const delivered = Boolean(st?.state === "delivered" && st.codes?.length);
          // No code in hand, or a code that could not be kept: exit 4, so nothing retries the purchase and pays twice.
          if (!delivered || !r.codes_path) process.exitCode = 4;
          const deliveryText = delivered
            ? r.codes_path
              ? `Delivered. The code is also saved in a private file on this computer (${r.codes_path}).`
              : `Delivered, but the code could NOT be saved to a file on this computer (${r.codes_save_error ?? "write failed"}). Keep it from the line below; do not buy again. \`giftcard status ${r.invoice_id}\` asks Bitrefill for it again.`
            : st?.state === "failed"
              ? `${notYet} Bitrefill reports this order as ${st.delivery_status ?? st.invoice_status}; Bitrefill refunds a failed order to the paying wallet.`
              : st?.state === "delivered"
                ? `${notYet} Bitrefill says it is delivered but sent no code yet.`
                : notYet;
          if (flags.json) return out("", { invoice_id: r.invoice_id, chain: r.chain, product: r.product, value: r.value, price_usdc: r.price_usdc, payment: { ...p, body: undefined }, delivery: { state: st?.state, invoice_status: st?.invoice_status, delivery_status: st?.delivery_status }, codes_file: r.codes_path, ...(r.codes_save_error ? { codes_save_error: r.codes_save_error } : {}), ...(delivered ? { secret_codes: st.codes } : {}) }, delivered ? { code: "code_not_saved", message: deliveryText.replace(`giftcard status ${r.invoice_id}`, look.join(" ")) } : {});
          // The code is the last line of the output, and the only place it is printed.
          console.log([...r.card, paid, deliveryText, ...(delivered ? [codesLine(st.codes)] : [])].join("\n"));
        } catch (err) {
          process.exitCode = 4;
          errLine(`${notYet} (${clean(err.message, 200)})`);
        }
        return;
      }
      if (sub === "status") {
        const invoice = rest[1];
        if (!invoice || rest.length > 2) throw new UsageError("giftcard status <invoice id>");
        const st = await invoiceStatus(invoice, { chain: giftcardChain(flags.chain) });
        let codes = st.state === "delivered" && st.codes.length ? st.codes : null;
        if (codes && !savedCodes(invoice)) {
          try {
            saveCodes(invoice, null, codes);
          } catch {
            /* the code is still printed below; a missing private copy never hides it */
          }
        }
        codes = codes ?? savedCodes(invoice);
        const head = `Invoice ${invoice}: ${st.state}${st.invoice_status ? ` (invoice ${st.invoice_status}` : ""}${st.delivery_status ? `, delivery ${st.delivery_status})` : st.invoice_status ? ")" : ""}${st.reason ? `. ${st.reason}` : ""}`;
        if (flags.json) return out("", { invoice_id: invoice, state: st.state, invoice_status: st.invoice_status, delivery_status: st.delivery_status, ...(codes ? { secret_codes: codes } : {}) });
        console.log([head, ...(st.state === "failed" ? ["Bitrefill refunds a failed order to the paying wallet."] : []), ...(codes ? [codesLine(codes)] : [])].join("\n"));
        return;
      }
      throw new UsageError("giftcard search <words> | giftcard buy <product id> --value <n> | giftcard status <invoice id>");
    }
    case "order": {
      if (flags.available) {
        if (rest.length) throw new UsageError("order --available takes nothing else");
        // Advisory only (unsigned): it decides what the bot tells its owner, never what is signed or paid.
        const a = await ordersAvailable();
        return out(a.on ? "Amazon orders: on" : "Amazon orders: off (not switched on yet)", { orders: a.on ? "on" : "off" });
      }
      const input = rest[0];
      if (!input || rest.length > 1) throw new UsageError("order <amazon.com link|ASIN> [--chain base|solana] [--approve <code>] [--dry-run] | order --available");
      const r = await placeOrder({ input, chain: flags.chain, approve: flags.approve, dryRun: Boolean(flags["dry-run"]) });
      if (r.dry_run) return out(`${r.card.join("\n")}\nDRY RUN: the quote, the address match and the payment simulation passed. Nothing was signed or paid, and nothing counts against the limits. (Crossmint holds an unpaid quote; it expires on its own.)`, r);
      return out(`${r.card.join("\n")}\nPaid ${unitsToUsd(r.price.total_base_units, stableBySymbol(r.chain, "USDC").decimals)} USDC on ${labelOf(r.chain)} for order ${r.order_id}.\n  ${r.explorer}\nFollow it with \`orders ${r.order_id}\`.`, r);
    }
    case "orders": {
      const id = rest[0];
      if (rest.length > 1) throw new UsageError("orders [order id]");
      const mine = localOrders();
      const a = addresses();
      const one = async (orderId, chain) => orderStatus(orderId, { chain, payer: a[chain] });
      if (id) {
        const known = mine.find((o) => o.order_id === id);
        const s = await one(id, known?.chain ?? purchaseChain(flags.chain));
        return out(statusLines(s).join("\n"), s);
      }
      if (!mine.length) return out("(no orders yet)", { orders: [] });
      const rows = [];
      for (const o of mine.slice(-10)) {
        try {
          rows.push({ ...o, status_now: await one(o.order_id, o.chain) });
        } catch (err) {
          rows.push({ ...o, status_now: null, error: clean(err.message, 200) });
        }
      }
      return out(rows.map((o) => (o.status_now ? statusLines(o.status_now).join("\n") : `Order ${o.order_id} (${o.chain}): paid ${o.usd} USDC; status unavailable (${o.error})`)).join("\n"), { orders: rows });
    }
  }
}
