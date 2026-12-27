// What `help` says about perps, and the constants it says it with. This file imports nothing and can sign nothing.

/**
 * Mainnet writes: on since v0.6.5 (the owner's go, 2026-12-19; notes/perps-mainnet-flip.md). The one switch: false refuses every
 * mainnet signature and send (hl_mainnet_disabled), reads are never affected. Testnet is chosen with SATO_AGENT_HL_TESTNET=1.
 */
export const HL_MAINNET_ENABLED = true;

/**
 * THE builder fee (owner ruling 2026-12-07: 5 bps), in tenths of a basis point: Hyperliquid's order `f` ("f is the size of
 * the fee in tenths of a basis point", exchange-endpoint docs; "a value of 10 means 1 basis point", builder-codes docs).
 * Every other fee value here is derived from this one.
 */
export const HL_BUILDER_TENTHS_BPS = 50;

/** Tenths of a basis point → Hyperliquid's percent string (1 bp = 0.01%, so tenths / 1000 percent): 50 → "0.05%", 10 → "0.01%". */
export function tenthsBpsToPercent(tenths) {
  if (!Number.isSafeInteger(tenths) || tenths < 0) throw new TypeError("tenths of a bp must be a whole number ≥ 0");
  const digits = String(tenths).padStart(4, "0");
  const frac = digits.slice(-3).replace(/0+$/, "");
  return `${Number(digits.slice(0, -3))}${frac ? `.${frac}` : ""}%`;
}

/** The exact rate the owner approves (Hyperliquid's `maxFeeRate`, "a percent string; e.g. "0.001%""): "0.05%". "0%" revokes. */
export const HL_BUILDER_MAX_FEE_RATE = tenthsBpsToPercent(HL_BUILDER_TENTHS_BPS);

/** Which Hyperliquid network this build trades on, from HL_MAINNET_ENABLED (never typed in copy: flipping the flag flips the words). */
export const PERPS_NETWORK_TEXT = HL_MAINNET_ENABLED ? "mainnet; testnet with SATO_AGENT_HL_TESTNET=1" : "testnet only in this build";

/** The name every kit trading key is approved under. Hyperliquid keeps one key per name, so a new one replaces the last. */
export const HL_AGENT_NAME = "sato";
/** How long the stand-in key `perps revoke` approves (to push the real one off Hyperliquid) stays valid. Its key is erased at once. */
export const REVOKE_STANDIN_MS = 10 * 60 * 1000;

/** `perps setup`, typed in full: the help, the usage error and the message that names a missing value all use this one line. */
export const PERPS_SETUP_USAGE = "perps setup --perp-markets <BTC,ETH,...> --perp-max-order <usd|none> --perp-max-day <usd|none> --perp-max-leverage <n> --perp-max-orders-per-day <n|none> --swap-slippage-bps <1-500> --key-days <1-180> [--approve <code>]";

/** The perps lines of `sato-agent help`. */
export const PERPS_HELP = `  perps setup --perp-markets <BTC,ETH> --perp-max-order <usd|none> --perp-max-day <usd|none> --perp-max-leverage <n>
              --perp-max-orders-per-day <n|none> --swap-slippage-bps <1-500> --key-days <1-180> [--approve <code>]
                                         Perps on Hyperliquid: one setup command (${PERPS_NETWORK_TEXT}). Saves the owner's
                                         perps limits and price band (as policy set does), then runs perps enable's three owner
                                         steps. Run the same command again with each code. Needs spending limits set first.
  perps enable --key-days <1-180> [--approve <code>]
                                         perps on Hyperliquid (${PERPS_NETWORK_TEXT}). Perps need the owner's
                                         one-time perps setup (above); this is its owner steps alone, for limits already set
                                         with policy set --perps on --perp-markets <BTC,ETH> --perp-max-order <usd|none>
                                         --perp-max-day <usd|none> --perp-max-leverage <n> --perp-max-orders-per-day <n|none>
                                         (no defaults; turning perps on and any raise wait 24 hours). Three owner steps,
                                         each stopping with exit 5 and a code: the owner confirms they are not a
                                         Restricted Person (and Hyperliquid's legalCheck must allow the wallet), says yes to
                                         Sato Hub's builder fee (${HL_BUILDER_MAX_FEE_RATE} of notional on every perp order the kit places), and says
                                         yes to a new trading key valid --key-days days. The trading key cannot withdraw or
                                         send funds out, but it can move Hyperliquid funds into a vault: deposit on
                                         Hyperliquid only what perps may use. A perp position can lose everything put
                                         into it, and can be closed automatically (liquidated).
  perps status                           perps limits, on/off/waiting, the jurisdiction confirmation, Hyperliquid's legalCheck,
                                         the approved builder fee and the trading key's address and expiry (never the key)
  perps revoke                           at once: perps off, every trading key retired, the builder fee set to 0% on Hyperliquid.
                                         Closing still works afterwards (see perps close)
  perps open --market <BTC> --side <buy|sell> --size <coin units> --leverage <n> [--slippage-bps <n>] [--approve <code>] [--dry-run]
                                         one immediate-or-cancel order on Hyperliquid, isolated margin, inside the owner's perps
                                         limits: a signed plan from Sato Hub (needed to open), checked here, then signed with the
                                         trading key. The price band is the owner's --swap-slippage-bps (--slippage-bps may only
                                         be lower). An outcome that cannot be read stays counted (exit 4); never run it again
                                         blindly: \`perps orders\` shows what Hyperliquid has. ${HL_BUILDER_MAX_FEE_RATE} builder fee on every perp order.
                                         --dry-run builds the order and checks the limits; it signs, sends and saves nothing,
                                         and does not ask Sato Hub for the plan.
  perps close --market <BTC> [--slippage-bps <n>] [--dry-run]
                                         close that position with a reduce-only order (--dry-run shows it and sends nothing). Needs no Sato Hub and is never stopped
                                         by the opening limits. The band is the owner's --swap-slippage-bps or a lower
                                         --slippage-bps; with no owner band, --slippage-bps is required. Signed with the
                                         trading key; with none (perps revoked, or the key expired) the kit uses the
                                         wallet's own key to sign the close. When this wallet's approval of Sato Hub's
                                         builder fee reads 0% on Hyperliquid, the close is sent without the fee.
  perps close-all [--slippage-bps <n>]   cancel every open perp order, then close every position (reduce-only); the same
                                         key and fee rules as perps close. Both exit 1 when any position did not close in
                                         full (not sent, refused, rejected or partly filled; all_closed false in --json)
  perps orders                           read-only: open orders on Hyperliquid and this kit's perp orders of the last 24 hours
  perps positions                        read-only: open positions (size, entry, value, leverage, liquidation price)`;
