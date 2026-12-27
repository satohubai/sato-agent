// Test only: stands in for src/swap/run.js in a spawned CLI. SATO_STUB_SWAP picks what the swap does:
//   confirm   (default) the swap is signed and confirmed
//   pending   signed but not confirmed (Pending, exit 4)
//   approval  needs the owner's approval (NeedsApproval, exit 5)
//   fail      an error before anything is signed (exit 1)
//   sent      the swap is signed and sent, then the ledger cannot be written (exit 1)
//   cost      confirmed, and it paid a one-time cost
//   sale      confirmed: a token sold for USDC on Solana, whose check found the one-time cost in SATO_STUB_COST (lamports; none when unset)
import { NeedsApproval, Pending } from "../../src/errors.js";
import { record } from "../../src/ledger.js";

const mode = process.env.SATO_STUB_SWAP || "confirm";

export const swapLines = () => ["Swap: 1 USDC for ETH (stub)"];
export const describeToken = async () => ({});
export const renderTokenCard = () => [];

export async function runSwap() {
  if (mode === "approval") throw Object.assign(new NeedsApproval({ cmd: "swap", chain: "base" }, { code: "deadbeef", expires_at: "2026-10-12T00:00:00.000Z" }), { fee_line: "The fee (stub).", one_time_cost_line: "What it may also cost (stub)." });
  if (mode === "fail") throw new Error("the quote failed (stub)");
  const cost = process.env.SATO_STUB_COST;
  const display = mode === "sale"
    ? { chain: "solana", sell: { asset: "WIF", amount: "10" }, buy: { asset: "USDC", minimum: "1" }, sato_fee: { bps: 75 }, simulation: { ...(cost ? { one_time_cost_lamports: cost } : {}) }, confirm_reasons: [] }
    : { chain: "base", buy: { asset: "ETH" }, sato_fee: {}, confirm_reasons: [] };
  return {
    prepared: {
      display,
      execute: async () => {
        if (mode === "sent") {
          record({ kind: "swap", status: "signed", chain: "base", usd: 1 });
          throw Object.assign(new Error("EACCES: permission denied, open 'ledger.jsonl'"), { code: "EACCES" });
        }
        if (mode === "pending") throw new Pending("Signed but not confirmed (stub).", { explorer: "https://basescan.org/tx/0x1" });
        return { explorer: "https://basescan.org/tx/0xabc", tx: "0xabc", ...(mode === "cost" ? { one_time_cost: "One-time cost: 0.001 SOL (stub)." } : {}) };
      },
    },
  };
}
