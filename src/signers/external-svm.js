// A Solana signer the builder already has, as a signer adapter. It is called the way the Wallet Standard's features are: with the
// wire transaction or message as bytes ({ transaction, chain } or { message }, plus `account` when the signer has one), and may
// answer with the bytes, { signedTransaction }, { signature }, or an array with one of these. A wallet that takes web3.js objects
// needs a few lines around it (docs/signers.md). This file does not import the kit's wallet.

import { getBase58Decoder, isAddress } from "@solana/kit";
import { getChain } from "../chains.js";
import { PlainError } from "../errors.js";
import { assertNotStopped } from "../stop.js";
import { createAdapter } from "./adapter.js";

const CUSTODY = ["provider", "owner-device", "app"];
const APPROVAL = ["none", "per-tx", "over-policy"];
const WALLET_STANDARD_CHAIN = "solana:mainnet";

/** The base58 address a signer shows now, from `publicKey` (a string, 32 bytes, or an object that prints as one) or `address`. */
function shownAddress(signer) {
  const key = signer?.publicKey ?? signer?.account?.address ?? signer?.address;
  if (key instanceof Uint8Array) return key.length === 32 ? getBase58Decoder().decode(key) : null;
  const text = typeof key === "string" ? key : typeof key?.toBase58 === "function" ? key.toBase58() : key ? String(key) : null;
  return text && isAddress(text) ? text : null;
}

/** options: id, custody ("app"), approval ("none"), limits (the builder's statement), timeoutMs. */
export function createExternalSvmAdapter(signer, { id = "external-svm", custody = "app", approval = "none", limits = [], timeoutMs } = {}) {
  const pinned = shownAddress(signer);
  if (!pinned) throw new PlainError("this signer shows no Solana address (publicKey): connect it first");
  if (!CUSTODY.includes(custody) || !APPROVAL.includes(approval)) throw new PlainError(`custody is one of ${CUSTODY.join(", ")}; approval one of ${APPROVAL.join(", ")}`);
  const [canTx, canSend, canMessage] = ["signTransaction", "signAndSendTransaction", "signMessage"].map((n) => typeof signer[n] === "function");
  const account = signer.account ? { account: signer.account } : {};

  const ops = {};
  if (canTx) {
    ops.tx = async ({ transaction }, { exempt } = {}) => {
      if (!exempt) assertNotStopped();
      return signer.signTransaction({ ...account, transaction, chain: WALLET_STANDARD_CHAIN });
    };
  }
  if (canSend) {
    ops.send = async ({ transaction }, { exempt } = {}) => {
      if (!exempt) assertNotStopped();
      return signer.signAndSendTransaction({ ...account, transaction, chain: WALLET_STANDARD_CHAIN });
    };
  }
  if (canMessage) {
    ops.message = async (message, { exempt } = {}) => {
      if (!exempt) assertNotStopped();
      return signer.signMessage({ ...account, message });
    };
  }
  if (typeof signer.lookup === "function") ops.lookup = (ref) => signer.lookup(ref);

  return createAdapter({
    id,
    family: "svm",
    address: () => pinned,
    current: () => shownAddress(signer),
    chains: [getChain("solana").caip2],
    custody,
    approval,
    limits: () => limits,
    status: typeof signer.status === "function" ? () => signer.status() : undefined,
    ops,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}
