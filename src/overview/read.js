// `overview`: one view of what this agent holds, what it may still spend and what is still open.
//
// It only looks. It opens no wallet or key file (the addresses are the ones the seal names, in integrity.json), takes no lock, seals
// nothing, writes nothing and signs nothing. It asks no service that wants a signed sign-in (Bitrefill, Crossmint, Sato Passport):
// those are shown as the ledger last recorded them. What it cannot read is null, with a note that says why.

import { formatUnits, isAddress } from "viem";
import { roundUsd } from "../amount.js";
import { explorerAddress, getChain, isEvm, isKnownChain, labelOf } from "../chains.js";
import { limitsMissing, peekSeal } from "../integrity.js";
import { activeSealed } from "../wallet-choice.js";
import { notedStore } from "../keystore/index.js";
import { notedTradingKeys } from "../perps/agent-key.js";
import { read, spentUsdIn, unpricedIn } from "../ledger.js";
import { hlClient } from "../perps/hl.js";
import { perpsOrders, perpsPositions } from "../perps/run.js";
import { perpsNetwork } from "../perps/setup.js";
import { allowedChains, loadPolicy, perpsEnabled } from "../policy.js";
import { describeSigners } from "../signers/sign.js";
import { stopShown } from "../stop.js";
import { clean } from "../text.js";
import { feedFor, figure, priceBook, readBalances, reasonOf } from "./chain.js";
import { actionsOf, boughtTokens, heldUnits, openAllowances, openSpends, passportState, pendingBridges, purchases, x402Awaiting } from "./ledger.js";

const LEDGER = "from this folder's ledger";
/** Sums of stablecoins are kept in 18 decimals, the most any pinned one has. */
const TOTAL_DECIMALS = 18;

export async function readOverview({ chain = null, now = Date.now() } = {}) {
  const read_at = new Date(now).toISOString();
  const notes = [];
  const note = (what, reason) => notes.push({ what, reason });

  const seal = attempt(() => peekSeal({ now }), "the seal", note);
  const ledger = attempt(() => read(), "the ledger", note);
  const rows = ledger?.rows ?? [];
  let policy = null;
  let policyRead = true;
  try {
    policy = loadPolicy({ unverified: true, now });
  } catch (err) {
    policyRead = false;
    note("the limits (policy.json)", reasonOf(err));
  }
  const wallet = activeSealed(seal?.wallet); // a chosen wallet's approved address (signers.json) in the seal's place
  if (!wallet) note("addresses and balances", "no seal in this folder names a wallet: there is no wallet yet, or the folder is from an older version (run `sato-agent status` once)");

  const actions = actionsOf(rows);
  const spends = ledger ? openSpends(ledger) : null;
  const tokens = boughtTokens(actions);
  const price = priceBook(now);
  const open = openAllowances(actions);
  // Without --chain: the owner's chains, and any other the ledger shows something on (a bought token, an approval still open).
  const chains = chain ? [chain] : [...new Set([...allowedChains(policy), ...tokens.keys(), ...open.map((a) => a.chain)])].filter(isKnownChain);

  const results = await Promise.all(chains.map((c) => chainView(c, { wallet, tokens: tokens.get(c) ?? [], spends, price, read_at, note })));
  const views = results.map((r) => r.view);
  const allowances = await allowanceViews(chain ? open.filter((a) => a.chain === chain) : open, new Map(results.map((r) => [r.view.chain, r.allowance])), read_at);

  return {
    read_at,
    wallet: wallet ? { evm: wallet.evm, solana: wallet.solana, key_store: notedStore(), source: `integrity.json (the seal of this folder)${wallet.evm === seal.wallet.evm && wallet.solana === seal.wallet.solana ? "" : ", with the wallet the owner chose (signers.json) in its place"}; key_store from keystore.json, or \`file\` when there is none`, read_at } : null,
    // The seal's addresses again: no wallet file is opened and no key is loaded, so whether it can sign is not checked here.
    signers: await describeSigners({ evm: wallet?.evm, svm: wallet?.solana, keyStore: wallet ? notedStore() : null }),
    chains: views,
    stablecoins_total: total(views, chains, read_at),
    spending: spending({ policy, policyRead, seal, ledger, spends, now, read_at }),
    commitments: ledger
      ? {
          source: LEDGER,
          read_at,
          allowances,
          bridges: pendingBridges(actions),
          purchases: purchases(actions, rows),
          x402_awaiting: x402Awaiting(ledger),
          passport: passportState(rows),
        }
      : null,
    perps: await perpsView({ policy, setUp: seal?.perps_set_up === true, wallet, now, read_at, note }),
    trading_keys: ledger ? notedTradingKeys(rows) : null, // where the ledger says each Hyperliquid trading key is kept
    notes,
  };
}

function attempt(fn, what, note) {
  try {
    return fn();
  } catch (err) {
    note(what, reasonOf(err));
    return null;
  }
}

async function chainView(chain, { wallet, tokens, spends, price, read_at, note }) {
  const address = wallet ? (isEvm(chain) ? wallet.evm : wallet.solana) : null;
  const base = { chain, label: labelOf(chain), address, ...(address ? { explorer: explorerAddress(chain, address) } : {}) };
  const unread = (reason) => ({ view: { ...base, status: "unread", reason, read_at, native: null, stablecoins: null, tokens: null }, allowance: null });
  if (!address) return unread("no address: no sealed wallet");
  let b;
  try {
    b = await readBalances(chain, address, tokens);
  } catch (err) {
    const reason = reasonOf(err);
    note(`${labelOf(chain)} balances`, reason);
    return unread(reason);
  }
  const source = `${labelOf(chain)} RPC`;
  const { native } = getChain(chain);
  const priced = async (asset) => {
    const got = await price(chain, asset);
    if (!got.price) note(`${asset} price`, got.reason);
    return got.price;
  };
  const coin = figure({ symbol: native.symbol, units: b.native, decimals: native.decimals, price: await priced(native.oracle), source, read_at });
  const stablecoins = b.stables.map((s) => {
    const held = spends ? heldUnits(spends.all, chain, s) : null;
    const left = held === null ? null : s.units > held ? s.units - held : 0n;
    return {
      ...figure({ symbol: s.symbol, id: s.id, units: s.units, decimals: s.decimals, price: null, source, read_at }),
      kit_spends_it: s.spends,
      held: held === null ? null : formatUnits(held, s.decimals),
      spendable: left === null ? null : formatUnits(left, s.decimals),
    };
  });
  const found = [];
  for (const t of b.tokens) {
    if (t.reason) note(`${t.symbol} (${t.id}) on ${labelOf(chain)}`, t.reason);
    const asset = feedFor(chain, t.id);
    found.push(figure({ symbol: t.symbol, id: t.id, units: t.units, decimals: t.decimals, price: asset ? await priced(asset) : null, source, read_at }));
  }
  return { view: { ...base, status: "read", read_at, native: coin, stablecoins, tokens: found }, allowance: b.allowance };
}

/** Each approval the ledger leaves open, read again on its chain where that chain answered; one that reads 0 is closed and left out. */
async function allowanceViews(list, readers, read_at) {
  const out = await Promise.all(
    list.map(async (a) => {
      const unread = { ...a, source: "from ledger, not re-read", read_at };
      const allowance = readers.get(a.chain);
      if (!allowance || !isAddress(a.token ?? "", { strict: false }) || !isAddress(a.spender ?? "", { strict: false })) return unread;
      try {
        const units = await allowance(a.token, a.spender, isAddress(a.held_by ?? "", { strict: false }) ? a.held_by : undefined);
        return units === 0n ? null : { ...a, amount_units: units.toString(), source: `allowance read on ${labelOf(a.chain)}`, read_at };
      } catch {
        return unread;
      }
    }),
  );
  return out.filter(Boolean);
}

/** The one figure that adds chains together: stablecoin token amounts, 1 for 1. Null when any chain in it was not read. */
function total(views, chains, read_at) {
  const label = "stablecoins, all chains read (token amounts added 1 for 1; not a USD price)";
  const unread = views.filter((v) => v.status !== "read").map((v) => v.chain);
  if (unread.length) return { label, amount: null, chains, reason: `not read: ${unread.join(", ")}`, read_at };
  let sum = 0n;
  for (const v of views) for (const s of v.stablecoins) sum += BigInt(s.amount_units) * 10n ** BigInt(TOTAL_DECIMALS - s.decimals);
  return { label, amount: formatUnits(sum, TOTAL_DECIMALS), chains, read_at };
}

const spendLine = ({ row, ...u }) => u;

function spending({ policy, policyRead, seal, ledger, spends, now, read_at }) {
  const max = (key) => (policy ? (policy[key] ?? null) : null);
  const used = ledger ? spentUsdIn(ledger.rows, now) : null;
  const day = max("max_usd_per_day");
  return {
    stopped: stopShown(),
    // The ledger and policy.json against the seal; the wallet file is not opened here (`status` checks it). Null: nothing to check against.
    frozen: seal && (seal.sealed || seal.problems.length) ? seal.problems.map((p) => ({ rule: p.rule, message: clean(p.message, 600) })) : null,
    // Null also when the owner's file went missing (frozen): that is not "none set".
    limits_set: policyRead && !(policy === null && limitsMissing(seal?.problems ?? [])) ? policy !== null : null,
    // When the policy was read, null means the owner set no limit.
    max_usd_per_tx: max("max_usd_per_tx"),
    max_usd_per_day: day,
    used_24h_usd: used,
    // Spends in that window with no known price: they add nothing to the figure above.
    unpriced_24h: ledger ? unpricedIn(ledger.rows, now) : null,
    remaining_24h_usd: day === null || used === null ? null : roundUsd(Math.max(0, day - used)),
    unreadable_ledger_lines: ledger?.bad ?? null,
    reservations: spends ? spends.reservations.map(spendLine) : null,
    held: spends ? spends.held.map(spendLine) : null,
    source: "policy.json, integrity.json, stop.json and this folder's ledger",
    read_at,
  };
}

/** Perps of the one network this run is set to (mainnet, or testnet with SATO_AGENT_HL_TESTNET=1), by the reads `perps positions` and `perps orders` use. */
async function perpsView({ policy, setUp, wallet, now, read_at, note }) {
  if (!perpsEnabled(policy)) return { enabled: false };
  // Perps are on unless the owner turned them off, so "on" does not mean used. Never set up here: Hyperliquid is not asked, and this
  // wallet's address goes nowhere.
  if (!setUp) return { enabled: true, set_up: false, status: "not_set_up" };
  const network = perpsNetwork();
  const out = { enabled: true, network, source: `Hyperliquid ${network} info endpoint`, read_at };
  if (!wallet) return { ...out, status: "unread", account_value: null, margin_used: null, positions: null, open_orders: null, kit_orders: null };
  const deps = { network, user: wallet.evm, hl: hlClient({ network }), now };
  const [positions, orders] = await Promise.all(
    [perpsPositions, perpsOrders].map((f, i) =>
      f(deps).catch((err) => {
        note(`perps ${i ? "orders" : "positions"} (${network})`, reasonOf(err));
        return null;
      }),
    ),
  );
  if (orders && orders.open_orders === null) note(`perps open orders (${network})`, "Hyperliquid's list of open orders could not be read");
  const margins = positions?.positions.map((p) => (p.margin_used === null ? NaN : Number(p.margin_used)));
  return {
    ...out,
    status: positions && orders && orders.open_orders !== null ? "read" : "unread",
    account_value: positions?.account_value ?? null,
    withdrawable: positions?.withdrawable ?? null,
    open_notional: positions?.open_notional ?? null,
    // The margin of the open positions, added up: one account on one network.
    margin_used: margins && margins.every(Number.isFinite) ? roundUsd(margins.reduce((a, b) => a + b, 0)) : null,
    positions: positions?.positions ?? null,
    open_orders: orders?.open_orders ?? null,
    kit_orders: orders?.kit_orders ?? null,
  };
}
