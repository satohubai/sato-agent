// The shapes of the signer interface, as JSDoc. No code runs here. The rules are in docs/signers.md.

/** @typedef {"evm" | "svm"} Family */

/**
 * @typedef {Object} LimitReport One limit on record for a signer, and who enforces it.
 * @property {"chain" | "provider" | "kit" | "person"} enforcedBy
 * @property {"per-tx" | "window" | "recipient" | "contract" | "chain" | "expiry"} kind
 * @property {string} [value]   Absent = unknown. It is never read as zero or as "no limit".
 * @property {string} [readAt]  ISO time the value was read back. Absent = not read back.
 */

/**
 * @typedef {Object} Capabilities
 * @property {string[]} chains   CAIP-2 ids
 * @property {boolean} signTx         signs a transaction and hands the signed bytes back
 * @property {boolean} sendTx         signs and broadcasts by itself
 * @property {boolean} signTypedData
 * @property {boolean} signMessage
 * @property {"local" | "provider" | "owner-device" | "app"} custody
 * @property {"none" | "per-tx" | "over-policy"} approval
 * @property {LimitReport[]} limits
 */

/**
 * @typedef {Object} DispatchCtx
 * @property {string} requestId    the job's own id
 * @property {string} intentDigest the digest of what the owner's grant allows for that job
 */

/**
 * @typedef {{ status: "signed", payload: any }
 *   | { status: "sent", ref: string }
 *   | { status: "awaiting_approval", ref: string }
 *   | { status: "refused", by: "policy" | "person" | "adapter", reason: string }
 *   | { status: "dispatch_unknown", ref?: string }} Outcome
 *
 * `dispatch_unknown`: the request may have gone out. Never repeat it without finding out what became of it.
 *
 * `signed.payload` by family and method:
 *   evm  signTx: the signed serialized transaction (0x hex). signTypedData, signMessage: the signature (0x hex).
 *   svm  signTx: the signed wire transaction (Uint8Array). signMessage: the 64-byte signature (Uint8Array).
 */

/**
 * @typedef {Object} EvmTx A complete transaction for signTx: chainId, to, nonce, gas and either gasPrice or both EIP-1559 fees.
 * sendTx needs chainId and to; the wallet may fill the rest.
 * @typedef {{ domain: object, types: object, primaryType: string, message: object }} TypedData
 * @typedef {{ transaction: Uint8Array, partial?: boolean } | Uint8Array} SvmTx The wire transaction. `partial: true` allows other
 * signatures to still be missing after ours.
 */

/**
 * @typedef {Object} SignerAdapter
 * @property {string} id
 * @property {Family} family
 * @property {() => Promise<string>} address
 * @property {() => Promise<Capabilities>} capabilities
 * @property {() => Promise<"ready" | "needs-auth" | "revoked" | "unavailable">} status
 * @property {(payload: EvmTx | SvmTx, ctx: DispatchCtx) => Promise<Outcome>} [signTx]
 * @property {(payload: EvmTx | SvmTx, ctx: DispatchCtx) => Promise<Outcome>} [sendTx]
 * @property {(payload: TypedData, ctx: DispatchCtx) => Promise<Outcome>} [signTypedData]
 * @property {(payload: string | { raw: string | Uint8Array } | Uint8Array, ctx: DispatchCtx) => Promise<Outcome>} [signMessage]
 * @property {(ref: string, asked?: { op: string, payload: any }) => Promise<Outcome>} [lookup]
 */

export {};
