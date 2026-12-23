// What `overview` reads from a chain: balances, decimals, allowances and oracle prices. Public clients only, with no account, and only
// read methods. An amount is kept in the chain's own units (BigInt) and written out with its decimals.

import { address as solanaAddress } from "@solana/kit";
import { createPublicClient, erc20Abi, formatUnits } from "viem";
import { roundUsd } from "../amount.js";
import { chainlinkFeed, evmChain, getChain, isEvm, oracleChainOf, otherStablesOf, stablesOf, wrappedBtcsOf } from "../chains.js";
import { oraclePrice } from "../price.js";
import { chainTransport } from "../rpc.js";
import { hideRpc } from "../rpc-redact.js";
import { rpc as solanaRpc } from "../solana.js";
import { clean } from "../text.js";

const SOLANA_TIMEOUT_MS = 20_000;

/** An error as one short line, with no RPC address beyond its host. */
export const reasonOf = (err) => clean(hideRpc(err?.shortMessage || err?.message || "no answer"), 160);

/** Stablecoins the registry pins on a chain: the ones the kit spends first, then the others it only holds. */
export function pinnedStables(chain) {
  const spend = stablesOf(chain).map(([symbol, s]) => ({ symbol, id: s.address ?? s.mint, decimals: s.decimals, spends: true }));
  const other = otherStablesOf(chain).map((s) => ({ symbol: s.symbol, id: s.address ?? s.mint, decimals: s.decimals, spends: false }));
  return [...spend, ...other];
}

/**
 * The feed that prices a token, or null when the kit pins none for it. Matched by contract address or mint, never by a symbol (a token
 * can call itself anything). No stablecoin has a feed.
 */
export function feedFor(chain, id) {
  const lower = String(id).toLowerCase();
  if (isEvm(chain) && getChain(chain).wrappedNative?.address.toLowerCase() === lower) return getChain(chain).native.oracle;
  if (wrappedBtcsOf(chain).some((w) => String(w.address ?? w.mint).toLowerCase() === lower)) return "BTC";
  return null;
}

/** One price per asset and oracle chain for the whole run: `get(chain, asset)` -> { price } or { reason }. */
export function priceBook(now) {
  const clients = new Map();
  const seen = new Map();
  return (chain, asset) => {
    const on = isEvm(chain) && chainlinkFeed(chain, asset) ? chain : oracleChainOf(chain);
    const key = `${asset}@${on}`;
    if (!seen.has(key)) {
      if (!clients.has(on)) clients.set(on, createPublicClient({ chain: evmChain(on).viem, transport: chainTransport(on) }));
      seen.set(
        key,
        oraclePrice(asset, { chain: on, publicClient: clients.get(on), now }).then(
          (p) => ({ price: { usd: p.usd, source: p.source, updated_at: p.updated_at } }),
          (err) => ({ price: null, reason: reasonOf(err) }),
        ),
      );
    }
    return seen.get(key);
  };
}

/** A balance as the report shows it. `usd` is null unless a price was read: never 0 for unknown. */
export function figure({ symbol, id, units, decimals, price, source, read_at }) {
  // A zero balance is zero whatever the token's decimals are (on Solana a mint with no token account gives none).
  const known = units === 0n || (units !== null && decimals !== null);
  const amount = known ? formatUnits(units, decimals ?? 0) : null;
  return {
    symbol,
    ...(id ? { address: id } : {}),
    amount,
    amount_units: units === null ? null : units.toString(),
    decimals,
    usd: known && price ? roundUsd(Number(amount) * price.usd) : null,
    price: price ?? null,
    source,
    read_at,
  };
}

/**
 * The balances of one owner on one chain: native coin, every pinned stablecoin, and each of `tokens` ({ symbol, id }).
 * Throws when the coin or a stablecoin cannot be read (the chain is then unread). A token that cannot be read has units null and a reason.
 */
export async function readBalances(chain, owner, tokens) {
  return isEvm(chain) ? readEvm(chain, owner, tokens) : readSolana(chain, owner, tokens);
}

async function readEvm(chain, owner, tokens) {
  const client = createPublicClient({ chain: evmChain(chain).viem, transport: chainTransport(chain) });
  const balanceOf = (token) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
  const stables = pinnedStables(chain);
  const [native, ...held] = await Promise.all([client.getBalance({ address: owner }), ...stables.map((s) => balanceOf(s.id))]);
  const bought = await Promise.all(
    tokens.map(async (t) => {
      try {
        const [units, decimals] = await Promise.all([balanceOf(t.id), client.readContract({ address: t.id, abi: erc20Abi, functionName: "decimals" })]);
        return { ...t, units, decimals: Number(decimals) };
      } catch (err) {
        return { ...t, units: null, decimals: null, reason: reasonOf(err) };
      }
    }),
  );
  return {
    native,
    stables: stables.map((s, i) => ({ ...s, units: held[i] })),
    tokens: bought,
    allowance: (token, spender, holder = owner) => client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [holder, spender] }),
  };
}

async function readSolana(chain, owner, tokens) {
  const r = solanaRpc();
  const send = (call) => call.send({ abortSignal: AbortSignal.timeout(SOLANA_TIMEOUT_MS) });
  const holding = async (mint) => {
    const { value } = await send(r.getTokenAccountsByOwner(solanaAddress(owner), { mint: solanaAddress(mint) }, { encoding: "jsonParsed" }));
    let units = 0n;
    let decimals = null;
    for (const a of value) {
      const t = a.account.data.parsed.info.tokenAmount;
      units += BigInt(t.amount);
      decimals = Number(t.decimals);
    }
    return { units, decimals };
  };
  const stables = pinnedStables(chain);
  const [lamports, ...held] = await Promise.all([send(r.getBalance(solanaAddress(owner))), ...stables.map((s) => holding(s.id))]);
  const bought = await Promise.all(
    tokens.map(async (t) => {
      try {
        const h = await holding(t.id);
        // No token account: the balance is 0, and nothing here says how many decimals the token has.
        return { ...t, units: h.units, decimals: h.decimals };
      } catch (err) {
        return { ...t, units: null, decimals: null, reason: reasonOf(err) };
      }
    }),
  );
  return { native: BigInt(lamports.value), stables: stables.map((s, i) => ({ ...s, units: held[i].units })), tokens: bought, allowance: null };
}
