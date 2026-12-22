// Child process for the interleaved-writes test in test/reconcile.test.js.
//   spend      reserves $0.01 a hundred times, and finishes none of them
//   reconcile  runs `reconcile` over and over until `spend` is done, against a chain on which every recorded transaction reverted
import { DEFAULT_EVM_CHAIN, evmChain } from "../src/chains.js";
import { read, record } from "../src/ledger.js";
import { reconcile } from "../src/reconcile.js";
import { snapshot } from "../src/integrity.js";

const FINAL = "0x" + "f".repeat(64);
if (process.argv[2] === "spend") {
  for (let i = 0; i < 100; i++) {
    const id = `worker-${i}`;
    record({ id, kind: "send", status: "submitted", chain: DEFAULT_EVM_CHAIN, usd: 0.01 });
    record({ id, status: "signed", tx: "0x" + String(i).padStart(64, "a"), tx_nonce: i });
    await new Promise((r) => setTimeout(r, 1));
  }
} else {
  const from = snapshot().wallet.evm;
  const evm = () => ({
    getChainId: async () => evmChain(DEFAULT_EVM_CHAIN).chainId,
    getTransactionReceipt: async ({ hash }) => ({ transactionHash: hash, from, status: "reverted", blockNumber: 5n, blockHash: FINAL }),
    getBlock: async ({ blockNumber }) => ({ number: blockNumber ?? 100n, hash: FINAL, timestamp: 1n }),
  });
  let resolved = 0;
  const until = Date.now() + 60_000;
  while (resolved < 100 && Date.now() < until) resolved += (await reconcile({ evm })).resolved;
  process.exit(resolved === 100 && read().rows.filter((r) => r.reconciled && r.id.startsWith("worker-")).length === 100 ? 0 : 1);
}
