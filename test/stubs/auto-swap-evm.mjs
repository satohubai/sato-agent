// Test only: src/swap/evm.js with the venue replaced. A sale of USDC for ETH is quoted at $2,500 and "sending" it appends a line to
// SATO_TEST_AUTO_SWAPS; nothing is signed.
import { appendFileSync } from "node:fs";

export * from "../../src/swap/evm.js";

export const kyberPublicOut = async () => null;

export async function planAndVerifyBaseSwap() {
  const quoted = 4_000_000_000_000_000n; // 0.004 ETH for 10 USDC
  const router = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
  return {
    verified: true,
    venue: "kyberswap",
    route_id: "rt_test",
    receipt_url: null,
    from: "USDC",
    to: "ETH",
    token_in: { symbol: "USDC", decimals: 6, native: false },
    token_out: { symbol: "ETH", decimals: 18, native: true },
    amount_in: 10_000_000n,
    quoted_out: quoted,
    min_out: (quoted * 99n) / 100n,
    slippage_bps: 100,
    usd: 10,
    router,
    approval: { needed: true, spender: router, amount: 10_000_000n },
    fee: { bps: 15, recipient: "0xcEE53Eb001d4d1743EF9df333Dcf45bC38622bE9", disclosure: "fee sentence" },
    simulation: { source: "eth_simulateV1", in_delta: -10_000_000n, out_delta: quoted },
  };
}

export async function executeBaseSwap(plan) {
  appendFileSync(process.env.SATO_TEST_AUTO_SWAPS, `${plan.amount_in}\n`);
  return { tx: "0xabc", explorer: "https://basescan.org/tx/0xabc" };
}
