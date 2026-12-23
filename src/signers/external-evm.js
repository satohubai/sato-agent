// An EVM account the builder already has, as a signer adapter: a viem account (or anything with `address` and some of the same
// methods), or a viem wallet client with an account. What it can do is read from which methods it has. A method it does not have is
// refused; nothing is ever signed with the kit's own key instead. This file does not import the kit's wallet.

import { isAddress } from "viem";
import { evmChainById, evmChainKeys, getChain } from "../chains.js";
import { PlainError } from "../errors.js";
import { assertNotStopped } from "../stop.js";
import { createAdapter } from "./adapter.js";

const CUSTODY = ["provider", "owner-device", "app"];
const APPROVAL = ["none", "per-tx", "over-policy"];

/** CAIP-2 ids for `wanted` (chain keys or CAIP-2), all EVM chains of the kit when not given. */
function chainIds(wanted) {
  const all = evmChainKeys().map((k) => [k, getChain(k).caip2]);
  if (wanted === undefined) return all.map(([, id]) => id);
  return wanted.map((w) => {
    const hit = all.find(([key, id]) => w === key || w === id);
    if (!hit) throw new PlainError(`this kit knows no EVM chain "${String(w).slice(0, 40)}"`);
    return hit[1];
  });
}

/**
 * options: id, custody ("app" by default, "owner-device" for a JSON-RPC account), approval ("none", "per-tx" for a JSON-RPC
 * account), chains, limits (what the builder declares; the kit does not check them), timeoutMs.
 * `custody`, `approval` and `limits` are the builder's statement, not something the kit can see.
 */
export function createExternalEvmAdapter(wallet, { id = "external-evm", custody, approval, chains, limits = [], timeoutMs } = {}) {
  // A wallet client keeps its account at `.account` and takes it as an argument; an account is its own signer.
  const client = typeof wallet?.request === "function" && wallet.account ? wallet : null;
  const shown = () => (client ? client.account : wallet)?.address;
  const pinned = shown();
  if (typeof pinned !== "string" || !isAddress(pinned)) throw new PlainError("this wallet shows no EVM address: connect it first, or for a viem wallet client give it an account");
  const account = client?.account;
  const jsonRpc = account?.type === "json-rpc";
  const holds = custody ?? (jsonRpc ? "owner-device" : "app");
  const asks = approval ?? (jsonRpc ? "per-tx" : "none");
  if (!CUSTODY.includes(holds) || !APPROVAL.includes(asks)) throw new PlainError(`custody is one of ${CUSTODY.join(", ")}; approval one of ${APPROVAL.join(", ")}`);
  const [canTx, canSend, canTyped, canMessage] = ["signTransaction", "sendTransaction", "signTypedData", "signMessage"].map((n) => typeof wallet[n] === "function");
  const viemChain = (chainId) => evmChainById(chainId).viem;

  const ops = {};
  if (canTx) {
    ops.tx = async (tx, { exempt } = {}) => {
      if (!exempt) assertNotStopped();
      return client ? client.signTransaction({ ...tx, account, chain: viemChain(tx.chainId) }) : wallet.signTransaction(tx);
    };
  }
  if (canSend) {
    // Naming the chain makes viem check that the wallet is on it before it asks for anything.
    ops.send = async (tx, { exempt } = {}) => {
      if (!exempt) assertNotStopped();
      return client ? client.sendTransaction({ ...tx, account, chain: viemChain(tx.chainId) }) : wallet.sendTransaction(tx);
    };
  }
  if (canTyped) {
    ops.typed = async (data, { exempt } = {}) => {
      if (!exempt) assertNotStopped();
      return client ? client.signTypedData({ ...data, account }) : wallet.signTypedData(data);
    };
  }
  if (canMessage) {
    ops.message = async (message, { exempt } = {}) => {
      if (!exempt) assertNotStopped();
      return client ? client.signMessage({ account, message }) : wallet.signMessage({ message });
    };
  }
  if (typeof wallet.lookup === "function") ops.lookup = (ref) => wallet.lookup(ref);

  return createAdapter({
    id,
    family: "evm",
    address: () => pinned,
    current: shown,
    chains: chainIds(chains),
    custody: holds,
    approval: asks,
    limits: () => limits,
    status: typeof wallet.status === "function" ? () => wallet.status() : undefined,
    ops,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}
