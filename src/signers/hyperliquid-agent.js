// The two keys that sign on Hyperliquid, as src/perps/signer.js takes them: { address, signer }, where `signer` is an adapter.
//
//   the trading key   a Hyperliquid "agent" key the owner approves with `perps enable`. It is made here and stored exactly as before:
//                     src/perps/setup.js seals it in perps.json and hands the stored value back. Its adapter signs one purpose,
//                     `hyperliquid_action` (orders, cancels, leverage), and nothing else.
//   the main key      the wallet's own EVM key, for the two approvals, a revoke, and closes when there is no trading key.
//
// Neither counts a limit: the perps limits are applied where an order is planned (src/perps/run.js).

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { evmAccount } from "../wallet.js";
import { createLocalEvmAdapter } from "./local.js";

export const HYPERLIQUID_AGENT_ID = "hyperliquid-agent";

/** A new trading key: { privateKey, address }. */
export function newTradingKey() {
  const privateKey = generatePrivateKey();
  return { privateKey, address: privateKeyToAccount(privateKey).address };
}

// viem's message can quote the value it was given, so its error is never passed on.
const accountFor = (privateKey) => {
  try {
    return privateKeyToAccount(privateKey);
  } catch {
    return null;
  }
};

/** The address of a stored trading key, or null when it is not a private key. */
export const tradingKeyAddress = (privateKey) => accountFor(privateKey)?.address ?? null;

const held = (account, options = {}) => ({
  address: account.address,
  signer: createLocalEvmAdapter({ ...options, deps: { account: () => account, address: () => account.address } }),
});

/** The stored trading key as a signer, or null when it is not a private key. */
export function hyperliquidAgentSigner(privateKey) {
  const account = accountFor(privateKey);
  return account ? held(account, { id: HYPERLIQUID_AGENT_ID, purposes: ["hyperliquid_action"] }) : null;
}

/** The wallet's own EVM key as a signer. `wallet`: what loadWallet() gave. */
export const hyperliquidMainSigner = (wallet) => held(evmAccount(wallet));
