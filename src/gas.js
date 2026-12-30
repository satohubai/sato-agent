// What an EVM transaction's network fee can come to, in USD, and the owner's optional cap on it (policy `max_gas_usd_per_tx`).
//
// Gas is NOT part of the per-transaction or rolling 24-hour USD limits: those count what is sent or swapped, nothing else. This cap is
// the only limit on gas, it is off unless the owner sets it, and it can only tighten.
//
// The figure is gas limit x maximum fee per gas, at Chainlink's price of the chain's coin (a practice price in practice mode). It is the
// most the execution can cost, not what will be charged. On Base and Optimism a fee for posting data to Ethereum (the L1 data fee) is
// charged on top: it is read from the chain's GasPriceOracle for the unsigned transaction and added. That part is what the oracle quotes
// now, not a ceiling. Arbitrum's gas already includes its L1 part (eth_estimateGas). Unknown is never 0: with no price or an unread
// L1 data fee, the total is null, and a set cap refuses.

import { formatUnits, parseAbi, serializeTransaction } from "viem";
import { evmChain } from "./chains.js";
import { Refused } from "./errors.js";
import { limitHelp, loadPolicy } from "./policy.js";
import { oraclePrice } from "./price.js";

const refuse = (rule, message, limit, observed = null) => new Refused([{ rule, limit, observed, message }]);
/** Cents and fractions of a cent, rounded up: a figure shown or compared is never under the one it stands for. */
const usdUp = (n) => Math.ceil(n * 10_000 - 1e-7) / 10_000;

/** The owner's cap in USD, or null when none is set. */
export const gasCap = (policy) => (typeof policy?.max_gas_usd_per_tx === "number" ? policy.max_gas_usd_per_tx : null);

const L1_ORACLE_ABI = parseAbi(["function getL1Fee(bytes) view returns (uint256)"]);

/**
 * The L1 data fee (wei) the chain's GasPriceOracle quotes for this transaction, serialized unsigned (the oracle allows for the
 * signature itself). null when it cannot be read. Only for a chain whose table entry names an oracle (Base, Optimism).
 */
async function l1DataFee({ chain, gas, maxFeePerGas, tx, c }) {
  const spec = evmChain(chain);
  try {
    const call = { chainId: spec.chainId, nonce: Number(tx.nonce ?? 1), to: tx.to, data: tx.data ?? "0x", value: BigInt(tx.value ?? 0), gas };
    const tip = tx.maxPriorityFeePerGas ?? maxFeePerGas;
    const serialized = serializeTransaction(
      tx.gasPrice !== undefined && tx.maxFeePerGas === undefined
        ? { ...call, type: "legacy", gasPrice: tx.gasPrice }
        : { ...call, type: "eip1559", maxFeePerGas, maxPriorityFeePerGas: tip > maxFeePerGas ? maxFeePerGas : tip, ...(tx.accessList ? { accessList: tx.accessList } : {}) },
    );
    const fee = await c.pub.readContract({ address: spec.l1FeeOracle, abi: L1_ORACLE_ABI, functionName: "getL1Fee", args: [serialized] });
    return typeof fee === "bigint" && fee >= 0n ? fee : null;
  } catch {
    return null;
  }
}

/**
 * { native, symbol, usd } for `gas` at `maxFeePerGas` on an EVM chain. `native` and `usd` are null when they cannot be worked out.
 * On a chain with an L1 data fee (Base, Optimism) they are the total, and three more fields say the parts: `execution_native`,
 * `execution_usd` and `l1_data_fee` (in the chain's coin; null when it was not read, and then the total is null too).
 * `tx` is the transaction the L1 fee is quoted for ({ to, data, value, ... }); without it that fee is not read.
 * deps.oraclePrice for tests; `price` is a price of the chain's coin the caller already read.
 */
export async function gasEstimate({ chain, gas, maxFeePerGas, c, price, tx }, deps = {}) {
  const spec = evmChain(chain);
  const symbol = spec.native.symbol;
  const rollup = Boolean(spec.l1FeeOracle);
  if (typeof gas !== "bigint" || typeof maxFeePerGas !== "bigint" || gas <= 0n || maxFeePerGas <= 0n) {
    return { native: null, symbol, usd: null, ...(rollup ? { execution_native: null, execution_usd: null, l1_data_fee: null } : {}) };
  }
  const execution = gas * maxFeePerGas;
  const l1 = rollup && tx ? await l1DataFee({ chain, gas, maxFeePerGas, tx, c }) : null;
  let coin = null;
  try {
    const p = price ?? (await (deps.oraclePrice ?? oraclePrice)(spec.native.oracle, { publicClient: c.pub, chain }));
    if (Number.isFinite(p?.usd) && p.usd > 0) coin = p.usd;
  } catch {
    // no price: unknown
  }
  const amount = (wei) => formatUnits(wei, spec.native.decimals);
  const dollars = (wei) => (coin === null ? null : usdUp(Number(amount(wei)) * coin));
  if (!rollup) return { native: amount(execution), symbol, usd: dollars(execution) };
  return {
    native: l1 === null ? null : amount(execution + l1),
    symbol,
    usd: l1 === null ? null : dollars(execution + l1),
    execution_native: amount(execution),
    execution_usd: dollars(execution),
    l1_data_fee: l1 === null ? null : amount(l1),
  };
}

const usdWords = (usd) => (usd === null ? "USD value unknown (no price)" : `about $${usd}`);

/** The line a dry run prints. */
export function gasLine(estimate, chain) {
  const where = evmChain(chain).label;
  const uncounted = "It is not counted in your USD limits.";
  if (estimate?.l1_data_fee === null && estimate.execution_native !== null) {
    return `Network fee on ${where}: at most ${estimate.execution_native} ${estimate.symbol} for execution, ${usdWords(estimate.execution_usd)}. The L1 data fee was not read, so the total is unknown. ${uncounted}`;
  }
  if (!estimate || estimate.native === null) return `Network fee on ${where}: unknown.`;
  const l1 = typeof estimate.l1_data_fee === "string" ? `, with the L1 data fee (${estimate.l1_data_fee} ${estimate.symbol}) as quoted now` : "";
  return `Network fee on ${where}: at most ${estimate.native} ${estimate.symbol}, ${usdWords(estimate.usd)}${l1}. ${uncounted}`;
}

/** Throw when the owner set a cap and `estimate` is over it, or cannot be told. No cap, no refusal. */
export function assertEstimateUnderCap(estimate, chain, policy = loadPolicy()) {
  const cap = gasCap(policy);
  if (cap === null) return;
  const where = evmChain(chain).label;
  if (estimate?.l1_data_fee === null && estimate.execution_native !== null) {
    throw refuse("max_gas_usd_per_tx", `your limits cap one transaction's network fee at $${cap}, and the L1 data fee on ${where} could not be read from the chain, so the total could not be checked against it; nothing was signed. Try again in a moment. ${limitHelp("max_gas_usd_per_tx")}`, cap);
  }
  if (estimate?.usd === null || estimate?.usd === undefined) {
    throw refuse("max_gas_usd_per_tx", `your limits cap one transaction's network fee at $${cap}, and what this one can cost on ${where} could not be worked out in USD; nothing was signed. Try again in a moment. ${limitHelp("max_gas_usd_per_tx")}`, cap);
  }
  if (estimate.usd > cap) {
    throw refuse("max_gas_usd_per_tx", `this transaction's network fee on ${where} can be about $${estimate.usd}, over your cap of $${cap} per transaction; nothing was signed. Try when fees are lower. ${limitHelp("max_gas_usd_per_tx")}`, cap, estimate.usd);
  }
}

/**
 * The check at the signing step, for every EVM transaction the kit prepares. Reads a price only when a cap is set. The cleanup that
 * sets this job's own allowance back to 0 (request `<job>:reset`) is never held by it: refusing that would leave an allowance
 * standing. The approval of 0 sent before a new approval (`<job>:zero`) is an ordinary step and is held by it.
 */
export async function assertPreparedUnderCap({ chain, prepared, c, purpose, expect, requestId }, deps = {}) {
  const policy = deps.policy ?? loadPolicy();
  if (gasCap(policy) === null) return;
  if (purpose === "evm_approve_exact" && String(requestId).endsWith(":reset") && expect?.amountUnits !== undefined && BigInt(expect.amountUnits) === 0n) return;
  const estimate = await gasEstimate({ chain, gas: prepared.gas, maxFeePerGas: prepared.maxFeePerGas ?? prepared.gasPrice, c, tx: prepared }, deps);
  assertEstimateUnderCap(estimate, chain, policy);
}
