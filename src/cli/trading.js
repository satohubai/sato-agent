// Trading: `swap` and `bridge`.

import { bridgeLines, bridgeStatus, bridgeStatusLines, BridgeUsage, runBridge } from "../bridge/run.js";
import { chainsWith, labelOf } from "../chains.js";
import { UsageError } from "../errors.js";
import { markKitUpdateShown } from "../kit-update.js";
import { confirmedRules, recordSwapOutcome } from "../last-outcome.js";
import { swapOffer } from "../referral-names.js";
import { reportSettlement, settlementLine } from "../swap/referral.js";
import { runSwap, swapLines } from "../swap/run.js";
import { assertMinOut } from "../automation/bound.js";
import { holdPreview, shownTerms } from "../preview.js";
import { isPractice } from "../store.js";
import { clean } from "../text.js";
import { flags, out, say } from "./io.js";
import { CHAIN_ALL, CHAIN_BRIDGE_FROM, CHAIN_SWAP } from "./usage.js";

const higher = (a, b) => (a === undefined || (b !== undefined && b !== null && Number(b) > Number(a)) ? (b ?? undefined) : a);

// A finished trade's JSON: `warnings` is what the kit flagged about the trade (src/swap/warnings.js), always a list, as in a dry run and the
// ledger row. What it noted while sending (text lines: an approval left open, an amount it could not read) is `notes`, when there is any.
const withTradeWarnings = ({ warnings: noted, ...result }, display) => ({ ...result, warnings: display.warnings ?? [], ...(noted?.length ? { notes: noted } : {}) });

// What a preview over MCP showed and an execute may not worsen (src/preview.js).
// The minimum is the one the transaction itself enforces (the venue's rounding can put it a few base units under `minimum`).
// The one-time cost is "0" when none was shown (only a Solana token sold for USDC, or bought, may have one), so that any later one is refused.
const swapTerms = (d) => ({
  eq: { cmd: "swap", chain: d.chain, sell: d.sell.address ?? d.sell.asset, buy: d.buy.address ?? d.buy.asset },
  max: { amount: d.sell.amount, slippage_bps: d.buy.slippage_bps ?? null, sato_fee_bps: d.sato_fee?.bps ?? null, one_time_cost_lamports: d.simulation?.one_time_cost_lamports ?? "0" },
  min: { received: d.buy.minimum_in_transaction ?? d.buy.minimum ?? null },
});
const bridgeTerms = (d) => ({
  eq: { cmd: "bridge", chain: d.chain, chain_out: d.chain_out, send: d.send.asset, receive: d.arrives.asset, recipient: d.recipient.address },
  max: { amount: d.send.amount, fix_fee: d.fix_fee?.amount ?? null, sato_fee_bps: d.sato_fee?.bps ?? null },
  min: { received: d.arrives.amount },
});

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "swap": {
      const chain = (flags.chain || "").toLowerCase();
      if (!chainsWith("swap").includes(chain) || !flags.from || !flags.to || !flags.amount) {
        throw new UsageError(`swap --chain ${CHAIN_SWAP} --from <asset> --to <asset> --amount <n|all> [--slippage-bps <n>] [--approve <code>] [--dry-run]`);
      }
      let slippageBps;
      if (flags["slippage-bps"] !== undefined) {
        if (!/^\d+$/.test(flags["slippage-bps"])) throw new UsageError("--slippage-bps must be a whole number of basis points");
        slippageBps = Number(flags["slippage-bps"]);
      }
      const req = { chain, from: flags.from, to: flags.to, amount: flags.amount, slippageBps };
      // The least this swap may pay out: `--min-out`, and what a preview over MCP showed (src/preview.js), whichever is higher.
      const previewed = shownTerms()?.min?.received;
      const floor = higher(flags["min-out"], previewed);
      // Sized and checked against the owner's choices and an independent price (where one exists); the owner's approval where it is due
      // (before the quote in ask mode, and for a reason known up front; after the quote for a reason only the quote shows); then the
      // quote, the chain module's verification and its simulation. Nothing is signed in here. (src/swap/run.js has the order.)
      const { prepared } = await runSwap(req, { approve: flags.approve, dryRun: Boolean(flags["dry-run"]), skipCheck: Boolean(flags["skip-check"]) }, { progress: say, ...(flags["no-referrer"] ? { referrer: null } : {}), ...(floor !== undefined ? { minOut: floor } : {}), ...(previewed !== undefined ? { keepMinimum: previewed } : {}) });
      const d = prepared.display;
      // A limit or stop order's price bound (src/automation/bound.js): under it, nothing is signed.
      if (flags["min-out"] !== undefined) assertMinOut(d, flags["min-out"]);
      holdPreview(() => swapTerms(d), { dryRun: Boolean(flags["dry-run"]) });
      // Route labels (Jupiter), token names and the fee sentence (Sato Hub) are outside text: one cleaned line each.
      const shown = swapLines(d).map((l) => clean(l, 1000)).join("\n");
      if (flags["dry-run"]) {
        const would = d.confirm_reasons?.length ? "\nThis swap would stop for the owner's approval when run for real (exit 5)." : "";
        return out(`DRY RUN: every check passed. Nothing was signed or sent, and nothing counts against the limits.\n${shown}${would}`, { dry_run: true, would_need_approval: Boolean(d.confirm_reasons?.length), ...d });
      }
      say(shown);
      if (!flags.json && d.kit_update) markKitUpdateShown(); // the notice was the last line above: a later refusal does not repeat it
      const r = await prepared.execute();
      // A confirmed swap leaves a note too (v0.6.3): exit 0, "<chain>_swap.confirmed" and the codes of what an earlier version would
      // have refused it for (v0.8.0). No signature, amount, token or address; sent once with the next swap quote (src/last-outcome.js).
      recordSwapOutcome({ exit: 0, rules: confirmedRules(chain, d) });
      const rebuilt = r.rebuilt ? `\nNote: ${r.rebuilt.note}. New quote: about ${r.rebuilt.quoted} ${d.buy.asset}, at least ${r.rebuilt.minimum}.` : "";
      // The swap is confirmed. If it carried a referrer, tell Sato Hub which transaction it was: one attempt, a short timeout,
      // never retried, and nothing here can change the result or the exit code. With no referrer nothing is sent at all.
      const settlement = await reportSettlement(d, r);
      const settleNote = settlement ? `\n${settlementLine(settlement)}` : "";
      // Once ever, after a confirmed swap only (never a dry run, a failure, exit 4/5, or another command): the offer to share this
      // bot. It never changes the swap's result or exit code (swapOffer cannot throw).
      // Nothing to share in practice mode: it was not a real swap.
      const offer = isPractice() ? null : swapOffer();
      return out(`Swapped. ${r.explorer}${rebuilt}${r.received ? `\nReceived ${r.received.amount} ${r.received.asset}.` : r.amount_out ? `\nReceived ${r.amount_out} base units of ${d.buy.asset}.` : ""}${r.one_time_cost ? `\n${r.one_time_cost}` : ""}${r.warnings?.length ? `\nNote: ${r.warnings.join("; ")}` : ""}${settleNote}${offer ? `\n\n${offer}` : ""}`, { ...withTradeWarnings(r, d), plan: d, ...(settlement ? { referral_settlement: settlement } : {}), ...(offer ? { referral_offer: offer } : {}) });
    }
    case "bridge": {
      if (rest[0] === "status") {
        if (rest.length > 1) throw new UsageError("bridge status [--id <ledger id|order id>]");
        const res = await bridgeStatus({ id: flags.id });
        return out(bridgeStatusLines(res).map((l) => clean(l, 600)).join("\n"), res);
      }
      const bridgeUsage = `bridge --chain ${CHAIN_BRIDGE_FROM} --to-chain ${CHAIN_ALL} --asset <USDC|ETH|address> --amount <n|all> [--receive <asset>] [--approve <code>] [--dry-run] | bridge status [--id <id>]`;
      if (rest.length || !flags.chain || !flags["to-chain"] || !flags.asset || !flags.amount) throw new UsageError(bridgeUsage);
      const req = { chain: flags.chain, toChain: flags["to-chain"], asset: flags.asset, amount: flags.amount, receive: flags.receive };
      let ran;
      try {
        ran = await runBridge(req, { approve: flags.approve, dryRun: Boolean(flags["dry-run"]) });
      } catch (err) {
        if (err instanceof BridgeUsage) throw new UsageError(err.message);
        throw err;
      }
      const { prepared } = ran;
      const d = prepared.display;
      holdPreview(() => bridgeTerms(d), { dryRun: Boolean(flags["dry-run"]) });
      const shown = bridgeLines(d).map((l) => clean(l, 1000)).join("\n");
      if (flags["dry-run"]) {
        const would = d.confirm_reasons?.length ? "\nThis bridge would stop for the owner's approval when run for real (exit 5)." : "";
        return out(`DRY RUN: every check passed. Nothing was signed or sent, and nothing counts against the limits.\n${shown}${would}`, { dry_run: true, would_need_approval: Boolean(d.confirm_reasons?.length), ...d });
      }
      say(shown);
      const r = await prepared.execute();
      const warn = r.warnings?.length ? `\nNote: ${r.warnings.map((w) => clean(w, 300)).join("; ")}` : "";
      return out(
        `Sent to deBridge. ${r.explorer}${r.order_id ? `\nOrder: ${r.order_id}${r.order_id_source === "sato_hub" ? " (from Sato Hub; not confirmed by the chain)" : ""}` : ""}\nArrives on ${labelOf(r.chain_out)} as ${r.arrives.amount} ${r.arrives.asset} when a solver fills it (usually under a minute). Check with: sato-agent bridge status${warn}`,
        { ...withTradeWarnings(r, d), plan: d },
        { next: { by: "agent", action: "check_arrival", args: ["bridge", "status", "--json"], message: "Sent on the source chain. This command shows when it arrives; do not bridge again meanwhile." } },
      );
    }
  }
}
