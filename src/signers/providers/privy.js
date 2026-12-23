// Privy server wallet (an app's own wallet, or one an owner let the app sign for), one adapter per family. The key stays at Privy;
// this machine holds the app secret and, when the wallet has an owner, an authorization key. The SDK (@privy-io/node, Apache-2.0)
// is installed by the owner. docs/wallets.md has the setup, who limits what, and what revoking does and how soon.

import { getBase64Encoder } from "@solana/kit";
import { evmChainKeys, getChain } from "../../chains.js";
import { assertNotStopped } from "../../stop.js";
import { createAdapter, refused } from "../adapter.js";
import { checkEnv, idempotencyKey, jsonSafe, loadOptional, providerLimit, readFailed, readStatus, refusal, turnedDown, withTimeout } from "./common.js";

export const PACKAGE = "@privy-io/node";
export const VERSION = "0.43.0";
const SECRETS = ["PRIVY_APP_SECRET", "PRIVY_AUTHORIZATION_KEY"];
export const WALLET_ENV = { evm: "SATO_AGENT_PRIVY_EVM_WALLET_ID", svm: "SATO_AGENT_PRIVY_SOLANA_WALLET_ID" };
const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

const FACTS = {
  key_held_by: "Privy; the kit never has the private key",
  rules_changed_by: "the wallet's owner (a user or key quorum) if it has one; otherwise whoever holds the app secret or can sign in to the Privy dashboard",
  submits: "signs (the kit broadcasts); sendTx submits through Privy",
  query_pending: "nothing waits for approval through this adapter: each request is answered at once",
  cancel: "a signed or sent transaction cannot be cancelled here",
  revoke: "remove the signer from the wallet, or rotate the app secret, in the Privy dashboard or the owner's own app; a token already issued can stay valid until it expires (docs/wallets.md)",
};

async function readLimits(client, walletId) {
  try {
    const wallet = await withTimeout(() => client.wallets().get(walletId));
    const ids = wallet.policy_ids ?? [];
    const policies = [];
    for (const id of ids) policies.push(await withTimeout(() => client.policies().get(id)));
    const readAt = new Date().toISOString();
    const limits = policies.flatMap((policy) =>
      (policy.rules ?? []).flatMap((rule) =>
        (rule.conditions?.length ? rule.conditions : [{ field: "any" }]).map((c) =>
          providerLimit(c.field === "to" ? "recipient" : c.field === "chain_id" ? "chain" : "per-tx", `${rule.action} ${rule.method} when ${JSON.stringify(c)} (policy ${policy.id})`, readAt),
        ),
      ),
    );
    if (limits.length) return limits;
    return [providerLimit("per-tx", ids.length ? "the wallet's policies hold no rule" : "no policy is attached to this wallet", readAt)];
  } catch {
    return [providerLimit("per-tx", "not confirmed: the policies could not be read")];
  }
}

function evmOps(client, walletId, context) {
  const eth = () => client.wallets().ethereum();
  const extra = context ? { authorization_context: context } : {};
  const hex = (v) => (v === undefined ? undefined : `0x${BigInt(v).toString(16)}`);
  const transaction = (t) =>
    Object.fromEntries(
      Object.entries({
        to: t.to,
        value: hex(t.value),
        data: t.data,
        chain_id: t.chainId,
        nonce: t.nonce,
        gas_limit: hex(t.gas),
        gas_price: hex(t.gasPrice),
        max_fee_per_gas: hex(t.maxFeePerGas),
        max_priority_fee_per_gas: hex(t.maxPriorityFeePerGas),
        type: t.gasPrice === undefined ? 2 : 0,
      }).filter(([, v]) => v !== undefined),
    );
  const ask = async (call) => {
    try {
      return await call();
    } catch (err) {
      return turnedDown(err, "Privy");
    }
  };
  return {
    tx: async (request, { exempt }) => {
      if (request.accessList?.length) return refused("Privy signing here does not carry an access list");
      if (!exempt) assertNotStopped();
      const answer = await ask(() => eth().signTransaction(walletId, { params: { transaction: transaction(request) }, ...extra }));
      return answer?.status === "refused" ? answer : answer.signed_transaction;
    },
    send: async (request, { exempt, ...ctx }) => {
      const idempotency_key = idempotencyKey(ctx, "send", request);
      if (!exempt) assertNotStopped();
      const answer = await ask(() => eth().sendTransaction(walletId, { caip2: `eip155:${request.chainId}`, params: { transaction: transaction(request) }, idempotency_key, ...extra }));
      if (answer?.status === "refused") return answer;
      // A sponsored send can answer without a hash: what became of it is then not known yet.
      return /^0x[0-9a-fA-F]{64}$/.test(answer?.hash ?? "") ? { status: "sent", ref: answer.hash } : { status: "dispatch_unknown", ref: answer?.transaction_id };
    },
    typed: async ({ domain, types, primaryType, message }, { exempt }) => {
      const typed_data = jsonSafe({ domain, types, primary_type: primaryType, message });
      if (!exempt) assertNotStopped();
      const answer = await ask(() => eth().signTypedData(walletId, { params: { typed_data }, ...extra }));
      return answer?.status === "refused" ? answer : answer.signature;
    },
    message: async (request, { exempt }) => {
      // Always bytes: the SDK reads a string that starts with 0x as hex.
      const raw = typeof request === "string" ? Buffer.from(request, "utf8") : typeof request.raw === "string" ? Buffer.from(request.raw.slice(2), "hex") : request.raw;
      if (!exempt) assertNotStopped();
      const answer = await ask(() => eth().signMessage(walletId, { message: new Uint8Array(raw), ...extra }));
      return answer?.status === "refused" ? answer : answer.signature;
    },
  };
}

function svmOps(client, walletId, context) {
  const sol = () => client.wallets().solana();
  const extra = context ? { authorization_context: context } : {};
  const base64 = (bytes) => Buffer.from(bytes).toString("base64");
  const bytes = (text) => new Uint8Array(getBase64Encoder().encode(text));
  const ask = async (call) => {
    try {
      return await call();
    } catch (err) {
      return turnedDown(err, "Privy");
    }
  };
  return {
    tx: async ({ transaction }, { exempt }) => {
      if (!exempt) assertNotStopped();
      const answer = await ask(() => sol().signTransaction(walletId, { transaction: base64(transaction), ...extra }));
      return answer?.status === "refused" ? answer : bytes(answer.signed_transaction);
    },
    send: async ({ transaction }, { exempt, ...ctx }) => {
      const wire = base64(transaction);
      const idempotency_key = idempotencyKey(ctx, "send", wire);
      if (!exempt) assertNotStopped();
      const answer = await ask(() => sol().signAndSendTransaction(walletId, { caip2: SOLANA_MAINNET, transaction: wire, idempotency_key, ...extra }));
      if (answer?.status === "refused") return answer;
      return answer?.hash ? { status: "sent", ref: answer.hash } : { status: "dispatch_unknown", ref: answer?.transaction_id };
    },
    message: async (message, { exempt }) => {
      if (!exempt) assertNotStopped();
      const answer = await ask(() => sol().signMessage(walletId, { message, ...extra }));
      return answer?.status === "refused" ? answer : bytes(answer.signature);
    },
  };
}

/** The adapter over a ready client (PrivyClient, or a fake in tests). */
export function privyAdapter({ family, client, walletId, address, context, timeoutMs }) {
  return createAdapter({
    id: "privy",
    family,
    address: () => address,
    chains: family === "evm" ? evmChainKeys().map((k) => getChain(k).caip2) : [getChain("solana").caip2],
    custody: "provider",
    approval: "none",
    limits: () => readLimits(client, walletId),
    status: () => readStatus(() => client.wallets().get(walletId)),
    facts: FACTS,
    ops: (family === "evm" ? evmOps : svmOps)(client, walletId, context),
    timeoutMs,
  });
}

/** From the environment: the adapter, or a refusal. */
export async function openPrivy(family, { env = process.env, load, argv } = {}) {
  const walletName = WALLET_ENV[family];
  const problem = checkEnv("privy", env, ["PRIVY_APP_ID", "PRIVY_APP_SECRET", walletName], SECRETS, argv);
  if (problem) return problem;
  const { mod, refusal: absent } = await loadOptional(PACKAGE, VERSION, load);
  if (absent) return absent;
  const walletId = env[walletName].trim();
  try {
    // No retries by the SDK: a request that may have gone out is never sent again by itself.
    const client = new mod.PrivyClient({ appId: env.PRIVY_APP_ID.trim(), appSecret: env.PRIVY_APP_SECRET.trim(), maxRetries: 0, timeout: 30_000, logLevel: "off" });
    const wallet = await withTimeout(() => client.wallets().get(walletId));
    if (wallet.chain_type !== (family === "evm" ? "ethereum" : "solana")) return refusal(`the wallet in ${walletName} is not ${family === "evm" ? "an Ethereum" : "a Solana"} wallet`);
    const key = env.PRIVY_AUTHORIZATION_KEY?.trim();
    return privyAdapter({ family, client, walletId, address: wallet.address, context: key ? { authorization_private_keys: [key] } : undefined });
  } catch (err) {
    return refusal(`the wallet in ${walletName} could not be read from Privy (${readFailed(err)})`);
  }
}
