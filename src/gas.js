// What an EVM transaction's network fee can come to, in USD, and the owner's optional cap on it (policy `max_gas_usd_per_tx`).
//
// Gas is NOT part of the per-transaction or rolling 24-hour USD limits: those count what is sent or swapped, nothing else. This cap is
// the only limit on gas, it is off unless the owner sets it, and it can only tighten.
//
// The figure is gas limit x maximum fee per gas, at Chainlink's price of the chain's coin (a practice price in practice mode). It is the
// most the execution can cost, not what will be charged. On Base and Optimism the fee for posting data to Ethereum is charged on top and
// is not in it (docs/chains.md). Unknown is never 0: with no price, the USD figure is null, and a set cap refuses.

import { formatUnits } from "viem";
import { evmChain } from "./chains.js";
import { Refused } from "./errors.js";
import { loadPolicy } from "./policy.js";
import { oraclePrice } from "./price.js";

const refuse = (rule, message, limit, observed = null) => new Refused([{ rule, limit, observed, message }]);
/** Cents and fractions of a cent, rounded up: a figure shown or compared is never under the one it stands for. */
const usdUp = (n) => Math.ceil(n * 10_000 - 1e-7) / 10_000;

/** The owner's cap in USD, or null when none is set. */
export const gasCap = (policy) => (typeof policy?.max_gas_usd_per_tx === "number" ? policy.max_gas_usd_per_tx : null);

/**
 * { native, symbol, usd } for `gas` at `maxFeePerGas` on an EVM chain. `native` and `usd` are null when they cannot be worked out.
 * deps.oraclePrice for tests; `price` is a price of the chain's coin the caller already read.
 */
export async function gasEstimate({ chain, gas, maxFeePerGas, c, price }, deps = {}) {
  const spec = evmChain(chain);
  const symbol = spec.native.symbol;
  if (typeof gas !== "bigint" || typeof maxFeePerGas !== "bigint" || gas <= 0n || maxFeePerGas <= 0n) return { native: null, symbol, usd: null };
  const native = formatUnits(gas * maxFeePerGas, spec.native.decimals);
  let usd = null;
  try {
    const p = price ?? (await (deps.oraclePrice ?? oraclePrice)(spec.native.oracle, { publicClient: c.pub, chain }));
    if (Number.isFinite(p?.usd) && p.usd > 0) usd = usdUp(Number(native) * p.usd);
  } catch {
    // no price: unknown
  }
  return { native, symbol, usd };
}

/** The line a dry run prints. */
export function gasLine(estimate, chain) {
  const where = evmChain(chain).label;
  if (!estimate || estimate.native === null) return `Network fee on ${where}: unknown.`;
  const usd = estimate.usd === null ? "USD value unknown (no price)" : `about $${estimate.usd}`;
  return `Network fee on ${where}: at most ${estimate.native} ${estimate.symbol}, ${usd}. It is not counted in your USD limits.`;
}

/** Throw when the owner set a cap and `estimate` is over it, or cannot be told. No cap, no refusal. */
export function assertEstimateUnderCap(estimate, chain, policy = loadPolicy()) {
  const cap = gasCap(policy);
  if (cap === null) return;
  const where = evmChain(chain).label;
  if (estimate?.usd === null || estimate?.usd === undefined) {
    throw refuse("max_gas_usd_per_tx", `your limits cap one transaction's network fee at $${cap}, and what this one can cost on ${where} could not be worked out in USD; nothing was signed`, cap);
  }
  if (estimate.usd > cap) {
    throw refuse("max_gas_usd_per_tx", `this transaction's network fee on ${where} can be about $${estimate.usd}, over your cap of $${cap} per transaction; nothing was signed. Try when fees are lower, or the owner changes it with \`sato-agent policy set --max-gas-usd-per-tx\``, cap, estimate.usd);
  }
}

/**
 * The check at the signing step, for every EVM transaction the kit prepares. Reads a price only when a cap is set. Setting an
 * allowance back to 0 is never held by it: refusing that would leave an allowance standing.
 */
export async function assertPreparedUnderCap({ chain, prepared, c, purpose, expect }, deps = {}) {
  const policy = deps.policy ?? loadPolicy();
  if (gasCap(policy) === null) return;
  if (purpose === "evm_approve_exact" && expect?.amountUnits !== undefined && BigInt(expect.amountUnits) === 0n) return;
  const estimate = await gasEstimate({ chain, gas: prepared.gas, maxFeePerGas: prepared.maxFeePerGas ?? prepared.gasPrice, c }, deps);
  assertEstimateUnderCap(estimate, chain, policy);
}
