// Turnkey, one adapter per family. The key stays in Turnkey's enclave; this machine holds an API key pair, which the owner sets in
// the environment and whose user Turnkey's policies limit. The SDK (@turnkey/sdk-server, Apache-2.0) is installed by the owner.
// docs/wallets.md has the setup, who limits what, and how to revoke.

import { serializeSignature, serializeTransaction } from "viem";
import { evmChainKeys, getChain } from "../../chains.js";
import { assertNotStopped } from "../../stop.js";
import { createAdapter, refused } from "../adapter.js";
import { checkEnv, jsonSafe, loadOptional, providerLimit, readFailed, readStatus, refusal, turnedDown, withTimeout } from "./common.js";

export const PACKAGE = "@turnkey/sdk-server";
export const VERSION = "8.12.0";
const API = "https://api.turnkey.com";
const REQUIRED = ["TURNKEY_API_PUBLIC_KEY", "TURNKEY_API_PRIVATE_KEY", "TURNKEY_ORGANIZATION_ID"];
export const ADDRESS_ENV = { evm: "SATO_AGENT_TURNKEY_EVM_ADDRESS", svm: "SATO_AGENT_TURNKEY_SOLANA_ADDRESS" };

const FACTS = {
  key_held_by: "Turnkey, inside its enclave; the kit never has the private key",
  rules_changed_by: "the organization's root users, and any user a Turnkey policy allows",
  submits: "signs only; the kit broadcasts",
  query_pending: "a request that needs more approvals answers with an activity id; ask by that id",
  cancel: "an approver rejects the activity in the Turnkey dashboard",
  revoke: "delete the API key (or the user) in the Turnkey dashboard; the owner needs no help from the agent",
};

async function readLimits(client, organizationId) {
  try {
    const { policies = [] } = await withTimeout(() => client.getPolicies({ organizationId }));
    const readAt = new Date().toISOString();
    const limits = policies.map((p) => providerLimit("per-tx", `${p.effect} when ${p.condition || "always"}; consensus ${p.consensus || "none"} (policy ${p.policyId})`, readAt));
    return limits.length ? limits : [providerLimit("per-tx", "the organization holds no policy", readAt)];
  } catch {
    return [providerLimit("per-tx", "not confirmed: the policies could not be read")];
  }
}

/** A completed activity's result, or the outcome it stands for. */
function settled(answer) {
  const activity = answer?.activity;
  const status = activity?.status;
  if (status === "ACTIVITY_STATUS_COMPLETED") return { result: answer };
  if (status === "ACTIVITY_STATUS_CONSENSUS_NEEDED") return { outcome: { status: "awaiting_approval", ref: activity.id } };
  if (status === "ACTIVITY_STATUS_REJECTED") return { outcome: { status: "refused", by: "policy", reason: "Turnkey rejected the request" } };
  if (status === "ACTIVITY_STATUS_FAILED") return { outcome: refused("Turnkey could not complete the request") };
  return { outcome: { status: "dispatch_unknown", ref: activity?.id } };
}

async function ask(call, read) {
  let answer;
  try {
    answer = await call();
  } catch (err) {
    return turnedDown(err, "Turnkey");
  }
  const { result, outcome } = settled(answer);
  return outcome ?? read(result);
}

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const h32 = (v) => `0x${v.padStart(64, "0")}`;
const evmSignature = ({ r, s, v }) => serializeSignature({ r: h32(r), s: h32(s), yParity: Number.parseInt(v, 16) % 27 });
const svmSignature = ({ r, s }) => new Uint8Array(Buffer.from(r + s, "hex"));
const with0x = (v) => (v.startsWith("0x") ? v : `0x${v}`);

function evmOps(client, address) {
  const raw = (payload, encoding, hashFunction, exempt) => () => {
    if (!exempt) assertNotStopped();
    return client.signRawPayload({ signWith: address, payload, encoding, hashFunction });
  };
  return {
    tx: (request, { exempt }) => {
      const unsigned = serializeTransaction(request).slice(2);
      if (!exempt) assertNotStopped();
      return ask(
        () => client.signTransaction({ signWith: address, unsignedTransaction: unsigned, type: "TRANSACTION_TYPE_ETHEREUM" }),
        (answer) => with0x(answer.signedTransaction),
      );
    },
    typed: ({ domain, types, primaryType, message }, { exempt }) => {
      // Turnkey reads the typed data itself, so its policies see the fields rather than a bare hash.
      const payload = JSON.stringify(jsonSafe({ domain, types: { EIP712Domain: domainTypes(domain), ...types }, primaryType, message }));
      return ask(raw(payload, "PAYLOAD_ENCODING_EIP712_V2", "HASH_FUNCTION_NO_OP", exempt), evmSignature);
    },
    message: (request, { exempt }) => {
      const body = typeof request === "string" ? Buffer.from(request, "utf8") : typeof request.raw === "string" ? Buffer.from(request.raw.slice(2), "hex") : Buffer.from(request.raw);
      const prefixed = Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${body.length}`, "utf8"), body]);
      return ask(raw(hex(prefixed), "PAYLOAD_ENCODING_HEXADECIMAL", "HASH_FUNCTION_KECCAK256", exempt), evmSignature);
    },
  };
}

/** The EIP712Domain fields a domain has, in the order the standard gives them. */
function domainTypes(domain) {
  const all = [["name", "string"], ["version", "string"], ["chainId", "uint256"], ["verifyingContract", "address"], ["salt", "bytes32"]];
  return all.filter(([name]) => domain[name] !== undefined).map(([name, type]) => ({ name, type }));
}

function svmOps(client, address) {
  return {
    tx: ({ transaction }, { exempt }) => {
      if (!exempt) assertNotStopped();
      return ask(
        () => client.signTransaction({ signWith: address, unsignedTransaction: hex(transaction), type: "TRANSACTION_TYPE_SOLANA" }),
        (answer) => new Uint8Array(Buffer.from(answer.signedTransaction, "hex")),
      );
    },
    message: (message, { exempt }) => {
      if (!exempt) assertNotStopped();
      return ask(() => client.signRawPayload({ signWith: address, payload: hex(message), encoding: "PAYLOAD_ENCODING_HEXADECIMAL", hashFunction: "HASH_FUNCTION_NOT_APPLICABLE" }), svmSignature);
    },
  };
}

/** What became of an activity that waited for approvals. */
function lookupWith(client, family, organizationId) {
  return async (ref) => {
    const answer = await client.getActivity({ activityId: ref, organizationId });
    const activity = answer?.activity;
    if (activity?.status === "ACTIVITY_STATUS_CONSENSUS_NEEDED") return { status: "awaiting_approval", ref };
    const { outcome } = settled(answer);
    if (outcome) return outcome;
    const signed = activity.result?.signTransactionResult?.signedTransaction;
    if (signed) return { status: "signed", payload: family === "evm" ? with0x(signed) : new Uint8Array(Buffer.from(signed, "hex")) };
    const parts = activity.result?.signRawPayloadResult;
    if (parts) return { status: "signed", payload: family === "evm" ? evmSignature(parts) : svmSignature(parts) };
    return { status: "dispatch_unknown", ref };
  };
}

/** The adapter over a ready client (a Turnkey apiClient, or a fake in tests). */
export function turnkeyAdapter({ family, client, address, organizationId, timeoutMs }) {
  return createAdapter({
    id: "turnkey",
    family,
    address: () => address,
    chains: family === "evm" ? evmChainKeys().map((k) => getChain(k).caip2) : [getChain("solana").caip2],
    custody: "provider",
    approval: "over-policy",
    limits: () => readLimits(client, organizationId),
    status: () => readStatus(() => client.getWhoami({ organizationId })),
    facts: FACTS,
    ops: { ...(family === "evm" ? evmOps : svmOps)(client, address), lookup: lookupWith(client, family, organizationId) },
    timeoutMs,
  });
}

/** From the environment: the adapter, or a refusal. */
export async function openTurnkey(family, { env = process.env, load, argv } = {}) {
  const addressName = ADDRESS_ENV[family];
  const problem = checkEnv("turnkey", env, [...REQUIRED, addressName], ["TURNKEY_API_PRIVATE_KEY"], argv);
  if (problem) return problem;
  const { mod, refusal: absent } = await loadOptional(PACKAGE, VERSION, load);
  if (absent) return absent;
  const address = env[addressName].trim();
  const organizationId = env.TURNKEY_ORGANIZATION_ID.trim();
  try {
    const client = new mod.Turnkey({ apiBaseUrl: API, apiPublicKey: env.TURNKEY_API_PUBLIC_KEY.trim(), apiPrivateKey: env.TURNKEY_API_PRIVATE_KEY.trim(), defaultOrganizationId: organizationId }).apiClient();
    await withTimeout(() => client.getWhoami({ organizationId }));
    return turnkeyAdapter({ family, client, address, organizationId });
  } catch (err) {
    return refusal(`Turnkey did not accept this setup (${readFailed(err)})`);
  }
}
