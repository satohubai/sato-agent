// Trading: `perps` (Hyperliquid).

import { NeedsApproval, UsageError } from "../errors.js";
import { perpsClose, perpsCloseExitCode, perpsCloseLines, perpsClosePreviewLines, perpsOpen, perpsOpenLines, perpsOpenPreviewLines, perpsOrders, perpsOrdersLines, perpsPositions, perpsPositionsLines } from "../perps/run.js";
import { perpsEnable, perpsEnableLines, perpsRevoke, perpsRevokeLines, perpsSetup, perpsStatus, perpsStatusLines } from "../perps/setup.js";
import { PERPS_SETUP_USAGE } from "../perps/terms.js";
import { raiseAnnouncement } from "./policy-text.js";
import { flags, machine, out, say } from "./io.js";

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "perps": {
      // Perps on Hyperliquid (opt-in, any agent running the kit, a Grok Bot included, at its owner's request): owner setup, status and revoke (src/perps/setup.js); open, close,
      // close-all and the read-only orders and positions (src/perps/run.js).
      if (rest[0] === "setup") {
        // Spending limits are `policy set`'s: a flag this command would drop is refused, never ignored.
        const other = ["per-tx", "per-day", "chains", "perps"].filter((f) => flags[f] !== undefined);
        if (other.length) throw new UsageError(`perps setup sets perps only, not ${other.map((f) => `--${f}`).join(", ")}: the owner changes those with \`policy set\`. ${PERPS_SETUP_USAGE}`);
        let announce = null;
        const tell = { by: "agent", action: "tell_owner", args: null, message: "Tell the owner now, in the words of `announce`." };
        let saved = false;
        const onLimits = ({ saved: wrote, queued }) => {
          saved = wrote;
          announce = queued.length ? raiseAnnouncement(queued) : null;
          // Kept in the --json document whatever the second step does.
          if (machine) machine.set({ limits_saved: wrote, queued, ...(announce ? { announce } : {}) });
          if (wrote) say([`Step 1 of 2: the perps limits are saved.`, ...queued.map((q) => `  ${q.change}: takes effect at ${q.effective_at}`), ...(announce ? [`Tell the owner now, in these words: "${announce}"`] : [])].join("\n"));
        };
        let r;
        try {
          r = await perpsSetup({
            values: { perpMarkets: flags["perp-markets"], perpMaxOrder: flags["perp-max-order"], perpMaxDay: flags["perp-max-day"], perpMaxLeverage: flags["perp-max-leverage"], perpMaxOrdersPerDay: flags["perp-max-orders-per-day"], swapSlippageBps: flags["swap-slippage-bps"] },
            keyDays: flags["key-days"],
            approve: flags.approve ?? null,
            onLimits,
          });
        } catch (e) {
          if (saved || e instanceof NeedsApproval) say(`next: run the same \`perps setup\` command again${e instanceof NeedsApproval ? " with --approve and the code, after the owner's yes" : " once what is said below is settled"}. It resumes where it stopped.`);
          throw e;
        }
        return out(perpsEnableLines(r).join("\n"), { ...r, ...(announce ? { announce } : {}) }, announce ? { next: tell } : undefined);
      }
      if (rest[0] === "enable") {
        const r = await perpsEnable({ approve: flags.approve ?? null, keyDays: flags["key-days"] });
        return out(perpsEnableLines(r).join("\n"), r);
      }
      if (rest[0] === "status") {
        const s = await perpsStatus();
        return out(perpsStatusLines(s).join("\n"), s);
      }
      if (rest[0] === "revoke") {
        const r = await perpsRevoke();
        // Every step is tried and reported, and the exit code stays 0: in JSON, a step Hyperliquid did not confirm is never `ok`.
        const open = r.problems.length > 0 || [r.builder_fee, r.venue_key].some((s) => /^not confirmed/i.test(s ?? ""));
        return out(perpsRevokeLines(r).join("\n"), r, open ? { unconfirmed: true, code: "not_all_confirmed", message: "Not every step of the revoke is confirmed. `builder_fee`, `venue_key` and `problems` say which.", next: { by: "agent", action: "check_outcome", args: ["perps", "status", "--json"], message: "This command only looks. Tell the owner which steps are not confirmed." } } : undefined);
      }
      // --dry-run reaches here only for open and close (src/commands.js); close-all, setup, enable and revoke refuse it first.
      const dryRun = Boolean(flags["dry-run"]);
      if (rest[0] === "open") {
        const r = await perpsOpen({ market: flags.market, side: flags.side, size: flags.size, leverage: flags.leverage, slippageBps: flags["slippage-bps"] }, { approve: flags.approve ?? null, dryRun });
        return out((dryRun ? perpsOpenPreviewLines(r) : perpsOpenLines(r)).join("\n"), r);
      }
      if (rest[0] === "close" || rest[0] === "close-all") {
        if (dryRun) {
          const r = await perpsClose({ market: flags.market ?? null, all: rest[0] === "close-all", slippageBps: flags["slippage-bps"] }, { dryRun });
          return out(perpsClosePreviewLines(r).join("\n"), r);
        }
        const r = await perpsClose({ market: flags.market ?? null, all: rest[0] === "close-all", slippageBps: flags["slippage-bps"] });
        // A target that did not fill (not sent, refused, rejected, partly filled) is never exit 0, in --json mode too.
        process.exitCode = perpsCloseExitCode(r) || process.exitCode;
        return out(perpsCloseLines(r).join("\n"), r, { code: "not_all_closed", message: "Not every position was closed. `closed` says what happened to each one." });
      }
      if (rest[0] === "orders") {
        const r = await perpsOrders();
        return out(perpsOrdersLines(r).join("\n"), r);
      }
      if (rest[0] === "positions") {
        const r = await perpsPositions();
        return out(perpsPositionsLines(r).join("\n"), r);
      }
      throw new UsageError(PERPS_SETUP_USAGE + " | perps enable --key-days <1-180> [--approve <code>] | perps status | perps revoke | perps open --market <BTC> --side <buy|sell> --size <n> --leverage <n> [--slippage-bps <n>] [--dry-run] | perps close --market <BTC> [--dry-run] | perps close-all | perps orders | perps positions");
    }
  }
}
