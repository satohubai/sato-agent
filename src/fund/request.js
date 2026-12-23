// A request to fund the agent: the sealed address, the exact asset and network, and a payment link (EIP-681 or Solana Pay).
// Nothing is bought, sent or signed, and no wallet file is opened.

import { stableUnits } from "../amount.js";
import { DEFAULT_EVM_CHAIN, chainKeys, getChain, isKnownChain, isSolana, orList } from "../chains.js";
import { PlainError, UsageError } from "../errors.js";
import { peekSeal } from "../integrity.js";
import { activeSealed, assertChoiceReadable } from "../wallet-choice.js";
import { read } from "../ledger.js";

export function eip681({ address, chainId, token = null, units = null }) {
  if (token) return `ethereum:${token}@${chainId}/transfer?address=${address}${units === null ? "" : `&uint256=${units}`}`;
  return `ethereum:${address}@${chainId}${units === null ? "" : `?value=${units}`}`;
}

/** Solana Pay: the amount is in whole units (SOL, or USDC), not the smallest one. */
export function solanaPay({ address, mint = null, amount = null }) {
  const params = [amount === null ? null : `amount=${amount}`, mint ? `spl-token=${mint}` : null].filter(Boolean);
  return `solana:${address}${params.length ? `?${params.join("&")}` : ""}`;
}

/** The addresses the folder's seal holds, checked against every wallet line of the ledger. */
function sealedAddresses() {
  const seal = peekSeal();
  if (!seal.wallet?.evm || !seal.wallet?.solana) throw new PlainError("no sealed wallet in this folder, so there is no address to fund. A new agent makes one with `sato-agent init`; an older folder runs `sato-agent status` once.");
  let rows = [];
  try {
    rows = read().rows;
  } catch {
    /* the seal's problems below say it */
  }
  const other = rows.find((r) => r?.kind === "wallet" && ((r.evm && r.evm.toLowerCase() !== seal.wallet.evm.toLowerCase()) || (r.solana && r.solana !== seal.wallet.solana)));
  if (other) throw new PlainError("this folder's seal and its ledger name different wallets. Do not send anything until the owner has looked: `sato-agent doctor`.");
  assertChoiceReadable(); // a changed wallet choice gives no receiving address, not the folder's own in its place
  return { wallet: activeSealed(seal.wallet), frozen: seal.problems.length > 0 };
}

export function fundRequest({ chain = DEFAULT_EVM_CHAIN, asset = "usdc", amount = null } = {}) {
  if (!isKnownChain(chain)) throw new UsageError(`--chain must be one of: ${orList(chainKeys())}`, "invalid_option_value");
  const want = String(asset).toLowerCase();
  if (want !== "usdc" && want !== "native") throw new UsageError("--asset takes usdc or native", "invalid_option_value");
  const c = getChain(chain);
  const token = want === "usdc" ? c.stables.USDC : null;
  const symbol = token ? token.symbol : c.native.symbol;
  const decimals = token ? token.decimals : c.native.decimals;
  let units = null;
  if (amount !== null && amount !== undefined) {
    try {
      units = stableUnits(amount, decimals, symbol);
    } catch (err) {
      throw new UsageError(err.message, "invalid_option_value");
    }
  }
  const { wallet, frozen } = sealedAddresses();
  const solana = isSolana(chain);
  const address = solana ? wallet.solana : wallet.evm;
  const contract = token ? (solana ? token.mint : token.address) : null;
  const human = units === null ? null : String(amount).replace(/^0+(?=\d)/, "");
  const uri = solana
    ? solanaPay({ address, mint: contract, amount: human })
    : eip681({ address, chainId: c.chainId, token: contract, units: units === null ? null : units.toString() });

  const warnings = [];
  if (!solana) warnings.push(`Send only on ${c.label}. This same address exists on other chains; what is sent on another chain does not arrive on ${c.label}.`);
  else warnings.push("Send only on Solana.");
  if (chain === "bnb" && token) warnings.push("On BNB Chain this is Binance-Peg USDC, not Circle's. The kit's usual stablecoin there is USDT.");
  if (token) warnings.push(`Gas on ${c.label} is paid in ${c.native.symbol}; send a little of it too (--asset native).`);
  if (frozen) warnings.push("Spending is frozen in this folder. Run `sato-agent doctor` before sending money in.");

  return {
    chain,
    network: c.label,
    ...(solana ? {} : { chain_id: c.chainId }),
    asset: want,
    symbol,
    [solana ? "mint" : "token_contract"]: contract,
    address,
    amount: human,
    uri,
    warnings,
  };
}
