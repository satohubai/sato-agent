// The commands that show what this agent has and what it did, and look up what became of an unfinished spend.

import { erc20Abi } from "viem";
import { roundUsd } from "../amount.js";
import { actionsOf, standingAllowances } from "../overview/ledger.js";
import * as baseChain from "../base.js";
import { bridgeRowText } from "../bridge/run.js";
import { DEFAULT_EVM_CHAIN, evmChain, evmChainKeys, explorerAddress, getChain, isEvm, labelOf, stablesOf } from "../chains.js";
import { PlainError, UsageError } from "../errors.js";
import { REFERRAL_SHARE_PERCENT } from "../facts.js";
import { inspect, PAUSE_ENDED, pauseCauseText, UNPAUSE_HINT } from "../integrity.js";
import { actions, read, spentLast24h, VALUE_KINDS, withoutDigests, withoutRequestData } from "../ledger.js";
import { allowedChains, loadPolicy, pendingRaises, purchasesAsk } from "../policy.js";
import { findAtSigner, reconcile, RECONCILE_NEXT, reconcileLines, reconcileNext, releaseAtSigner, signerPending, unfinishedLine, unfinishedSummary } from "../reconcile.js";
import { createAuthority } from "../authority/index.js";
import { x402Facts, x402FactsText } from "../x402-unfinished.js";
import { ownReferral } from "../referral-names.js";
import { isReferralName, referrer as savedReferrer, shipToStatus } from "../settings.js";
import * as solana from "../solana.js";
import { stopLine, stopShown } from "../stop.js";
import { describeStore } from "../keystore/index.js";
import { describeTradingKeys, tradingKeyLine } from "../perps/agent-key.js";
import { paths, readJson } from "../store.js";
import { clean } from "../text.js";
import { VERSION } from "../version.js";
import { addresses, addressFor, walletExists } from "../wallet.js";
import { flags, kindLabel, out, untilText, usdText } from "./io.js";
import { pendingLines, policyText, trustedPauseEnds } from "./policy-text.js";
import { describeSigners } from "../signers/sign.js";
import { signerLines } from "../signer-lines.js";

const RELEASE_NOTE = "Releasing does not prove the request was not signed. Nothing is cancelled at the signer: if it still approves the request and can send it, the money can move. Decline it there first.";

/** `sign release`: the owner stops counting one request stuck at an outside signer, in every approval mode. */
async function releaseSigner(given) {
  const p = findAtSigner(given);
  if (!p) throw new PlainError(`no single request waiting on an outside signer has the id ${clean(given, 110)} (give at least 8 characters). See \`sato-agent sign pending\`.`);
  const c = (v) => clean(String(v ?? ""), 200);
  const { authorizeOwner } = await import("./sign.js");
  await authorizeOwner({ cmd: "sign release", id: p.id, chain: p.chain, usd: p.usd, signer: p.signer, state: p.state, ref: p.ref }, [`Stop counting ${c(p.kind)} ${c(p.id)} of ${usdText(p)} on ${c(p.chain)}, asked of the ${c(p.signer)} signer${p.ref ? ` (reference ${c(p.ref)})` : ""}.`, RELEASE_NOTE]);
  const done = releaseAtSigner(p.id);
  // Where the spending authority holds the same spend, the owner's release clears that hold too.
  const authority = createAuthority();
  let cleared = false;
  if (authority.state().imported) for (const job_id of [done.job_id, `ledger:${done.id}`]) if (job_id && !cleared) cleared = authority.clearHold(job_id, { by: "owner", note: "released by the owner with `sato-agent sign release`; not proof it was not signed" }).ok === true;
  return out(`Released ${done.id}: it no longer counts against the limits.\n${RELEASE_NOTE}`, { released: done.id, job_id: done.job_id, signer: p.signer, ref: p.ref, authority_hold_cleared: cleared, note: RELEASE_NOTE });
}

/** Each standing approval read again on its chain: one that reads 0 was removed and is left out; one not read stays, as recorded. */
async function stillStanding(list) {
  const rows = await Promise.all(
    list.map(async (a) => {
      try {
        const units = await baseChain.reader(a.chain).pub.readContract({ address: a.token, abi: erc20Abi, functionName: "allowance", args: [a.held_by, a.spender] });
        return units === 0n ? null : { ...a, amount_units: units.toString(), source: `allowance read on ${labelOf(a.chain)}` };
      } catch {
        return { ...a, source: "from ledger, not re-read" };
      }
    }),
  );
  return rows.filter(Boolean);
}

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "address": {
      const a = addresses();
      const chains = allowedChains(loadPolicy({ unverified: true }));
      const shown = Object.fromEntries(chains.map((c) => [c, addressFor(c, a)]));
      return out(chains.map((c) => `${`${labelOf(c)}:`.padEnd(7)} ${addressFor(c, a)}`).join("\n"), shown);
    }
    case "balance": {
      const a = addresses();
      const chains = allowedChains(loadPolicy({ unverified: true }));
      // Read in parallel, kept in the owner's chain order (not the order the answers come back in), so the JSON never shuffles.
      const res = Object.fromEntries(
        await Promise.all(
          chains.map(async (c) => {
            try {
              return [c, isEvm(c) ? await baseChain.balances(addressFor(c, a), c) : await solana.balances(a.solana)];
            } catch (err) {
              return [c, { address: addressFor(c, a), error: err.message }];
            }
          }),
        ),
      );
      const line = (c) => {
        const r = res[c];
        // Every stablecoin the chain holds, then its gas coin: "12 USDC, 0.01 ETH".
        const gas = getChain(c).native.symbol;
        const held = [...stablesOf(c).map(([s]) => `${r[s.toLowerCase()]} ${s}`), `${r[gas.toLowerCase()]} ${gas}`].join(", ");
        return `${labelOf(c).padEnd(6)}  ${r.error ? `${r.address}: unavailable (${r.error})` : `${r.address}: ${held}`}`;
      };
      return out(chains.map(line).join("\n"), res);
    }
    case "history": {
      const windows = { "24h": 864e5, "7d": 7 * 864e5, "30d": 30 * 864e5, all: Infinity };
      const since = flags.since ?? "all";
      if (!(since in windows)) throw new UsageError("--since must be one of: 24h, 7d, 30d, all");
      const cutoff = Date.now() - windows[since];
      const ledger = read();
      const list = actions(ledger).filter((a) => Date.parse(a.first_ts) >= cutoff).map((a) => (a.kind === "x402" ? { ...a, ...x402Facts(a) } : a));
      const line = (a) =>
        `${a.first_ts}  ${kindLabel(a).padEnd(8)} ${String(a.status).padEnd(16)} ${(a.chain ?? "").padEnd(6)} ${a.kind === "register" || a.kind === "register_uri" || a.kind === "set_agent_wallet" ? `agent ${a.agent_id}` : usdText(a)} ${a.kind === "bridge" ? bridgeRowText(a) : a.to ?? a.url ?? ""}${a.explorer ? `\n    ${a.explorer}` : ""}${a.kind === "x402" ? `\n    ${x402FactsText(a)}` : ""}`;
      // Pauses and their early ends are not spends, but they decide when spending could happen: listed in time order with the actions.
      const ends = new Set(trustedPauseEnds(ledger.rows));
      const pauses = ledger.rows.filter((e) => ((e.kind === "integrity" || e.kind === "wallet") && typeof e.paused_until === "string") || ends.has(e)).filter((e) => Date.parse(e.ts) >= cutoff);
      const c = (v, max = 60) => clean(String(v ?? ""), max);
      const pauseLine = (e) =>
        e.status === PAUSE_ENDED
          ? `${c(e.ts, 40)}  unpause  ${PAUSE_ENDED.padEnd(16)} ended the pause until ${c(e.ended_pause_until, 40)} early, with the owner's approval${e.approved_with ? ` (code ${c(e.approved_with, 20)})` : ""}`
          : `${c(e.ts, 40)}  pause    ${c(e.status, 16).padEnd(16)} spending paused until ${c(e.paused_until, 40)}`;
      const stops = ledger.rows.filter((e) => e.kind === "stop" && Date.parse(e.ts) >= cutoff);
      const stopRow = (e) =>
        e.status === "resumed"
          ? `${c(e.ts, 40)}  resume   ${c(e.status, 16).padEnd(16)} ended the stop, with the owner's approval${e.approved_with ? ` (code ${c(e.approved_with, 20)})` : ""}`
          : `${c(e.ts, 40)}  stop     ${c(e.status, 16).padEnd(16)} nothing new was signed or sent from here on`;
      const rows = [...list.map((a) => ({ ts: a.first_ts, text: line(a) })), ...pauses.map((e) => ({ ts: e.ts, text: pauseLine(e) })), ...stops.map((e) => ({ ts: e.ts, text: stopRow(e) }))].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
      return out(rows.map((r) => r.text).join("\n") || "(no actions yet)", { since, actions: list, pauses, stops });
    }
    case "proof": {
      // A card the owner can post: everything on it links to the chain, so anyone can check it.
      const a = addresses();
      const chains = allowedChains(loadPolicy({ unverified: true }));
      const list = actions();
      const onchain = list.filter((x) => x.explorer && ["confirmed", "registered", "filled"].includes(x.status));
      const agentRow = [...list].reverse().find((x) => x.kind === "register" && x.agent_id);
      const agentId = agentRow?.agent_id ?? null;
      const registered = evmChain(isEvm(agentRow?.chain) ? agentRow.chain : DEFAULT_EVM_CHAIN);
      const spent = onchain.filter((x) => VALUE_KINDS.includes(x.kind)).reduce((s, x) => s + (Number(x.usd) || 0), 0);
      const card = [
        "Sato Agent: proof of activity",
        `generated ${new Date().toISOString()} by sato-agent ${VERSION}`,
        "",
        ...chains.map((c) => `${`${labelOf(c)} wallet:`.padEnd(14)} ${addressFor(c, a)}  ${explorerAddress(c, addressFor(c, a))}`),
        agentId ? `ERC-8004 agent: ${agentId} on ${registered.label} (registry ${registered.erc8004Registry})` : "ERC-8004 agent: not registered",
        `confirmed onchain actions: ${onchain.length} · value moved (sends, payments, swaps and purchases, in USD): $${roundUsd(spent)}`,
        "",
        ...onchain.slice(-15).map((x) => `${x.first_ts.slice(0, 16).replace("T", " ")}Z  ${kindLabel(x)}  ${x.kind.startsWith("register") || x.kind === "set_agent_wallet" ? `agent ${x.agent_id}` : usdText(x)}  ${x.explorer}`),
        "",
        "Every line links to the chain. Check it yourself. Built with Sato Hub: https://github.com/satohubai/sato-agent",
      ].join("\n");
      return out(card, { addresses: Object.fromEntries(chains.map((c) => [c, addressFor(c, a)])), agent_id: agentId, confirmed_actions: onchain, usdc_moved: roundUsd(spent) });
    }
    case "status": {
      const stopped = stopShown();
      const seal = inspect(); // first: an older folder is sealed (and its policy queued) by the first read
      const p = loadPolicy({ unverified: true }); // shown even when frozen (the FROZEN line says why)
      const ledger = read();
      const spent = spentLast24h(Date.now(), ledger);
      const unfinished = unfinishedSummary(ledger);
      let wallet = null;
      let keyStore = null;
      try {
        wallet = walletExists() ? addresses() : null;
        if (wallet) keyStore = describeStore(readJson(paths.wallet()), { check: false }).key_store;
      } catch {
        wallet = null; // an unreadable wallet file shows as a problem below
      }
      const tradingKeys = describeTradingKeys({ check: false });
      const walletRows = ledger.rows.filter((e) => e.kind === "wallet");
      const backups = walletRows.filter((e) => e.status === "backup_shown");
      const written = walletRows.filter((e) => e.status === "backup_written");
      const times = (rows, how) => (rows.length ? `${how} ${rows.length} time${rows.length === 1 ? "" : "s"}, last ${clean(rows.at(-1).ts, 40)}` : null);
      const backupLine = [times(backups, "shown"), times(written, "written to a file")].filter(Boolean).join("; ");
      const restoredRow = [...walletRows].reverse().find((e) => e.status === "restored");
      const approvalsUsed = ledger.rows.filter((e) => e.kind === "approval" && e.status === "used").slice(-5);
      const pauseEnded = trustedPauseEnds(ledger.rows).at(-1) ?? null;
      // One row per spend (its lines share an id), latest status wins.
      const spends = new Map();
      for (const e of ledger.rows) {
        if (!VALUE_KINDS.includes(e.kind) && !(e.id && spends.has(e.id))) continue;
        const prev = spends.get(e.id) ?? {};
        spends.set(e.id, { ...prev, ...Object.fromEntries(Object.entries(e).filter(([, v]) => v !== null && v !== undefined)) });
      }
      const recent = [...spends.values()].slice(-10).map((e) => (e.kind === "x402" ? { ...withoutDigests(e), ...x402Facts(e) } : e));
      const changes = ledger.rows.filter((e) => e.kind === "policy").slice(-5);
      const signers = await describeSigners({ evm: wallet?.base, svm: wallet?.solana, keyStore, status: "ready" });
      const checks = ledger.rows.filter((e) => e.kind === "check").slice(-5).map(withoutRequestData);
      // Ledger fields can hold server text (a payee, a receipt id, a reason): printed cleaned, one line each.
      const c = (v, max = 120) => (v === null || v === undefined ? "" : clean(v, max));
      const fmt = (e) => `  ${c(e.ts, 40)} ${c(e.status, 40)} ${c(kindLabel(e), 30)} ${c(e.chain, 20)} ${usdText(e)} ${e.kind === "bridge" ? c(bridgeRowText(e), 300) : c(e.to)} ${c(e.tx)}`.trimEnd() + (e.kind === "x402" ? `\n      ${x402FactsText(e)}` : "");
      return out(
        [
          wallet ? `wallet:          ${wallet.base} (${evmChainKeys().map(labelOf).join(", ")}) · Solana ${wallet.solana}${restoredRow ? ` (restored from a backup ${c(restoredRow.ts, 40)})` : ""}` : "wallet:          none here",
          keyStore ? `private keys:    ${keyStore === "keychain" ? "in the operating system's keychain (preview)" : "in wallet.json in the agent folder"} (key_store: ${keyStore})` : null,
          ...(tradingKeys ?? []).map((k) => `trading key:     ${tradingKeyLine(k)}`),
          ...signerLines(signers),
          stopped ? `⛔ STOPPED: ${stopLine(stopped)}` : null,
          ...seal.problems.map((x) => `⛔ FROZEN (${x.rule}): ${x.message}`),
          seal.paused ? `⏸ spending paused until ${seal.paused_until} (${untilText(seal.paused_until)}), after ${pauseCauseText(seal.pause_cause)}. ${UNPAUSE_HINT}` : null,
          pauseEnded ? `pause ended early: ${c(pauseEnded.ts, 40)}, with the owner's approval${pauseEnded.approved_with ? ` (code ${c(pauseEnded.approved_with, 20)})` : ""}; it was until ${c(pauseEnded.ended_pause_until, 40)}, after ${pauseCauseText(pauseEnded.cause)}` : null,
          ...pendingLines(p),
          p ? policyText(p) : "choices: NOT SET",
          // Only when one is set: an agent with no address says nothing about Amazon (it is off until Sato Hub turns it on).
          shipToStatus() === "set" ? "shipping address: set (for Amazon orders; `settings show` prints it)" : null,
          // Only when one is set: the public payout address of whoever shared this kit (30% of Sato Hub's swap fee, weekly in USDC).
          savedReferrer() ? `referral ${isReferralName(savedReferrer()) ? "name" : "address"}: ${savedReferrer()} (${REFERRAL_SHARE_PERCENT}% of Sato Hub's swap fee goes to it; it does not change what you pay)` : null,
          ownReferral().name ? `own referral name: ${ownReferral().name} (\`referral show\`)` : null,
          `spent in the last 24 hours: $${roundUsd(spent.usd)}`,
          unfinishedLine(unfinished),
          spent.unreadable.length ? `⚠ ledger lines ${spent.unreadable.join(", ")} are unreadable; spending is stopped until the owner looks` : null,
          `changes (latest 5):\n${changes.map((e) => `  ${c(e.ts, 40)} ${c(e.status, 40)}${e.raises?.length ? ` (${c(e.raises.join("; "), 300)})` : ""}${Array.isArray(e.queued) && e.queued.length ? ` · queued, in effect from ${c(e.queued.map((q) => q.effective_at).join(", "), 200)}` : ""}${Array.isArray(e.cancelled) ? ` (${c(e.cancelled.map((q) => q.change).join("; "), 300)})` : ""}${Array.isArray(e.applied) ? ` (in force at once when the pause ended: ${c(e.applied.map((q) => q.change).join("; "), 300)})` : ""}`).join("\n") || "  (none)"}`,
          `backup:          ${backupLine || "never shown (`backup` explains it; offer it to the owner once)"}`,
          approvalsUsed.length ? `approvals used (latest 5):\n${approvalsUsed.map((e) => `  ${c(e.ts, 40)} code ${c(e.code, 20)}${Number.isFinite(e.after_s) ? `, ${e.after_s} s after it was asked` : ""}`).join("\n")}` : null,
          checks.length ? `checks skipped or unavailable (latest 5):\n${checks.map((e) => `  ${c(e.ts, 40)} ${c(e.status, 40)} ${c(e.intent?.cmd, 20)}`).join("\n")}` : null,
          `recent spends:\n${recent.map(fmt).join("\n") || "  (none)"}`,
        ].filter(Boolean).join("\n"),
        {
          policy: p,
          purchases: purchasesAsk(p) ? "ask" : "auto",
          shipping_address: shipToStatus(),
          referrer: savedReferrer(),
          spent_24h_usd: roundUsd(spent.usd),
          unfinished,
          unreadable_lines: spent.unreadable,
          wallet,
          evm_address: wallet?.base ?? null,
          solana_address: wallet?.solana ?? null,
          key_store: keyStore,
          trading_keys: tradingKeys,
          signers,
          stopped,
          frozen: seal.problems,
          paused_until: seal.paused ? seal.paused_until : null,
          pause_cause: seal.paused ? seal.pause_cause : null,
          pause_ended: pauseEnded,
          pending: pendingRaises(p),
          backups: { count: backups.length, last: backups.at(-1)?.ts ?? null, files: { count: written.length, last: written.at(-1)?.ts ?? null } },
          approvals_used: approvalsUsed,
          changes,
          checks,
          recent,
        },
        unfinished.run ? { next: RECONCILE_NEXT } : undefined,
      );
    }
    case "reconcile": {
      if (rest.length) throw new UsageError("reconcile");
      const res = await reconcile();
      return out(reconcileLines(res).join("\n"), res, { next: reconcileNext(res) });
    }
    case "sign": {
      if (rest[0] === "release" && rest.length === 2) return releaseSigner(rest[1]);
      if (!(rest[0] === "pending" && rest.length === 1)) throw new UsageError("sign pending [--json] | sign release <id> [--approve <code>]");
      const pending = signerPending(read());
      const c = (v) => clean(String(v ?? ""), 200);
      const lines = pending.map((p) => `${c(p.id).slice(0, 8)}  ${c(p.kind)}  ${usdText(p)}  ${c(p.chain)}  ${c(p.signer)}: ${p.state === "awaiting_approval" ? "waiting for approval" : "outcome not known"}${p.ref ? ` (reference ${c(p.ref)})` : ""}`);
      // Approvals the kit could not take back: only the wallet that signed them can.
      const open = await stillStanding(standingAllowances(actionsOf(read().rows)));
      const openLines = open.map((a) => `Open approval: ${a.amount_units === null ? "an unknown amount" : `${c(a.amount_units)} units`} of ${c(a.symbol ?? "a token")} (${c(a.token)}) to ${c(a.spender)} on ${c(a.chain)} (${a.source}). ${a.how_to_remove}`);
      const shown = { pending, ...(open.length ? { open_allowances: open } : {}) };
      if (!pending.length && !open.length) return out("Nothing is waiting on an outside signer.", shown);
      if (!pending.length) {
        const message = "The kit could not set these approvals back to 0. The owner removes each one from the wallet that signed it.";
        return out(["Nothing is waiting on an outside signer.", ...openLines, message].join("\n"), shown, { next: { by: "owner", action: "remove_approval", args: null, message } });
      }
      const message = "The owner approves or declines each one in its signer. Each stays counted until the signer's answer is recorded. Do not send any of them again. If one is stuck, `sign release <id>` stops counting it, with the owner's approval.";
      return out([...lines, ...openLines, message].join("\n"), shown, { next: { by: "owner", action: "resolve_at_signer", args: null, message } });
    }
  }
}
