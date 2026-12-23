// The commands that look something up for the owner and sign nothing: `token`, `check` and `recommend`.

import { checkBuilds, renderReceipts } from "../build-check.js";
import { chainKeys, isKnownChain, orList } from "../chains.js";
import { PlainError, Refused, UsageError } from "../errors.js";
import { evmChainFor } from "../policy.js";
import { normalizeCluster } from "../receipts.js";
import { checkInstall, recommend } from "../satohub.js";
import { describeToken, renderTokenCard } from "../swap/run.js";
import { clean, cleanBody, cleanStrings } from "../text.js";
import { flags, out } from "./io.js";
import { CHAIN_ALL } from "./usage.js";

/** Sato Hub's answer, or an error when its tool said that it failed: a failure is not shown as an answer. */
function answered(r) {
  if (r.isError) throw new Error(`Sato Hub could not answer this: ${clean(r.text || "no reason given", 300)}`);
  return r;
}

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "token": {
      const input = rest[0];
      if (!input || rest.length > 1) throw new UsageError(`token <address|mint|link> [--chain ${CHAIN_ALL}]`);
      const chain = flags.chain === undefined ? undefined : flags.chain.toLowerCase();
      if (chain !== undefined && !isKnownChain(chain)) throw new UsageError(`--chain must be ${orList(chainKeys())}`);
      // A bare 0x address is on the bot's own EVM chain (the owner's policy); a bot that works on several EVM chains must say which.
      let evmHint;
      if (chain === undefined && /^0x[0-9a-fA-F]{40}$/.test(input.trim())) {
        try {
          evmHint = evmChainFor(undefined);
        } catch (err) {
          if (err instanceof Refused) throw err;
          throw new UsageError(`${err.message} (a 0x address is on one of them)`);
        }
      }
      const card = await describeToken(input, { chain, evmChain: evmHint });
      if (flags.json) {
        // Names, symbols and resolver fields are outside text: cleaned. Sato Hub's evidence text keeps its lines (control characters dropped).
        const { sato_hub_check: hubCheck, ...rest2 } = card;
        return out("", { ...cleanStrings(rest2), sato_hub_check: { ...cleanStrings({ ...hubCheck, text: undefined }), text: cleanBody(hubCheck.text ?? "") } });
      }
      console.log(renderTokenCard(card).join("\n"));
      return;
    }
    case "check": {
      const command = rest.join(" ");
      if (!command) throw new UsageError('check "<install command>" [--cluster mainnet-beta|devnet] [--skip-check]');
      const cluster = normalizeCluster(flags.cluster);
      if (!cluster) throw new UsageError("--cluster must be mainnet-beta or devnet");
      // 1. Build receipts, read from Solana: no key, no call to Sato Hub. They describe; they never change the exit code.
      const report = await checkBuilds(command, { cluster });
      // 2. Then Sato Check's own text, as before (unless --skip-check).
      let hub = null;
      let hubError = null;
      if (!flags["skip-check"]) {
        try {
          hub = answered(await checkInstall(command));
        } catch (err) {
          hubError = err;
        }
      }
      if (flags.json) {
        // Receipt fields and RPC errors come from the chain: clean every string (JSON does not escape bidi or U+2028).
        // When Sato Hub did not answer, the error thrown below ends the run and joins this same document.
        out("", { ...cleanStrings(report), sato_hub_check: hub ? (hub.structured ?? { text: hub.text }) : null, ...(hubError ? { sato_hub_check_error: clean(hubError.message, 500) } : {}) });
      } else {
        console.log(renderReceipts(report));
        if (hub) console.log(`\nSato Check (what this install does with keys and money; dated evidence):\n${hub.text}`);
      }
      if (hubError) throw hubError; // as before: Sato Hub unreachable is an error (exit 1)
      return;
    }
    case "recommend": {
      const goal = rest.join(" ");
      if (!goal) throw new UsageError('recommend "<goal>" [--chain <chain>]');
      const r = answered(await recommend(goal, flags.chain));
      // A recommendation is its slots. An answer without them is not an empty recommendation.
      if (!Array.isArray(r.structured?.slots)) throw Object.assign(new PlainError("Sato Hub's answer has no list of slots, so it is not shown as a recommendation."), { code: "unexpected_answer" });
      return out(r.text, r.structured);
    }
  }
}
