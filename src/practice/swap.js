// A swap in practice mode (docs/practice.md). No venue and no Sato Hub are asked: the price is a fixed practice price, said so.
// Everything that holds a real swap holds this one: the limits and the reservation, an exact approval, and the signer's own
// check of what each transaction does (`evm_approve_exact`, `evm_swap`). The transactions go to the simulated network only.

import { encodeFunctionData, erc20Abi, parseUnits, zeroAddress } from "viem";
import { clients, revertFailed, sendFailed, signAndSend } from "../base.js";
import { NATIVE_PLACEHOLDER, evmChain, explorerTx } from "../chains.js";
import { unitsToText } from "../amount.js";
import { Refused } from "../errors.js";
import { requestIdFor } from "../jobs.js";
import { record, reserve } from "../ledger.js";
import { loadPolicy } from "../policy.js";
import { KYBER_ROUTER_ABI } from "../swap/kyber-abi.js";
import { practiceQuote } from "./chain.js";

const refuse = (rule, message) => new Refused([{ rule, limit: null, observed: null, message }]);
const lc = (s) => String(s).toLowerCase();

export function preparePracticeSwap(sized) {
  const { chain, fromAsset, toAsset } = sized;
  if (chain === "solana") throw refuse("practice_not_available", "a Solana swap is not available in practice mode (its route comes from Jupiter, which is not simulated). Sends on Solana and swaps on the EVM chains are. Nothing was sent.");
  if (sized.longTail) throw refuse("practice_not_available", "practice mode swaps the chain's coin, stablecoins and wrapped BTC only: any other token is not simulated. Nothing was sent.");
  const spec = evmChain(chain);
  const router = spec.kyber.router;
  const native = lc(fromAsset.id) === lc(NATIVE_PLACEHOLDER) || fromAsset.arg?.native === true;
  const srcToken = native ? NATIVE_PLACEHOLDER : fromAsset.id;
  const dstToken = toAsset.arg?.native === true ? NATIVE_PLACEHOLDER : toAsset.id;
  const units = parseUnits(sized.amount, fromAsset.decimals);
  const out = practiceQuote(chain, srcToken, dstToken, units);
  const minOut = (out * BigInt(10_000 - sized.slippageBps)) / 10_000n;
  const usd = sized.usd;
  const amountOf = (n, asset) => unitsToText(n, asset.decimals);

  const display = {
    chain,
    venue: "practice",
    sell: { asset: sized.from, amount: sized.amount },
    buy: { asset: sized.to, quoted: amountOf(out, toAsset), minimum: amountOf(minOut, toAsset), slippage_bps: sized.slippageBps },
    slippage: sized.slippage,
    usd_held_to_limits: usd,
    usd_basis: sized.usdBasis,
    sato_fee: { bps: 0, tier: "practice", percent: "0%", disclosure: "Practice mode: no fee is taken, nothing is real.", route_id: null, receipt_url: null, side: "in", asset: null },
    simulation: { network: "practice" },
    oracle: null,
    confirm_reasons: sized.confirm ?? [],
    notes: ["PRACTICE QUOTE: a fixed practice price, not a market quote. No venue and no Sato Hub were asked, and a real swap pays Sato Hub's fee on top.", ...sized.notes],
    resolved_from_link: sized.resolvedFromLink,
  };

  async function execute() {
    const c = clients(undefined, chain);
    const owner = c.account.address;
    const entry = await reserve(loadPolicy(), {
      kind: "swap",
      chain,
      ...(usd > 0 ? { usd } : { usd: null, unpriced: true }), // no price is "not known", as on a real swap (src/swap/evm.js), never $0
      to: router,
      venue: "practice",
      asset_in: sized.from,
      asset_out: sized.to,
      amount_in: sized.amount,
      amount_in_units: units.toString(),
      min_out: amountOf(minOut, toAsset),
      min_out_units: minOut.toString(),
      slippage_bps: sized.slippageBps,
      token_in: srcToken,
      token_out: dstToken,
      practice: true,
      ...(sized.warnings?.length ? { warnings: sized.warnings } : {}),
    });
    const send = async (tx, step, purpose, expect) => {
      let receipt;
      try {
        receipt = await signAndSend(c, tx, (hash, at) => record({ id: entry.id, status: step === "approve" ? "approval_signed" : "signed", step, tx: hash, ...at }), { chain, requestId: requestIdFor(entry, step), purpose, expect });
      } catch (err) {
        receipt = await sendFailed(entry, err, c);
      }
      if (receipt.status !== "success") receipt = await revertFailed(entry, receipt, c, { chain });
      return receipt;
    };
    let approveTx = null;
    if (!native) {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, units] });
      approveTx = (await send({ to: srcToken, data }, "approve", "evm_approve_exact", { asset: srcToken, spender: router, amountUnits: units })).transactionHash;
    }
    const desc = { srcToken, dstToken, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: owner, amount: units, minReturnAmount: minOut, flags: 0n, permit: "0x" };
    const data = encodeFunctionData({ abi: KYBER_ROUTER_ABI, functionName: "swap", args: [{ callTarget: zeroAddress, approveTarget: zeroAddress, targetData: "0x", desc, clientData: "0x" }] });
    const receipt = await send({ to: router, data, value: native ? units : 0n }, "swap", "evm_swap", { asset: native ? "native" : srcToken, amountUnits: units, recipient: router, outputAsset: dstToken });
    const received = amountOf(out, toAsset);
    record({ id: entry.id, status: "confirmed", tx: receipt.transactionHash, received });
    return {
      tx: receipt.transactionHash,
      explorer: explorerTx(chain, receipt.transactionHash),
      ...(approveTx ? { approve_tx: approveTx } : {}),
      received: { asset: sized.to, amount: received },
    };
  }

  return { sized, confirm: sized.confirm ?? [], display, execute };
}
