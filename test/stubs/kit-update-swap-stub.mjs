// Test only: stands in for src/swap/run.js in a spawned CLI. It hands the REAL src/kit-update.js a Sato Hub answer as if its
// signature had just verified (verifiedKitUpdate is what the real swap paths call at that point), then stops the swap.
// SATO_STUB_KIT picks where the swap stops:
//   before_display  refused right after the verified answer, before the swap's lines are printed (exit 3)
//   at_execute      the swap's lines (the notice included) are printed, then signing is refused (exit 3)
import { Refused } from "../../src/errors.js";
import { verifiedKitUpdate, noteKitUpdate } from "../../src/kit-update.js";
import { kitUpdateLine } from "../../src/text.js";

const mode = process.env.SATO_STUB_KIT || "before_display";
const ANSWER = {
  kit_update: {
    min_version: "99.0.0",
    your_version: "0.6.2",
    reason: "Sato Agent kit below 99.0.0 refuses Solana routes through venues Jupiter added since October.",
    how: "Update with the install steps at https://github.com/satohubai/sato-agent (sato-agent 99.0.0 or later).",
  },
};
const refusal = { rule: "solana_swap.jupiter_instruction_unrecognized", message: "the route has an instruction this kit does not recognise (stub)" };

export const swapLines = (d) => ["Swap: 11 USDC for SOL (stub)", ...(d.kit_update ? [kitUpdateLine(d.kit_update)] : [])];
export const describeToken = async () => ({});
export const renderTokenCard = () => [];

export async function runSwap() {
  noteKitUpdate(null);
  const kit_update = verifiedKitUpdate(ANSWER);
  if (mode === "before_display") throw new Refused([refusal]);
  return {
    prepared: {
      display: { chain: "solana", buy: { asset: "SOL" }, sato_fee: {}, confirm_reasons: [], kit_update },
      execute: async () => {
        throw new Refused([refusal]);
      },
    },
  };
}
