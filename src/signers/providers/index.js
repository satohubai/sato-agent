// The signers that are not the kit's own wallet, by id. Nothing of a provider is loaded until it is opened by name.

import { refusal } from "./common.js";

export const PROVIDERS = Object.freeze({
  "coinbase-cdp": { label: "Coinbase Developer Platform server wallet", load: async () => (await import("./cdp.js")).openCdp },
  privy: { label: "Privy server wallet", load: async () => (await import("./privy.js")).openPrivy },
  turnkey: { label: "Turnkey", load: async () => (await import("./turnkey.js")).openTurnkey },
  walletconnect: { label: "Your phone wallet (you approve each request)", load: async () => (await import("./walletconnect.js")).openWalletConnect },
  "external-command": { label: "A command you configure", load: async () => (await import("./external-command.js")).openExternalCommand },
});

export const providerIds = () => Object.keys(PROVIDERS);

/** The adapter for `id` and `family` ("evm" or "svm"), or a refusal. Never another signer in its place. */
export async function openProvider(id, family, options) {
  if (!Object.hasOwn(PROVIDERS, id)) return refusal(`no signer named "${String(id).slice(0, 40)}" is available (known: local, ${providerIds().join(", ")})`);
  const open = await PROVIDERS[id].load();
  return open(family, options);
}
