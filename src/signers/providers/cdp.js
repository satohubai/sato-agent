// Coinbase Developer Platform server wallet, one adapter per family. The key stays at Coinbase; this machine holds the API key and
// the wallet secret, which the owner sets in the environment. The SDK (@coinbase/cdp-sdk, MIT) is installed by the owner.
// docs/wallets.md has the setup, what is limited by whom, and the SDK's docs.

import { getBase58Encoder, getBase64Encoder } from "@solana/kit";
import { serializeTransaction } from "viem";
import { evmChainKeys, getChain } from "../../chains.js";
import { assertNotStopped } from "../../stop.js";
import { createAdapter, refused } from "../adapter.js";
import { checkEnv, idempotencyKey, jsonSafe, loadOptional, providerLimit, readFailed, readStatus, refusal, turnedDown, withTimeout } from "./common.js";

export const PACKAGE = "@coinbase/cdp-sdk";
export const VERSION = "1.65.0";
const SECRETS = ["CDP_API_KEY_SECRET", "CDP_WALLET_SECRET"];
const REQUIRED = ["CDP_API_KEY_ID", ...SECRETS];
export const ADDRESS_ENV = { evm: "SATO_AGENT_CDP_EVM_ADDRESS", svm: "SATO_AGENT_CDP_SOLANA_ADDRESS" };
// The networks CDP's own send takes, by chain id. Signing is not limited to them; the kit then broadcasts.
// Each is the name CDP's send API uses too. Its list has no BNB Smart Chain, so bnb is signed here and broadcast by the kit only.
const NETWORKS = Object.fromEntries(["base", "arbitrum", "polygon", "ethereum", "optimism"].map((key) => [getChain(key).chainId, key]));
const KIND_OF = { evmAddress: "recipient", solAddress: "recipient", evmNetwork: "chain", solNetwork: "chain", evmData: "contract", programId: "contract" };

const FACTS = {
  key_held_by: "Coinbase Developer Platform; the kit never has the private key",
  rules_changed_by: "whoever can sign in to the CDP project, or holds an API key with policy rights",
  submits: "signs (the kit broadcasts); sendTx submits through Coinbase",
  query_pending: "nothing waits for approval: each request is answered at once",
  cancel: "a signed or sent transaction cannot be cancelled here; an EVM one can only be replaced onchain at the same nonce",
  revoke: "delete or disable the API key, or rotate the wallet secret, in the CDP portal; the owner needs no help from the agent",
};

/** The policies on this account and its project, as limit reports. One report that says so when they could not be read. */
async function readLimits(client, family, address) {
  try {
    const account = await withTimeout(() => (family === "evm" ? client.evm : client.solana).getAccount({ address }));
    const project = (await withTimeout(() => client.policies.listPolicies({ scope: "project" }))).policies ?? [];
    const own = [];
    for (const id of account.policies ?? []) if (!project.some((p) => p.id === id)) own.push(await withTimeout(() => client.policies.getPolicyById({ id })));
    const readAt = new Date().toISOString();
    const limits = [...project, ...own].flatMap((policy) =>
      (policy.rules ?? []).flatMap((rule) =>
        (rule.criteria?.length ? rule.criteria : [{ type: "any" }]).map((c) =>
          providerLimit(KIND_OF[c.type] ?? "per-tx", `${rule.action} ${rule.operation} when ${JSON.stringify(c)} (${policy.scope} policy ${policy.id})`, readAt),
        ),
      ),
    );
    return limits.length ? limits : [providerLimit("per-tx", "no policy was found on this account or its project", readAt)];
  } catch {
    return [providerLimit("per-tx", "not confirmed: the policies could not be read")];
  }
}

function evmOps(client, address) {
  const fields = ({ chainId, to, value, data, nonce, gas, maxFeePerGas, maxPriorityFeePerGas, accessList }) =>
    Object.fromEntries(Object.entries({ chainId, to, value, data, nonce, gas, maxFeePerGas, maxPriorityFeePerGas, accessList }).filter(([, v]) => v !== undefined));
  return {
    tx: async (request, { exempt }) => {
      if (request.gasPrice !== undefined) return refused("Coinbase signs EIP-1559 transactions only (no gasPrice)");
      const transaction = serializeTransaction({ type: "eip1559", ...fields(request) });
      if (!exempt) assertNotStopped();
      try {
        return (await client.evm.signTransaction({ address, transaction })).signature;
      } catch (err) {
        return turnedDown(err, "Coinbase");
      }
    },
    send: async (request, { exempt, ...ctx }) => {
      const network = NETWORKS[request.chainId];
      if (!network) return refused(`Coinbase does not send on chain ${request.chainId}; nothing was sent`);
      if (request.gasPrice !== undefined) return refused("Coinbase sends EIP-1559 transactions only (no gasPrice)");
      const { chainId: _c, ...transaction } = fields(request);
      const key = idempotencyKey(ctx, "send", request);
      if (!exempt) assertNotStopped();
      try {
        const { transactionHash } = await client.evm.sendTransaction({ address, network, transaction, idempotencyKey: key });
        return { status: "sent", ref: transactionHash };
      } catch (err) {
        return turnedDown(err, "Coinbase");
      }
    },
    typed: async ({ domain, types, primaryType, message }, { exempt }) => {
      const asked = jsonSafe({ domain, types, primaryType, message });
      if (!exempt) assertNotStopped();
      try {
        return (await client.evm.signTypedData({ address, ...asked })).signature;
      } catch (err) {
        return turnedDown(err, "Coinbase");
      }
    },
    message: async (request, { exempt }) => {
      if (typeof request !== "string") return refused("Coinbase signs text messages only; raw bytes are not signed");
      if (!exempt) assertNotStopped();
      try {
        return (await client.evm.signMessage({ address, message: request })).signature;
      } catch (err) {
        return turnedDown(err, "Coinbase");
      }
    },
  };
}

function svmOps(client, address) {
  const base64 = (bytes) => Buffer.from(bytes).toString("base64");
  return {
    tx: async ({ transaction }, { exempt }) => {
      if (!exempt) assertNotStopped();
      try {
        const { signedTransaction, signature } = await client.solana.signTransaction({ address, transaction: base64(transaction) });
        return new Uint8Array(getBase64Encoder().encode(signedTransaction ?? signature));
      } catch (err) {
        return turnedDown(err, "Coinbase");
      }
    },
    send: async ({ transaction }, { exempt, ...ctx }) => {
      const wire = base64(transaction);
      const key = idempotencyKey(ctx, "send", wire);
      if (!exempt) assertNotStopped();
      try {
        const answer = await client.solana.sendTransaction({ network: "solana", transaction: wire, idempotencyKey: key });
        return { status: "sent", ref: answer.transactionSignature ?? answer.signature };
      } catch (err) {
        return turnedDown(err, "Coinbase");
      }
    },
    message: async (bytes, { exempt }) => {
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        return refused("Coinbase signs text messages only; these bytes are not UTF-8 text");
      }
      if (!exempt) assertNotStopped();
      try {
        const { signature } = await client.solana.signMessage({ address, message: text });
        return new Uint8Array(getBase58Encoder().encode(signature));
      } catch (err) {
        return turnedDown(err, "Coinbase");
      }
    },
  };
}

/** The adapter over a ready client (CdpClient, or a fake in tests). */
export function cdpAdapter({ family, client, address, timeoutMs }) {
  const api = family === "evm" ? client.evm : client.solana;
  const adapter = createAdapter({
    id: "coinbase-cdp",
    family,
    address: () => address,
    chains: family === "evm" ? evmChainKeys().map((k) => getChain(k).caip2) : [getChain("solana").caip2],
    custody: "provider",
    approval: "none",
    limits: () => readLimits(client, family, address),
    status: () => readStatus(() => api.getAccount({ address })),
    facts: FACTS,
    ops: family === "evm" ? evmOps(client, address) : svmOps(client, address),
    timeoutMs,
  });
  return adapter;
}

/** From the environment: the adapter, or a refusal. */
export async function openCdp(family, { env = process.env, load, argv } = {}) {
  const addressName = ADDRESS_ENV[family];
  const problem = checkEnv("coinbase-cdp", env, [...REQUIRED, addressName], SECRETS, argv);
  if (problem) return problem;
  // The SDK reports usage and errors to Coinbase unless it is told not to. Off here unless the owner set these themselves.
  process.env.DISABLE_CDP_USAGE_TRACKING ??= "true";
  process.env.DISABLE_CDP_ERROR_REPORTING ??= "true";
  const { mod, refusal: absent } = await loadOptional(PACKAGE, VERSION, load);
  if (absent) return absent;
  const address = env[addressName].trim();
  try {
    const client = new mod.CdpClient({ apiKeyId: env.CDP_API_KEY_ID.trim(), apiKeySecret: env.CDP_API_KEY_SECRET.trim(), walletSecret: env.CDP_WALLET_SECRET.trim() });
    const account = await withTimeout(() => (family === "evm" ? client.evm : client.solana).getAccount({ address }));
    if (String(account.address).toLowerCase() !== address.toLowerCase()) return refusal(`Coinbase answered with another account than ${addressName}`);
    return cdpAdapter({ family, client, address: account.address });
  } catch (err) {
    return refusal(`the account in ${addressName} could not be read from Coinbase (${readFailed(err)})`);
  }
}
