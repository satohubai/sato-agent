// The owner's own wallet on their phone (MetaMask, Trust, any WalletConnect wallet), which shows each request and waits for them.
// For people who choose to approve each action: it is never picked unless it is named. One adapter per family.
//
// @walletconnect/sign-client is NOT under an open-source licence (WalletConnect Community License, Reown, Inc.). The kit neither
// ships it nor depends on it: the owner installs it, accepts its terms and uses their own project id (docs/wallets.md).
//
// Only the methods listed below are asked for. The kit never asks a wallet to switch or add a chain, or to bridge. The session is
// kept outside the kit's wallet folder; it can ask the phone to sign, it holds no private key.

import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getBase58Decoder, getBase58Encoder, getBase64Encoder, getTransactionDecoder, getTransactionEncoder } from "@solana/kit";
import { toHex } from "viem";
import { evmChainKeys, getChain } from "../../chains.js";
import { assertNotStopped } from "../../stop.js";
import { createAdapter, refused } from "../adapter.js";
import { checkEnv, jsonSafe, loadOptional, providerLimit, readFailed, refusal, withTimeout } from "./common.js";

export const PACKAGE = "@walletconnect/sign-client";
export const VERSION = "2.26.2";
export const PROJECT_ENV = "SATO_AGENT_WC_PROJECT_ID";
/** How long the person has to answer, and how long the request lives on the relay. */
const REQUEST_SECONDS = 300;
const PAIR_MS = 5 * 60_000;

const NAMESPACE = { evm: "eip155", svm: "solana" };
export const METHODS = Object.freeze({
  evm: Object.freeze(["eth_sendTransaction", "eth_signTypedData_v4", "personal_sign"]),
  svm: Object.freeze(["solana_signTransaction", "solana_signMessage"]),
});
const EVENTS = Object.freeze({ evm: Object.freeze(["accountsChanged", "chainChanged"]), svm: Object.freeze([]) });

const FACTS = {
  key_held_by: "the wallet app on the owner's device",
  rules_changed_by: "the owner, in the wallet app",
  submits: "EVM: the wallet sends. Solana: the wallet signs and the kit broadcasts",
  query_pending: "open the wallet app: the request is there until it is answered or expires (5 minutes)",
  cancel: "reject the request in the wallet app, or let it expire",
  revoke: "disconnect the session in the wallet app (no help from the agent needed), or run `sato-agent wallet unpair`",
};

export const sessionDir = (env = process.env) => env.SATO_AGENT_WC_DIR?.trim() || join(homedir(), ".sato-agent-walletconnect");

const chainsOf = (family) => (family === "evm" ? evmChainKeys() : ["solana"]).map((k) => getChain(k).caip2);

/** The newest live session with an account of this family, as { topic, address, chains, methods, expiry }, or null. */
export function liveSession(client, family, now = Date.now()) {
  const ns = NAMESPACE[family];
  const live = client.session
    .getAll()
    .filter((s) => s.expiry * 1000 > now && s.namespaces?.[ns]?.accounts?.length)
    .sort((a, b) => b.expiry - a.expiry)[0];
  if (!live) return null;
  const accounts = live.namespaces[ns].accounts.map((a) => a.split(":"));
  const address = accounts[0][2];
  return {
    topic: live.topic,
    address,
    chains: accounts.filter((a) => a[2] === address).map((a) => `${a[0]}:${a[1]}`),
    methods: live.namespaces[ns].methods ?? [],
    expiry: live.expiry,
  };
}

const declined = (err) => [4001, 5000, 5001, 5002].includes(err?.code);

function opsFor(client, family, session) {
  const { address, topic, methods } = session;
  const request = async (chainId, method, params, exempt) => {
    if (!exempt) assertNotStopped();
    try {
      return await client.request({ topic, chainId, request: { method, params }, expiry: REQUEST_SECONDS });
    } catch (err) {
      if (declined(err)) return { status: "refused", by: "person", reason: "the request was declined in the wallet" };
      // The request's own expiry is this wallet's time-out: named as one, so src/signers/adapter.js reads it as one.
      if (/request expired|timed? ?out/i.test(String(err?.message ?? ""))) throw Object.assign(new Error("the wallet did not answer in time"), { name: "TimeoutError" });
      throw err;
    } finally {
      // The relay connection would otherwise keep the command running after its answer.
      await client.core?.relayer?.transportClose?.().catch(() => {});
    }
  };
  const has = (method) => methods.includes(method);
  const first = session.chains[0];

  if (family === "evm") {
    const hex = (v) => (v === undefined ? undefined : toHex(BigInt(v)));
    const ops = {};
    if (has("eth_sendTransaction")) {
      ops.send = async (t, { exempt }) => {
        const tx = Object.fromEntries(
          Object.entries({ from: address, to: t.to, value: hex(t.value), data: t.data, gas: hex(t.gas), nonce: hex(t.nonce), gasPrice: hex(t.gasPrice), maxFeePerGas: hex(t.maxFeePerGas), maxPriorityFeePerGas: hex(t.maxPriorityFeePerGas) }).filter(([, v]) => v !== undefined),
        );
        if (!exempt) assertNotStopped();
        const answer = await request(`eip155:${t.chainId}`, "eth_sendTransaction", [tx], exempt);
        if (answer?.status === "refused") return answer;
        return { status: "sent", ref: answer };
      };
    }
    if (has("eth_signTypedData_v4")) {
      ops.typed = async ({ domain, types, primaryType, message }, { exempt }) => {
        const chain = Number.isFinite(Number(domain.chainId)) && session.chains.includes(`eip155:${Number(domain.chainId)}`) ? `eip155:${Number(domain.chainId)}` : first;
        const fields = [["name", "string"], ["version", "string"], ["chainId", "uint256"], ["verifyingContract", "address"], ["salt", "bytes32"]];
        const EIP712Domain = fields.filter(([n]) => domain[n] !== undefined).map(([name, type]) => ({ name, type }));
        if (!exempt) assertNotStopped();
        return request(chain, "eth_signTypedData_v4", [address, JSON.stringify(jsonSafe({ domain, types: { EIP712Domain, ...types }, primaryType, message }))], exempt);
      };
    }
    if (has("personal_sign")) {
      ops.message = async (m, { exempt }) => {
        const bytes = typeof m === "string" ? toHex(new TextEncoder().encode(m)) : typeof m.raw === "string" ? m.raw : toHex(m.raw);
        if (!exempt) assertNotStopped();
        return request(first, "personal_sign", [bytes, address], exempt);
      };
    }
    return ops;
  }

  const ops = {};
  if (has("solana_signTransaction")) {
    ops.tx = async ({ transaction }, { exempt }) => {
      if (!exempt) assertNotStopped();
      const answer = await request(first, "solana_signTransaction", { transaction: Buffer.from(transaction).toString("base64"), pubkey: address }, exempt);
      if (answer?.status === "refused") return answer;
      if (answer?.transaction) return new Uint8Array(getBase64Encoder().encode(answer.transaction));
      // Some wallets answer with the signature alone; it goes onto the transaction that was asked for, and is checked there.
      const decoded = getTransactionDecoder().decode(transaction);
      const signature = new Uint8Array(getBase58Encoder().encode(answer.signature));
      return new Uint8Array(getTransactionEncoder().encode({ ...decoded, signatures: { ...decoded.signatures, [address]: signature } }));
    };
  }
  if (has("solana_signMessage")) {
    ops.message = async (bytes, { exempt }) => {
      if (!exempt) assertNotStopped();
      const answer = await request(first, "solana_signMessage", { message: getBase58Decoder().decode(bytes), pubkey: address }, exempt);
      return answer?.status === "refused" ? answer : new Uint8Array(getBase58Encoder().encode(answer.signature));
    };
  }
  return ops;
}

/** The adapter over a ready client (a SignClient, or a fake in tests) that holds a live session. */
export function walletConnectAdapter({ family, client, timeoutMs = (REQUEST_SECONDS + 10) * 1000 }) {
  const session = liveSession(client, family);
  if (!session) return refusal(`no live WalletConnect session for ${family === "evm" ? "EVM" : "Solana"}: run \`sato-agent wallet pair\` and approve it on your device`, ["ready"]);
  return createAdapter({
    id: "walletconnect",
    family,
    address: () => session.address,
    current: () => liveSession(client, family)?.address ?? "none",
    chains: session.chains,
    custody: "owner-device",
    approval: "per-tx",
    limits: () => [
      { enforcedBy: "person", kind: "per-tx", value: "each request is shown on your device and waits for you", readAt: new Date().toISOString() },
      providerLimit("expiry", `session ends ${new Date(session.expiry * 1000).toISOString()}`, new Date().toISOString()),
    ],
    status: () => (liveSession(client, family)?.topic === session.topic ? "ready" : "needs-auth"),
    facts: FACTS,
    ops: opsFor(client, family, session),
    timeoutMs,
  });
}

async function initClient(env, load, argv) {
  const problem = checkEnv("walletconnect", env, [PROJECT_ENV], [], argv);
  if (problem) return { refusal: problem };
  const { mod, refusal: absent } = await loadOptional(PACKAGE, VERSION, load);
  if (absent) return { refusal: absent };
  try {
    const dir = sessionDir(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const SignClient = mod.SignClient ?? mod.default?.SignClient ?? mod.default;
    const client = await withTimeout(() =>
      SignClient.init({
        projectId: env[PROJECT_ENV].trim(),
        logger: "silent",
        metadata: { name: "Sato Agent", description: "Sato Agent command-line kit", url: "https://www.satohub.ai", icons: [] },
        storageOptions: { database: join(dir, "session.db") },
      }),
    );
    return { client };
  } catch (err) {
    return { refusal: refusal(`WalletConnect could not be started (${readFailed(err)})`) };
  }
}

/** From the environment and the stored session: the adapter, or a refusal. */
export async function openWalletConnect(family, { env = process.env, load, argv } = {}) {
  const { client, refusal: no } = await initClient(env, load, argv);
  if (no) return no;
  const adapter = walletConnectAdapter({ family, client });
  if (adapter.status === "refused") await client.core?.relayer?.transportClose?.().catch(() => {});
  return adapter;
}

/** The stored session's account, without keeping a connection open: { address, chains, expires }, or a refusal. */
export async function walletConnectSession(family, { env = process.env, load, argv } = {}) {
  const { client, refusal: no } = await initClient(env, load, argv);
  if (no) return no;
  const session = liveSession(client, family);
  await client.core?.relayer?.transportClose?.().catch(() => {});
  if (!session) return refusal("no live WalletConnect session: run `sato-agent wallet pair` and approve it on your device", ["ready"]);
  return { address: session.address, chains: session.chains, expires: new Date(session.expiry * 1000).toISOString() };
}

/**
 * Pair with a wallet. `show(uri)` puts the pairing link in front of the owner; the call ends when they approve on their device.
 * Only the listed methods and the kit's chains are asked for.
 */
export async function pair(family, show, { env = process.env, load, argv, timeoutMs = PAIR_MS } = {}) {
  const { client, refusal: no } = await initClient(env, load, argv);
  if (no) return no;
  try {
    const { uri, approval } = await withTimeout(() => client.connect({ optionalNamespaces: { [NAMESPACE[family]]: { chains: chainsOf(family), methods: [...METHODS[family]], events: [...EVENTS[family]] } } }));
    show(uri);
    await withTimeout(approval, timeoutMs);
    const session = liveSession(client, family);
    if (!session) return refused(`the wallet approved no ${family === "evm" ? "EVM" : "Solana"} account`);
    return { status: "paired", address: session.address, chains: session.chains, methods: session.methods, expires: new Date(session.expiry * 1000).toISOString() };
  } catch (err) {
    return refused(declined(err) ? "the pairing was declined on the device" : `the pairing did not finish (${readFailed(err)})`, declined(err) ? "person" : "adapter");
  } finally {
    await client.core?.relayer?.transportClose?.().catch(() => {});
  }
}

/** End every stored session. Returns how many were ended. */
export async function unpair({ env = process.env, load, argv } = {}) {
  const { client, refusal: no } = await initClient(env, load, argv);
  if (no) return no;
  let ended = 0;
  try {
    for (const s of client.session.getAll()) {
      await withTimeout(() => client.disconnect({ topic: s.topic, reason: { code: 6000, message: "disconnected by the owner" } }));
      ended += 1;
    }
    return { status: "unpaired", ended };
  } catch (err) {
    return refused(`the session could not be ended from here (${readFailed(err)}); disconnect it in the wallet app`);
  } finally {
    await client.core?.relayer?.transportClose?.().catch(() => {});
  }
}
