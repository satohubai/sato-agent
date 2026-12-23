// Test only: a wallet that is not the kit's, run by the external-command signer as its command. It holds throwaway keys given in
// TEST_OUTSIDE_EVM_KEY (0x hex) and TEST_OUTSIDE_SVM_KEY (base64 of 32 bytes), appends one line per request to TEST_SIGNER_LOG,
// and does what TEST_SIGNER_MODE says: "" signs, "wrong" signs with another key, "awaiting" and "unknown" answer that way.
// A "lookup" answers TEST_SIGNER_LOOKUP (JSON), or that the owner declined.
import { appendFileSync, readFileSync } from "node:fs";
import { createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction } from "@solana/kit";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const req = JSON.parse(readFileSync(0, "utf8"));
const mode = process.env.TEST_SIGNER_MODE || "";
appendFileSync(process.env.TEST_SIGNER_LOG, `${req.family} ${req.op}${req.payload?.ref ? ` ${req.payload.ref}` : ""}\n`);

// TEST_SIGNER_IDS: one line per request with its request id. TEST_SIGNER_KILL_AT=N: at the Nth request the kit that asked is
// killed before it hears anything (an interrupted run).
if (process.env.TEST_SIGNER_IDS) appendFileSync(process.env.TEST_SIGNER_IDS, `${req.family} ${req.op} ${req.requestId}\n`);
if (process.env.TEST_SIGNER_KILL_AT && readFileSync(process.env.TEST_SIGNER_LOG, "utf8").trim().split("\n").length === Number(process.env.TEST_SIGNER_KILL_AT)) {
  process.kill(process.ppid, "SIGKILL");
  process.exit(1);
}

const say = (answer) => process.stdout.write(JSON.stringify(answer));

async function evm() {
  const account = privateKeyToAccount(mode === "wrong" ? generatePrivateKey() : process.env.TEST_OUTSIDE_EVM_KEY);
  const p = req.payload;
  if (req.op === "signTypedData") return account.signTypedData(p);
  if (req.op === "signMessage") return account.signMessage({ message: p });
  const big = ["value", "gas", "maxFeePerGas", "maxPriorityFeePerGas", "gasPrice"];
  const tx = Object.fromEntries(Object.entries(p).filter(([k]) => k !== "from").map(([k, v]) => [k, big.includes(k) && v !== undefined ? BigInt(v) : v]));
  return account.signTransaction(tx);
}

async function svm() {
  const signer = mode === "wrong" ? await generateKeyPairSigner() : await createKeyPairSignerFromPrivateKeyBytes(Buffer.from(process.env.TEST_OUTSIDE_SVM_KEY, "base64"));
  const tx = getTransactionDecoder().decode(Buffer.from(req.payload.base64, "base64"));
  // another key is not one of the transaction's signers: its signature takes the fee payer's place, as a wrong wallet's would
  const signed = mode === "wrong" ? { ...tx, signatures: { [Object.keys(tx.signatures)[0]]: new Uint8Array(64).fill(7) } } : await partiallySignTransaction([signer.keyPair], tx);
  return Buffer.from(getTransactionEncoder().encode(signed)).toString("base64");
}

if (req.op === "lookup") say(process.env.TEST_SIGNER_LOOKUP ? JSON.parse(process.env.TEST_SIGNER_LOOKUP) : { status: "refused", by: "owner", reason: "declined in the other wallet" });
else if (mode === "awaiting") say({ status: "awaiting_approval", ref: "req-1" });
else if (mode === "unknown") say({ status: "dispatch_unknown" });
else say({ status: "signed", payload: req.family === "evm" ? await evm() : await svm() });
