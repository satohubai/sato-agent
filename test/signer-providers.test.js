// The provider signers (src/signers/providers/) against fakes of each provider's API: the shared conformance fixtures
// (test/signer-fixtures.js), then the setup refusals, the credential scan and the choice of signer. No network, no real account:
// every key is made for this run.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { generateKeyPair, getAddressFromPublicKey, getBase58Decoder, getBase58Encoder, getBase64Encoder, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, signBytes } from "@solana/kit";
import { keccak256, parseSignature, parseTransaction } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

process.env.SATO_AGENT_HOME = mkdtempSync(join(tmpdir(), "sato-providers-"));
for (const name of Object.keys(process.env)) if (/^(SATO_AGENT_SIGNER|CDP_|PRIVY_|TURNKEY_|SATO_AGENT_(CDP|PRIVY|TURNKEY|WC|EXTERNAL))/.test(name)) delete process.env[name];

const { SECRET_LIKE, TO, evmTx, note, ctxFor, typedData, svmTransfer, runSignerConformance, stoppedHome } = await import("./signer-fixtures.js");
const { cdpAdapter, openCdp } = await import("../src/signers/providers/cdp.js");
const { privyAdapter, openPrivy } = await import("../src/signers/providers/privy.js");
const { turnkeyAdapter, openTurnkey } = await import("../src/signers/providers/turnkey.js");
const { walletConnectAdapter, METHODS } = await import("../src/signers/providers/walletconnect.js");
const { externalCommandAdapter, readConfig } = await import("../src/signers/providers/external-command.js");
const { openProvider, providerIds } = await import("../src/signers/providers/index.js");
const { isRefusal, resolveSigner } = await import("../src/signers/select.js");
const { describeSigner } = await import("../src/signers/describe.js");
const { chosenSigner, storeSigner } = await import("../src/wallet-choice.js");

const HASH = `0x${"12".repeat(32)}`;
const SVM_REF = getBase58Decoder().decode(new Uint8Array(64).fill(7));
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const unb64 = (text) => new Uint8Array(getBase64Encoder().encode(text));
const declined = () => Object.assign(new Error("User rejected the request."), { code: 4001 });
const leaky = () => new Error(`bad key ${SECRET_LIKE.join(" ")}`);
const stopped = (fn) => stoppedHome(fn);

/** The faults that are about the call itself, not about what gets signed. */
function thrown(fault) {
  if (fault === "declined") throw declined();
  if (fault === "error") throw leaky();
}

const KEYS = { evm: generatePrivateKey(), evmOther: generatePrivateKey() };
const MINE = privateKeyToAccount(KEYS.evm);
const [PAIR, OTHER] = [await generateKeyPair(), await generateKeyPair()];
const SVM_ADDRESS = await getAddressFromPublicKey(PAIR.publicKey);
// A provider is sent integers of typed data as strings. The fixtures' typed data (a Hyperliquid action) has none today.
const ints = (message) => (message.amount === undefined ? message : { ...message, amount: BigInt(message.amount) });
const referral = () => note(MINE.address, "hello from the kit");

/** What a provider would do with its own copy of the key, honest or faulty. */
function keys(fault) {
  const evm = fault === "wrong-account" ? privateKeyToAccount(KEYS.evmOther) : MINE;
  const altered = fault === "altered";
  return {
    tx: (tx) => evm.signTransaction(altered ? { ...tx, value: tx.value + 1n } : tx),
    typed: (d) => evm.signTypedData(altered ? { ...d, message: { ...d.message, connectionId: `0x${"08".repeat(32)}` } } : d),
    message: (raw) => evm.signMessage({ message: { raw: altered ? new Uint8Array([...Buffer.from(raw), 33]) : raw } }),
    hash: (hash) => evm.sign({ hash: altered ? keccak256(hash) : hash }),
    async svmTx(bytes) {
      if (altered) bytes = await svmTransfer(SVM_ADDRESS, 2_000_000n);
      const tx = getTransactionDecoder().decode(bytes);
      if (fault !== "wrong-account") return new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([PAIR], tx)));
      const forged = { ...tx, signatures: { ...tx.signatures, [SVM_ADDRESS]: await signBytes(OTHER.privateKey, tx.messageBytes) } };
      return new Uint8Array(getTransactionEncoder().encode(forged));
    },
    svmMessage: async (bytes) => new Uint8Array(await signBytes((fault === "wrong-account" ? OTHER : PAIR).privateKey, altered ? new Uint8Array([...bytes, 33]) : bytes)),
  };
}

/** `make` for a fake: counts what reaches the provider. */
const counted = (build) => (fault) => {
  let asked = 0;
  const call = (run) => async (...args) => {
    asked += 1;
    thrown(fault);
    return run(...args);
  };
  return { adapter: build(fault, call, keys(fault)), asked: () => asked };
};

const POLICY = { id: "pol-1", scope: "account", rules: [{ action: "accept", operation: "signEvmTransaction", criteria: [{ type: "ethValue", ethValue: "1" }] }] };

function cdpClient(call, key) {
  return {
    evm: {
      getAccount: async () => ({ address: MINE.address, policies: ["pol-1"] }),
      signTransaction: call(async ({ transaction }) => ({ signature: await key.tx(parseTransaction(transaction)) })),
      sendTransaction: call(async () => ({ transactionHash: HASH })),
      signTypedData: call(async ({ address: _a, ...d }) => ({ signature: await key.typed({ ...d, message: ints(d.message) }) })),
      signMessage: call(async ({ message }) => ({ signature: await key.message(Buffer.from(message)) })),
    },
    solana: {
      getAccount: async () => ({ address: SVM_ADDRESS }),
      signTransaction: call(async ({ transaction }) => ({ signedTransaction: b64(await key.svmTx(unb64(transaction))) })),
      sendTransaction: call(async () => ({ transactionSignature: SVM_REF })),
      signMessage: call(async ({ message }) => ({ signature: getBase58Decoder().decode(await key.svmMessage(Buffer.from(message))) })),
    },
    policies: { listPolicies: async () => ({ policies: [] }), getPolicyById: async () => POLICY },
  };
}

function privyClient(call, key) {
  const evm = {
    signTransaction: call(async (_id, { params: { transaction: t } }) => ({
      signed_transaction: await key.tx({ type: "eip1559", chainId: t.chain_id, to: t.to, value: BigInt(t.value), data: t.data, nonce: t.nonce, gas: BigInt(t.gas_limit), maxFeePerGas: BigInt(t.max_fee_per_gas), maxPriorityFeePerGas: BigInt(t.max_priority_fee_per_gas) }),
    })),
    sendTransaction: call(async () => ({ hash: HASH })),
    signTypedData: call(async (_id, { params: { typed_data: d } }) => ({ signature: await key.typed({ domain: d.domain, types: d.types, primaryType: d.primary_type, message: ints(d.message) }) })),
    signMessage: call(async (_id, { message }) => ({ signature: await key.message(message) })),
  };
  const svm = {
    signTransaction: call(async (_id, { transaction }) => ({ signed_transaction: b64(await key.svmTx(unb64(transaction))) })),
    signAndSendTransaction: call(async () => ({ hash: SVM_REF })),
    signMessage: call(async (_id, { message }) => ({ signature: b64(await key.svmMessage(message)) })),
  };
  return {
    wallets: () => ({ get: async () => ({ address: MINE.address, chain_type: "ethereum", policy_ids: ["p1"] }), ethereum: () => evm, solana: () => svm }),
    policies: () => ({ get: async () => ({ id: "p1", rules: [{ action: "ALLOW", method: "eth_signTransaction", conditions: [{ field: "to", value: TO }] }] }) }),
  };
}

function turnkeyClient(fault, call, key) {
  const done = { id: "act-1", status: "ACTIVITY_STATUS_COMPLETED" };
  const waiting = () => {
    if (fault === "awaiting") return { activity: { id: "req-1", status: "ACTIVITY_STATUS_CONSENSUS_NEEDED" } };
    if (fault === "unknown") return { activity: { id: "req-2", status: "ACTIVITY_STATUS_PENDING" } };
    return null;
  };
  const parts = (signature) => {
    const { r, s, yParity } = parseSignature(signature);
    return { activity: done, r: r.slice(2), s: s.slice(2), v: `0${yParity}` };
  };
  return {
    getWhoami: async () => ({}),
    getPolicies: async () => ({ policies: [{ policyId: "p1", effect: "EFFECT_ALLOW", condition: "eth.tx.value < 10", consensus: "" }] }),
    getActivity: async () => ({ activity: { id: "req-1", status: "ACTIVITY_STATUS_CONSENSUS_NEEDED" } }),
    signTransaction: call(async ({ unsignedTransaction, type }) => {
      if (waiting()) return waiting();
      const signed = type === "TRANSACTION_TYPE_SOLANA" ? Buffer.from(await key.svmTx(new Uint8Array(Buffer.from(unsignedTransaction, "hex")))).toString("hex") : (await key.tx(parseTransaction(`0x${unsignedTransaction}`))).slice(2);
      return { activity: done, signedTransaction: signed };
    }),
    signRawPayload: call(async ({ payload, encoding, hashFunction }) => {
      if (waiting()) return waiting();
      if (encoding === "PAYLOAD_ENCODING_EIP712_V2") {
        const { types: { EIP712Domain: _d, ...types }, domain, primaryType, message } = JSON.parse(payload);
        return parts(await key.typed({ domain, types, primaryType, message: ints(message) }));
      }
      if (hashFunction === "HASH_FUNCTION_KECCAK256") return parts(await key.hash(keccak256(`0x${payload}`)));
      const signature = Buffer.from(await key.svmMessage(Buffer.from(payload, "hex"))).toString("hex");
      return { activity: done, r: signature.slice(0, 64), s: signature.slice(64), v: "00" };
    }),
  };
}

function walletConnectClient(family, call, key, { expiry = Math.floor(Date.now() / 1000) + 3600 } = {}) {
  const session = {
    topic: "topic-1",
    expiry,
    namespaces:
      family === "evm"
        ? { eip155: { accounts: [`eip155:8453:${MINE.address}`], methods: [...METHODS.evm] } }
        : { solana: { accounts: [`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:${SVM_ADDRESS}`], methods: [...METHODS.svm] } },
  };
  return {
    session: { getAll: () => [session] },
    request: call(async ({ request: { method, params } }) => {
      if (method === "eth_sendTransaction") return HASH;
      if (method === "personal_sign") return key.message(Buffer.from(params[0].slice(2), "hex"));
      if (method === "eth_signTypedData_v4") {
        const { types: { EIP712Domain: _d, ...types }, domain, primaryType, message } = JSON.parse(params[1]);
        return key.typed({ domain, types, primaryType, message: ints(message) });
      }
      if (method === "solana_signTransaction") return { transaction: b64(await key.svmTx(unb64(params.transaction))) };
      return { signature: getBase58Decoder().decode(await key.svmMessage(new Uint8Array(getBase58Encoder().encode(params.message)))) };
    }),
  };
}

/** The other end of the external-command protocol, in this process. */
function fakeCommand(fault, call, key) {
  return call(async (_config, input) => {
    const { op, payload } = JSON.parse(input);
    const say = (o) => ({ stdout: JSON.stringify(o) });
    if (fault === "awaiting") return say({ status: "awaiting_approval", ref: "req-1" });
    if (fault === "unknown") return say({ status: "dispatch_unknown", ref: "req-2" });
    const svm = payload.base64 !== undefined;
    if (op === "sendTx") return say({ status: "sent", ref: svm ? SVM_REF : HASH });
    const signed = (v) => say({ status: "signed", payload: typeof v === "string" ? v : b64(v) });
    if (svm) return signed(await (op === "signTx" ? key.svmTx(unb64(payload.base64)) : key.svmMessage(unb64(payload.base64))));
    if (op === "signTx") {
      const { value, gas, maxFeePerGas, maxPriorityFeePerGas, ...rest } = payload;
      return signed(await key.tx({ ...rest, value: BigInt(value), gas: BigInt(gas), maxFeePerGas: BigInt(maxFeePerGas), maxPriorityFeePerGas: BigInt(maxPriorityFeePerGas) }));
    }
    if (op === "signTypedData") return signed(await key.typed({ ...payload, message: ints(payload.message) }));
    return signed(await key.message(Buffer.from(payload)));
  });
}

const ALL = ["signTx", "sendTx", "signTypedData", "signMessage"];
const SVM_OPS = ["signTx", "sendTx", "signMessage"];
// declined and error are the SDK throwing; awaiting and unknown exist only where the provider has such an answer.
const BASE = ["wrong-account", "altered", "declined", "error"];
const PENDING = [...BASE, "awaiting", "unknown"];
const address = { evm: MINE.address, svm: SVM_ADDRESS };

for (const family of ["evm", "svm"]) {
  const ops = family === "evm" ? ALL : SVM_OPS;

  runSignerConformance({
    name: `coinbase-cdp ${family}`,
    family,
    ops,
    faults: BASE,
    make: counted((_f, call, key) => cdpAdapter({ family, client: cdpClient(call, key), address: address[family] })),
    stopped,
  });

  runSignerConformance({
    name: `privy ${family}`,
    family,
    ops,
    faults: BASE,
    make: counted((_f, call, key) => privyAdapter({ family, client: privyClient(call, key), walletId: "w1", address: address[family] })),
    stopped,
  });

  runSignerConformance({
    name: `turnkey ${family}`,
    family,
    ops: ops.filter((o) => o !== "sendTx"),
    faults: PENDING,
    make: counted((fault, call, key) => turnkeyAdapter({ family, client: turnkeyClient(fault, call, key), address: address[family], organizationId: "org-1" })),
    stopped,
  });

  runSignerConformance({
    name: `walletconnect ${family}`,
    family,
    ops: family === "evm" ? ["sendTx", "signTypedData", "signMessage"] : ["signTx", "signMessage"],
    faults: BASE,
    make: counted((_f, call, key) => walletConnectAdapter({ family, client: walletConnectClient(family, call, key) })),
    stopped,
  });

  runSignerConformance({
    name: `external-command ${family}`,
    family,
    ops,
    faults: PENDING,
    make: counted((fault, call, key) => externalCommandAdapter({ family, config: { address: address[family], ops, custody: "app", approval: "over-policy", chains: family === "evm" ? ["eip155:8453"] : ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], timeoutMs: 5000 }, run: fakeCommand(fault, call, key) })),
    stopped,
  });
}

/** A builder-fee revocation: one of the purposes that goes on while the owner's stop is on. */
const revocation = () => ({
  domain: { name: "HyperliquidSignTransaction", version: "1", chainId: 42161, verifyingContract: "0x0000000000000000000000000000000000000000" },
  types: { "HyperliquidTransaction:ApproveBuilderFee": [{ name: "hyperliquidChain", type: "string" }, { name: "maxFeeRate", type: "string" }, { name: "builder", type: "address" }, { name: "nonce", type: "uint64" }] },
  primaryType: "HyperliquidTransaction:ApproveBuilderFee",
  message: { hyperliquidChain: "Mainnet", maxFeeRate: "0%", builder: TO, nonce: 1 },
});

test("every provider gets the shared purpose check, and only an exempt request is signed while the kit is stopped", async () => {
  let asked = 0;
  const call = (run) => async (...args) => {
    asked += 1;
    return run(...args);
  };
  const client = () => keys();
  const built = [
    cdpAdapter({ family: "evm", client: cdpClient(call, client()), address: MINE.address }),
    privyAdapter({ family: "evm", client: privyClient(call, client()), walletId: "w1", address: MINE.address }),
    turnkeyAdapter({ family: "evm", client: turnkeyClient(undefined, call, client()), address: MINE.address, organizationId: "o" }),
    walletConnectAdapter({ family: "evm", client: walletConnectClient("evm", call, client()) }),
    externalCommandAdapter({ family: "evm", config: { address: MINE.address, ops: ALL, custody: "app", approval: "over-policy", chains: ["eip155:8453"], timeoutMs: 5000 }, run: fakeCommand(undefined, call, client()) }),
  ];
  for (const adapter of built) {
    const bare = await adapter.signTypedData(typedData(), { requestId: "job-2", intentDigest: "sha256:abc" });
    assert.equal(bare.status, "refused", `${adapter.id} without a purpose`);
    const wrong = await adapter.signTypedData(typedData(), ctxFor("signTx"));
    assert.equal(wrong.status, "refused", `${adapter.id} under another purpose`);
  }
  assert.equal(asked, 0);
  await stoppedHome(async () => {
    for (const adapter of built) {
      asked = 0;
      const held = await adapter.signTypedData(revocation(), { requestId: "job-3", intentDigest: "sha256:abc", purpose: "hyperliquid_builder_fee_approval", expect: { network: "Mainnet", recipient: TO, maxFeeRate: "0%" } });
      assert.equal(held.status, "refused", `${adapter.id}: no exemption named`);
      assert.equal(asked, 0);
      const let_ = await adapter.signTypedData(revocation(), { requestId: "job-4", intentDigest: "sha256:abc", purpose: "hyperliquid_builder_fee_approval", expect: { network: "Mainnet", recipient: TO, maxFeeRate: "0%" }, exempt: "hyperliquid_revoke" });
      assert.equal(let_.status, "signed", `${adapter.id}: ${let_.reason ?? ""}`);
      assert.equal(asked, 1);
    }
  });
});

test("a send that may have gone out is dispatch_unknown and is not repeated; a plain 4xx is a refusal", async () => {
  for (const build of [(client) => cdpAdapter({ family: "evm", client, address: MINE.address }), (client) => privyAdapter({ family: "evm", client, walletId: "w1", address: MINE.address })]) {
    for (const [error, status, by] of [[Object.assign(new Error("reset"), { code: "ECONNRESET" }), "dispatch_unknown"], [Object.assign(new Error("x"), { statusCode: 500, status: 500 }), "dispatch_unknown"], [Object.assign(new Error("x"), { statusCode: 403, status: 403, errorType: "policy_violation", code: "policy_violation" }), "refused", "policy"]]) {
      let asked = 0;
      const call = () => async () => {
        asked += 1;
        throw error;
      };
      const client = build === undefined ? null : { ...cdpClient(call, keys()), ...privyClient(call, keys()) };
      const result = await build(client).sendTx(evmTx(), ctxFor("sendTx"));
      assert.equal(result.status, status);
      if (by) assert.equal(result.by, by);
      assert.equal(asked, 1);
    }
  }
});

test("coinbase-cdp: its send names the network of every chain Coinbase sends on, refuses BNB Chain, and signs any of them", async () => {
  const asked = [];
  const client = cdpClient(
    (fn) => async (args) => {
      asked.push(args);
      return fn(args);
    },
    keys(),
  );
  const adapter = cdpAdapter({ family: "evm", client, address: MINE.address });
  const on = (op, chain) => ({ ...ctxFor(op), expect: { ...ctxFor(op).expect, chain } });
  for (const [chainId, network] of [[8453, "base"], [42161, "arbitrum"], [137, "polygon"], [1, "ethereum"], [10, "optimism"]]) {
    const sent = await adapter.sendTx(evmTx({ chainId }), on("sendTx", network));
    assert.equal(sent.status, "sent", `${network}: ${sent.reason ?? ""}`);
    assert.equal(asked.at(-1).network, network);
    assert.equal(asked.at(-1).transaction.to, TO);
  }
  const before = asked.length;
  const bnb = await adapter.sendTx(evmTx({ chainId: 56 }), on("sendTx", "bnb"));
  assert.equal(bnb.status, "refused");
  assert.match(bnb.reason, /does not send on chain 56; nothing was sent/);
  assert.equal(asked.length, before, "nothing was asked of Coinbase");
  for (const [chainId, chain] of [[56, "bnb"], [1, "ethereum"], [10, "optimism"]]) {
    const signed = await adapter.signTx(evmTx({ chainId }), on("signTx", chain));
    assert.equal(signed.status, "signed", `chain ${chainId}: ${signed.reason ?? ""}`);
    assert.equal(parseTransaction(signed.payload).chainId, chainId);
  }
  // What `wallet list` shows: every EVM chain the kit has, since each can be signed for.
  assert.deepEqual((await describeSigner(adapter)).chains, ["eip155:8453", "eip155:56", "eip155:42161", "eip155:137", "eip155:1", "eip155:10"]);
});

test("a sign-only request an outside wallet never answers is dispatch_unknown, not refused: it may have sent it itself", async () => {
  const eth = { family: "evm", tx: async () => evmTx() };
  const sol = { family: "svm", tx: async () => ({ transaction: await svmTransfer(SVM_ADDRESS) }) };
  const command = (family, run, timeoutMs) => externalCommandAdapter({ family, config: { address: address[family], ops: ["signTx", "signTypedData", "signMessage"], custody: "app", approval: "over-policy", chains: family === "evm" ? ["eip155:8453"] : ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], timeoutMs: 5000 }, run, timeoutMs });
  const killed = async () => {
    throw Object.assign(new Error("the signer command failed"), { name: "TimeoutError" });
  };
  const expired = () => async () => {
    throw new Error("Request expired. Please try again.");
  };
  for (const { family, tx } of [eth, sol]) {
    const adapters = {
      "external-command killed at its limit": command(family, killed),
      "external-command that never answers": command(family, () => new Promise(() => {}), 20),
      // WalletConnect signs a transaction only on Solana (on EVM it can only send, which is already held).
      ...(family === "svm" ? { "walletconnect request expired": walletConnectAdapter({ family, client: walletConnectClient(family, expired, keys(), {}) }) } : {}),
    };
    for (const [label, adapter] of Object.entries(adapters)) {
      const out = await adapter.signTx(await tx(), ctxFor("signTx", family));
      assert.equal(out.status, "dispatch_unknown", `${family} ${label}: ${JSON.stringify(out)}`);
    }
    // A text signature is nothing a wallet can broadcast: no answer there stays a refusal.
    if (family === "evm") assert.equal((await command(family, killed).signMessage(referral(), ctxFor("signMessage"))).status, "refused");
  }
});

test("a signer command that fails or answers unreadably on a sign or send is dispatch_unknown; a stated refusal stays one", async () => {
  const eth = { family: "evm", tx: async () => evmTx(), chain: "eip155:8453" };
  const sol = { family: "svm", tx: async () => ({ transaction: await svmTransfer(SVM_ADDRESS) }), chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" };
  const fails = (name) => async () => {
    throw Object.assign(new Error("the signer command failed"), { name });
  };
  const says = (stdout) => async () => ({ stdout });
  const unreadable = {
    CommandFailed: fails("CommandFailed"),
    BadAnswer: fails("BadAnswer"),
    "text that is not JSON": says("sent it, bye"),
    "an extra field": says('{"status":"signed","payload":"00","note":"x"}'),
    "no payload": says('{"status":"signed"}'),
  };
  for (const { family, tx, chain } of [eth, sol]) {
    const command = (run) => externalCommandAdapter({ family, config: { address: address[family], ops: ["signTx", "sendTx", "signMessage"], custody: "app", approval: "over-policy", chains: [chain], timeoutMs: 5000 }, run });
    for (const [label, run] of Object.entries(unreadable)) {
      const signed = await command(run).signTx(await tx(), ctxFor("signTx", family));
      assert.equal(signed.status, "dispatch_unknown", `${family} signTx, ${label}: ${JSON.stringify(signed)}`);
      const sent = await command(run).sendTx(await tx(), ctxFor("sendTx", family));
      assert.equal(sent.status, "dispatch_unknown", `${family} sendTx, ${label}: ${JSON.stringify(sent)}`);
    }
    const no = command(says('{"status":"refused","by":"policy","reason":"over my limit"}'));
    for (const out of [await no.signTx(await tx(), ctxFor("signTx", family)), await no.sendTx(await tx(), ctxFor("sendTx", family))]) {
      assert.deepEqual([out.status, out.by], ["refused", "policy"], `${family}: ${JSON.stringify(out)}`);
    }
    // A text signature is nothing a wallet can broadcast: a failed command there stays a refusal.
    if (family === "evm") assert.equal((await command(fails("CommandFailed")).signMessage(referral(), ctxFor("signMessage"))).status, "refused");
  }
});

test("limits are read back from the provider, and say so when they could not be", async () => {
  const call = (run) => run;
  const read = [
    cdpAdapter({ family: "evm", client: cdpClient(call, keys()), address: MINE.address }),
    privyAdapter({ family: "evm", client: privyClient(call, keys()), walletId: "w1", address: MINE.address }),
    turnkeyAdapter({ family: "evm", client: turnkeyClient(undefined, call, keys()), address: MINE.address, organizationId: "o" }),
  ];
  for (const adapter of read) {
    const [limit] = (await adapter.capabilities()).limits;
    assert.equal(limit.enforcedBy, "provider");
    assert.ok(limit.readAt, adapter.id);
  }
  const broken = turnkeyAdapter({ family: "evm", client: { getPolicies: async () => Promise.reject(leaky()) }, address: MINE.address, organizationId: "o" });
  const [limit] = (await broken.capabilities()).limits;
  assert.match(limit.value, /not confirmed/);
  assert.equal(limit.readAt, undefined);
});

test("a dead WalletConnect session: needs-auth, and nothing is asked of the wallet", async () => {
  let session = Math.floor(Date.now() / 1000) + 3600;
  let asked = 0;
  const client = walletConnectClient("evm", () => async () => (asked += 1), keys(), {});
  const live = client.session.getAll()[0];
  const adapter = walletConnectAdapter({ family: "evm", client });
  assert.equal(await adapter.status(), "ready");
  live.expiry = 1;
  assert.equal(await adapter.status(), "needs-auth");
  const result = await adapter.signMessage(referral(), ctxFor("signMessage"));
  assert.equal(result.status, "refused");
  assert.equal(asked, 0);
  assert.ok(session > 0);
  assert.ok(isRefusal(walletConnectAdapter({ family: "evm", client })));
});

const SECRET = "test-only-credential-MARKER-9f3a";
const FULL_ENV = {
  CDP_API_KEY_ID: "key-id",
  CDP_API_KEY_SECRET: SECRET,
  CDP_WALLET_SECRET: SECRET,
  SATO_AGENT_CDP_EVM_ADDRESS: MINE.address,
  PRIVY_APP_ID: "app",
  PRIVY_APP_SECRET: SECRET,
  PRIVY_AUTHORIZATION_KEY: SECRET,
  SATO_AGENT_PRIVY_EVM_WALLET_ID: "w1",
  TURNKEY_API_PUBLIC_KEY: "pub",
  TURNKEY_API_PRIVATE_KEY: SECRET,
  TURNKEY_ORGANIZATION_ID: "org",
  SATO_AGENT_TURNKEY_EVM_ADDRESS: MINE.address,
  SATO_AGENT_WC_PROJECT_ID: "project",
};

test("a missing optional package is named, with the command that installs it", async () => {
  const absent = async () => {
    throw Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" });
  };
  for (const [id, pkg] of [["coinbase-cdp", "@coinbase/cdp-sdk"], ["privy", "@privy-io/node"], ["turnkey", "@turnkey/sdk-server"], ["walletconnect", "@walletconnect/sign-client"]]) {
    const result = await openProvider(id, "evm", { env: FULL_ENV, load: absent, argv: [] });
    assert.ok(isRefusal(result), id);
    assert.deepEqual(result.missing, ["package"], id);
    assert.ok(result.reason.includes(`npm install -g ${pkg}@`), result.reason);
    assert.equal(result.reason.includes(SECRET), false);
  }
  // As installed: the kit depends on none of them, so choosing one here is the same refusal.
  Object.assign(process.env, FULL_ENV);
  try {
    const result = await resolveSigner({ chain: "base" }, { signer: "coinbase-cdp" });
    assert.ok(isRefusal(result));
    assert.match(result.reason, /@coinbase\/cdp-sdk/);
  } finally {
    for (const name of Object.keys(FULL_ENV)) delete process.env[name];
  }
});

test("missing settings are named; a credential on the command line is refused", async () => {
  for (const id of providerIds()) {
    const result = await openProvider(id, "evm", { env: {}, argv: [] });
    assert.ok(isRefusal(result), id);
  }
  for (const open of [openCdp, openPrivy, openTurnkey]) {
    const result = await open("evm", { env: FULL_ENV, argv: ["node", "sato-agent", `--x=${SECRET}`], load: async () => assert.fail("loaded") });
    assert.ok(isRefusal(result));
    assert.deepEqual(result.missing, ["credentials"]);
    assert.equal(JSON.stringify(result).includes(SECRET), false);
  }
});

test("no credential appears in a refusal, a description or anything written out, when the provider's errors quote it", async () => {
  const boom = () => Promise.reject(Object.assign(new Error(`rejected ${SECRET}`), { name: SECRET, statusCode: 401, status: 401 }));
  const bad = () =>
    new Proxy(function () {}, {
      get: (_t, p) => (p === "then" ? undefined : bad()),
      apply: () => boom(),
      construct: () => ({ evm: { getAccount: boom }, wallets: () => ({ get: boom }), apiClient: () => ({ getWhoami: boom }) }),
    });
  const written = [];
  const real = [process.stdout.write, process.stderr.write, console.log, console.error, console.warn];
  const results = [];
  process.stderr.write = (s) => (written.push(String(s)), true);
  console.log = console.error = console.warn = (...a) => written.push(a.join(" "));
  try {
    for (const id of ["coinbase-cdp", "privy", "turnkey", "walletconnect"]) results.push(await openProvider(id, "evm", { env: { ...FULL_ENV, SATO_AGENT_WC_DIR: mkdtempSync(join(tmpdir(), "wc-")) }, argv: [], load: async () => ({ CdpClient: bad(), PrivyClient: bad(), Turnkey: bad(), SignClient: { init: boom } }) }));
    const failing = privyClient(() => boom, keys());
    failing.wallets().get = boom;
    const adapter = privyAdapter({ family: "evm", client: failing, walletId: "w1", address: MINE.address });
    results.push(await adapter.signTx(evmTx(), ctxFor("signTx")), await adapter.sendTx(evmTx(), ctxFor("sendTx")), await adapter.capabilities(), await describeSigner(adapter));
  } finally {
    [process.stdout.write, process.stderr.write, console.log, console.error, console.warn] = real;
  }
  assert.equal(JSON.stringify([results, written]).includes(SECRET), false);
});

function configFile(entry, mode = 0o600) {
  const path = join(mkdtempSync(join(tmpdir(), "sato-extcfg-")), "signer.json");
  writeFileSync(path, JSON.stringify({ evm: entry }));
  chmodSync(path, mode);
  return { SATO_AGENT_EXTERNAL_SIGNER: path, PATH: process.env.PATH, HOME: process.env.HOME, NOT_LISTED: SECRET };
}

function script(body) {
  const path = join(mkdtempSync(join(tmpdir(), "sato-extcmd-")), "signer.mjs");
  writeFileSync(path, `let input = ""; process.stdin.on("data", (d) => (input += d)); process.stdin.on("end", () => { ${body} });`);
  return path;
}

test("external-command: a real process gets the request and only the listed environment; anything extra it says is refused", async () => {
  const open = async (body, more = {}) => {
    const env = configFile({ command: [process.execPath, script(body)], address: MINE.address, ops: ["signMessage", "sendTx"], ...more });
    return openProvider("external-command", "evm", { env });
  };
  const clean = await open(`const q = JSON.parse(input); console.log(JSON.stringify({ status: "refused", by: "adapter", reason: [q.schema, q.op, q.requestId, process.env.NOT_LISTED ? "leaked" : "clean"].join(" ") }))`);
  assert.equal((await clean.signMessage(referral(), ctxFor("signMessage"))).reason, "sato-agent.signer-command/v1 signMessage job-1 clean");

  for (const body of [`console.log('debug'); console.log('{"status":"sent","ref":"x"}')`, `console.log('{"status":"sent","ref":"x","note":1}')`, `process.exit(1)`]) {
    const adapter = await open(body);
    assert.equal((await adapter.signMessage(referral(), ctxFor("signMessage"))).status, "refused", body);
    assert.equal((await adapter.sendTx(evmTx(), ctxFor("sendTx"))).status, "dispatch_unknown", body);
  }

  const missing = await openProvider("external-command", "evm", { env: configFile({ command: ["/nonexistent/signer"], address: MINE.address, ops: ["sendTx"] }) });
  assert.equal((await missing.sendTx(evmTx(), ctxFor("sendTx"))).status, "refused", "a command that never ran sent nothing");
});

test("external-command: a settings file others can write, a relative program or a key in the command is refused", () => {
  const good = { command: ["/bin/true"], address: MINE.address, ops: ["sendTx"] };
  assert.equal(readConfig("evm", configFile(good)).status, undefined);
  assert.equal(readConfig("evm", configFile(good, 0o666)).status, "refused");
  for (const change of [{ command: ["signer"] }, { command: "/bin/true" }, { command: ["/bin/true", SECRET_LIKE[0]] }, { command: ["/bin/true", "token=abcdefgh1234"] }, { extra: 1 }, { ops: ["signEverything"] }, { chains: ["eip155:999999"] }, { address: "nope" }]) {
    const result = readConfig("evm", configFile({ ...good, ...change }));
    assert.equal(result.status, "refused", JSON.stringify(change));
    assert.equal(result.reason.includes(SECRET_LIKE[0]), false);
  }
});

test("the choice of signer: the owner's saved choice, which the environment cannot override; before one, the environment names and nothing more", async () => {
  const local = { id: "local", address: null, from: "default" };
  assert.deepEqual(chosenSigner("evm", {}), local);
  assert.deepEqual(chosenSigner("evm", { SATO_AGENT_SIGNER: "turnkey" }), { id: "turnkey", address: null, from: "environment" });
  assert.deepEqual(chosenSigner("evm", { SATO_AGENT_SIGNER: "turnkey", SATO_AGENT_SIGNER_EVM: "local" }), local);
  (await import("../src/wallet.js")).initWallet(); // a choice is saved under the folder's seal
  storeSigner("evm", "privy", MINE.address);
  assert.deepEqual(chosenSigner("evm", { SATO_AGENT_SIGNER: "turnkey", SATO_AGENT_SIGNER_EVM: "walletconnect" }), { id: "privy", address: MINE.address, from: "saved" });
  assert.deepEqual(chosenSigner("svm", { SATO_AGENT_SIGNER: "turnkey" }), { id: "local", address: null, from: "saved" });
  const result = await resolveSigner({ chain: "base" });
  assert.ok(isRefusal(result), "the saved choice is not ready here, so nothing else signs");
  assert.match(result.reason, /privy/);
  storeSigner("evm", "local");
  assert.deepEqual(chosenSigner("evm", { SATO_AGENT_SIGNER: "turnkey" }), { id: "local", address: null, from: "saved" });
});

test("wallet use: the owner approves the change, the list shows it with its address, and no credential is printed", () => {
  const home = mkdtempSync(join(tmpdir(), "sato-walletcli-"));
  const account = privateKeyToAccount(generatePrivateKey()).address;
  const env = { ...configFile({ command: [process.execPath, script("process.exit(1)")], address: account, ops: ["sendTx"] }), HOME: home, SATO_AGENT_HOME: join(home, "agent"), NODE_OPTIONS: process.env.NODE_OPTIONS ?? "", PRIVY_APP_SECRET: SECRET, CDP_API_KEY_SECRET: SECRET };
  const bin = fileURLToPath(new URL("../bin/sato-agent.js", import.meta.url));
  const printed = [];
  const run = (...args) => {
    const r = spawnSync(process.execPath, [bin, ...args, "--json"], { env, encoding: "utf8", timeout: 60_000 });
    printed.push(r.stdout, r.stderr);
    return { code: r.status, doc: JSON.parse(r.stdout) };
  };
  const chosen = () => run("wallet", "list").doc.chosen.evm;
  // With no wallet here yet there is nothing to save a choice under: said before the owner is asked for anything.
  const early = run("wallet", "use", "external-command", "evm");
  assert.equal(early.code, 1, JSON.stringify(early.doc));
  assert.match(early.doc.sato_agent.error.message, /sato-agent init/);
  assert.equal(run("init").code, 0);

  const asked = run("wallet", "use", "external-command", "evm");
  assert.equal(asked.code, 5, JSON.stringify(asked.doc));
  assert.equal(chosen().id, "local", "nothing changes before the owner's yes");
  assert.equal(asked.doc.needs_approval.code, null, "JSON output withholds the code");
  const [code] = Object.keys(JSON.parse(readFileSync(join(home, "agent", "approvals.json"), "utf8")));
  const used = run("wallet", "use", "external-command", "evm", "--approve", code);
  assert.equal(used.code, 0, JSON.stringify(used.doc));
  assert.equal(used.doc.address, account);
  assert.equal(used.doc.commands_use_choice, true);
  assert.deepEqual(chosen(), { id: "external-command", address: account, from: "saved" });
  const row = run("wallet", "list").doc.signers.find((s) => s.id === "external-command" && s.family === "evm");
  assert.equal(row.address, account);
  assert.equal(run("wallet", "use", "nobody", "evm").code, 2);
  assert.equal(printed.join("").includes(SECRET), false);
});
