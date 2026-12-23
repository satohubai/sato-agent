// How a command asks for a signature. It names the signer (the kit's own wallet unless the caller hands in another adapter), asks
// once, and gets the signed result or an error that says what to do next:
//
//   signed             the signed bytes, or the signature
//   refused            the kit's own error where there is one (a stop, a damaged file), else Refused (exit 3). Nothing was signed
//                      by the kit's account of it, so the caller gives its reservation back.
//   awaiting_approval  SignerAwaiting, exit 5, with the signer's reference. The caller keeps its reservation (holdOpen).
//   dispatch_unknown   SignerUnknown, exit 4. Never asked again. The caller keeps its reservation (holdOpen).
//
// Nothing here counts a limit: the caller reserves first (src/ledger.js).

import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, getBase58Decoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { privateKeyToAccount } from "viem/accounts";
import { NeedsApproval, Pending, Refused } from "../errors.js";
import { record } from "../ledger.js";
import { clean } from "../text.js";
import { evmAccount, solanaSecret } from "../wallet.js";
import { describeSigner } from "./describe.js";
import { createLocalEvmAdapter, createLocalEvmClientAdapter, createLocalSvmAdapter, signingAccount } from "./local.js";
import { isRefusal, resolveSigner } from "./select.js";

const METHODS = { tx: "signTx", typed: "signTypedData", message: "signMessage" };

// For src/base.js `clients`: the account a viem client is made with, which signs nothing by itself.
export { clientAccount } from "./local.js";

/** The address of the Solana key in this folder's wallet, derived from the key itself (the seal check, src/cli/sign.js). */
export const ownSolanaAddress = () => solanaSignerAddress(solanaSecret());

// For Hyperliquid (src/perps/): its two keys as signers, and the test of which agent approval is `perps revoke`'s stand-in.
export { hyperliquidAgentSigner, hyperliquidMainSigner, newTradingKey, tradingKeyAddress } from "./hyperliquid-agent.js";
export { isStandInApproval } from "./purposes.js";

/** The signer has the request and somebody has to approve it there. */
export class SignerAwaiting extends NeedsApproval {
  constructor(signer, ref, purpose) {
    super({ purpose, signer, ref }, { code: "", expires_at: null });
    this.message = `Waiting for approval in the ${signer} signer (reference ${ref}). The kit sent nothing. Do NOT run the command again: that asks a second time. Approve or decline it in the signer.`;
    this.signer = signer;
    this.ref = ref;
    this.state = "awaiting_approval";
  }
}

/** The kit cannot tell whether the signer signed or sent. */
export class SignerUnknown extends Pending {
  constructor(signer, ref, { counted = true } = {}) {
    super(`The ${signer} signer did not say what became of the request${ref ? ` (reference ${ref})` : ""}. It was not asked again.`, { signer, ...(ref ? { ref } : {}), ...(counted ? {} : { counted: false }) });
    this.signer = signer;
    this.ref = ref ?? null;
    this.state = "dispatch_unknown";
  }
}

/** A request the signer did not take, or did not carry out. */
export const signerRefused = (message) => new Refused([{ rule: "signer_refused", limit: null, observed: null, message }]);

/**
 * The two signers as `status`, `doctor` and `overview` print them: { evm, svm }. `evm`, `svm` and `keyStore` are what the caller
 * has already read, so this opens no wallet file, loads no key and makes no network call. `status`: what the caller found, or
 * null where it did not look.
 */
export async function describeSigners({ evm = null, svm = null, keyStore = null, status = null } = {}) {
  const name = process.env.SATO_AGENT_SIGNER?.trim() || "local";
  const one = async (family, make, address) => {
    // A name this version does not know: every signing command refuses, so nothing is said of the kit's own wallet.
    if (name !== "local") return { id: clean(name, 40), family, address: null, status: "unavailable", custody: null, key_store: null, approval: null, can: null, chains: null, limits: null };
    const adapter = make({ deps: { address: () => address } });
    const shown = await describeSigner({ ...adapter, keyStore: async () => keyStore });
    // Without each limit's readAt: these limits are read as the command runs, and two readings of the same folder say the same.
    return { ...shown, status: address ? status : "unavailable", limits: shown.limits?.map(({ readAt, ...l }) => l) ?? null };
  };
  return { evm: await one("evm", createLocalEvmAdapter, evm), svm: await one("svm", createLocalSvmAdapter, svm) };
}

/**
 * The adapter for one job. `given`: an adapter handed in by code (tests, or a program using the kit); there is no flag for it.
 * Without it: resolveSigner's choice, which in this version is the kit's own wallet.
 */
export async function signerFor({ family, chain, need }, given) {
  const got = await resolveSigner({ family, chain, need }, given ? { adapters: { [family]: given } } : {});
  if (!isRefusal(got)) return got;
  // The kit's own wallet that cannot be used says why in the words it always has.
  if (!given) (family === "svm" ? solanaSecret : evmAccount)();
  throw signerRefused(got.reason);
}

/** For asking what became of a waiting request (src/reconcile.js): the adapter's name and its `lookup`, and nothing that signs. */
export async function lookupSigner({ family, chain }, given) {
  const a = await signerFor({ family, chain, need: [] }, given);
  return { id: a.id, canLookup: a.canLookup, lookup: (ref) => a.lookup(ref) };
}

/**
 * The adapter for a Solana signature. `given`: an adapter from code. `signer` (a @solana/kit key pair signer) or `secret`: what the
 * caller already holds (the tests). Without any of them, signerFor's choice.
 */
export async function solanaAdapter({ given, signer, secret } = {}) {
  if (given || !(signer || secret)) return signerFor({ family: "svm", chain: "solana", need: ["signTx"] }, given);
  const held = signer ?? (await createKeyPairSignerFromBytes(secret));
  return createLocalSvmAdapter({ deps: { signer: () => held, address: () => held.address } });
}

/**
 * An adapter in the shape @solana/kit (and x402's scheme) takes as a signer: it adds its own signature, whoever else must sign.
 * `ctx`: an object, or a function read at each signature (for a caller that learns what it pays after the signer is made).
 */
export async function solanaPartialSigner(adapter, ctx) {
  const address = await adapter.address();
  return {
    address,
    looksForStop: true,
    signTransactions: (transactions) =>
      Promise.all(
        transactions.map(async (tx) => Object.freeze({ [address]: (await signSolanaTx(adapter, tx, typeof ctx === "function" ? ctx() : ctx, { partial: true })).signatures[address] })),
      ),
  };
}

/**
 * The adapter that signs typed data or a message for an EVM account. `given`: an adapter from code. `account` (a viem account):
 * what the caller already holds; without either, the kit's own wallet.
 */
export async function evmAccountAdapter({ given, account } = {}) {
  if (given) return { adapter: given, address: await given.address() };
  const own = signingAccount(account ?? evmAccount());
  return { adapter: createLocalEvmAdapter({ deps: { account: () => own, address: () => own.address } }), address: own.address };
}

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const b58 = getBase58Decoder(); // bytes -> base58 string

/** The Solana address (base58) of a keypair given as a 32-byte seed or the wallet's 64-byte seed || public key. */
export const solanaSignerAddress = (secret) => {
  const key = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(secret).subarray(0, 32)]), format: "der", type: "pkcs8" });
  return b58.decode(Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url"));
};

/** The Base signer address (lower case) for a private key. */
export const baseSignerAddress = (privateKey) => privateKeyToAccount(privateKey).address.toLowerCase();

/**
 * The signer for the kit's text messages (Sato Passport, referral names) on "base" or "solana": { address, sign(message, ctx) }.
 * `address` is lower case on Base. `keys` ({ evmKey, solanaSecret }) swaps in another key (the tests); without it, the kit's own
 * wallet. `ctx`: { purpose, expect, exempt? }, declared by the caller. The signature: 0x hex on Base, base58 on Solana.
 */
export function messageSigner(chain, keys = {}) {
  if (chain === "solana") {
    const secret = keys.solanaSecret ?? solanaSecret();
    const address = solanaSignerAddress(secret);
    const adapter = createLocalSvmAdapter({ deps: { signer: () => createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(secret.subarray(0, 32))), address: () => address } });
    return { address, sign: async (message, ctx) => b58.decode(await sign(adapter, "message", new Uint8Array(Buffer.from(message, "utf8")), { ...ctx, counted: false })) };
  }
  const account = keys.evmKey ? privateKeyToAccount(keys.evmKey) : evmAccount();
  const adapter = createLocalEvmAdapter({ deps: { account: () => account, address: () => account.address } });
  return { address: account.address.toLowerCase(), sign: (message, ctx) => sign(adapter, "message", message, { ...ctx, counted: false }) };
}

/**
 * One typed message for the account a command holds (`account`, a viem account), or for `signer` handed in by code. It moves no
 * money, so it is not counted.
 */
export async function signAccountTyped({ signer, account }, data, ctx) {
  const { adapter } = await evmAccountAdapter({ given: signer, account });
  return sign(adapter, "typed", data, { ...ctx, counted: false });
}

/**
 * For a command's own text sign-in: the address that will sign, and `sign(message, ctx)` through that adapter. `account` and
 * `signer` as evmAccountAdapter takes them. It moves no money, so it is not counted.
 */
export async function accountMessageSigner({ signer, account } = {}) {
  const { adapter, address } = await evmAccountAdapter({ given: signer, account });
  return { address, sign: (message, ctx) => sign(adapter, "message", message, { ...ctx, counted: false }) };
}

/** An adapter in the shape x402's EVM schemes take as a signer. `ctx` is read at each signature. */
export function typedDataSigner({ adapter, address }, ctx) {
  return { address, looksForStop: true, signTypedData: (data) => sign(adapter, "typed", data, ctx()) };
}

/** A digest of what is asked, so a signer that keeps requests can tell one from another. */
export const intentDigest = (purpose, payload) =>
  `sha256:${createHash("sha256")
    .update(String(purpose)) // a request with no purpose is refused by the adapter, in words
    .update(JSON.stringify(payload, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("base64") : typeof v === "function" ? undefined : v)) ?? "")
    .digest("hex")}`;

/**
 * Ask `adapter` for one signature. `kind`: "tx", "typed" or "message". `ctx`: { purpose, requestId?, ...what the purpose's check
 * needs, exempt? }. `counted: false` for a request that moves no money.
 */
export async function sign(adapter, kind, payload, { requestId, counted = true, ...ctx }) {
  // The client adapter is handed viem's own objects, which hold functions: only what names the transaction is digested.
  const about = payload?.account ? { chainId: payload.chainId, to: payload.to, data: payload.data, value: payload.value, nonce: payload.nonce } : payload;
  const full = { ...ctx, requestId: requestId ?? `sign-${intentDigest(ctx.purpose, about).slice(7, 23)}`, intentDigest: intentDigest(ctx.purpose, about) };
  const out = await adapter[METHODS[kind]](payload, full);
  if (out.status === "signed") return out.payload;
  if (out.status === "awaiting_approval") throw new SignerAwaiting(adapter.id, out.ref, ctx.purpose);
  if (out.status === "dispatch_unknown") throw new SignerUnknown(adapter.id, out.ref, { counted });
  if (out.status === "refused") {
    if (out.cause) throw out.cause;
    throw signerRefused(`the ${adapter.id} signer did not sign: ${out.reason}`);
  }
  // A signing request answered as sent: the kit did not send it and cannot say what went out.
  throw new SignerUnknown(adapter.id, out.ref, { counted });
}

/**
 * The signed bytes of a transaction viem's client prepared (`c`: src/base.js clients). The adapter gets the plain fields only;
 * `chainId` is the chain the command is for where the prepared object names none. `signer`: an adapter handed in by code.
 */
export async function signEvmTx(c, prepared, { signer, chainId, ...ctx }) {
  const request = { chainId: prepared.chainId ?? chainId };
  for (const k of ["type", "to", "data", "value", "nonce", "gas", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "accessList"]) if (prepared[k] !== undefined && prepared[k] !== null) request[k] = prepared[k];
  return sign(signer ?? createLocalEvmClientAdapter(c), "tx", request, ctx);
}

/** An adapter's signed Solana transaction from unsigned wire bytes: { bytes, decoded }. */
export async function signSolanaTx(adapter, transaction, ctx, { partial = false } = {}) {
  const bytes = transaction instanceof Uint8Array ? transaction : new Uint8Array(getTransactionEncoder().encode(transaction));
  const signed = await sign(adapter, "tx", { transaction: bytes, partial }, ctx);
  return getTransactionDecoder().decode(signed);
}

/**
 * For a caller about to give a reservation back after a signing error: true when the request is still open at the signer (waiting,
 * or unknown). The reservation then stays counted, the ledger says why, and the caller only rethrows.
 */
export function holdOpen(entry, err) {
  if (!(err instanceof SignerAwaiting) && !(err instanceof SignerUnknown)) return false;
  record({ id: entry.id, signer: err.signer, signer_state: err.state, ...(err.ref ? { signer_ref: err.ref } : {}) });
  return true;
}
