// The condition of a `when`, limit or stop rule, read from what the kit already reads. `io` is injected:
//   io.price(asset, chain)  the independent (Chainlink) price in USD; throws when there is none it will trust
//   io.run(command)         a read command run with --json: { exit, doc }
// Each check answers { met, observed, note, patch }. met null = it could not be read, which never fires a rule.

import { sha256 } from "../integrity.js";
import { clean } from "../text.js";

const unknown = (why) => ({ met: null, observed: null, note: clean(String(why), 200) });
const compare = (value, when) => (when.side === "above" ? value >= when.level : value <= when.level);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const SEEN_CAP = 2000;

export async function checkCondition(when, { io, state = {}, now }) {
  if (when.kind === "price") {
    let price;
    try {
      price = Number(await io.price(when.oracle, when.chain));
    } catch (err) {
      return unknown(`no independent price of ${when.asset} just now: ${err.message}`);
    }
    if (!(price > 0) || !Number.isFinite(price)) return unknown(`no independent price of ${when.asset} just now`);
    return { met: compare(price, when), observed: price };
  }

  if (when.kind === "balance") {
    const r = await io.run({ words: ["balance"], args: [], positionals: [] });
    const row = r.exit === 0 ? r.doc?.[when.chain] : null;
    const text = row?.[when.asset.toLowerCase()];
    const value = text === undefined || text === null || text === "" ? NaN : Number(text);
    if (!Number.isFinite(value)) return unknown(`the ${when.asset} balance on ${when.chain} could not be read${row?.error ? `: ${row.error}` : ""}`);
    return { met: compare(value, when), observed: value };
  }

  // changes: the first look only notes what is there; a later entry that was not there fires.
  const since = day((state.checked_at ? Date.parse(state.checked_at) : now) - 86_400_000);
  const r = await io.run({ words: ["changes"], args: [`--since=${since}`, "--no-save"], positionals: [] });
  const data = r.exit === 0 ? r.doc?.data : null;
  if (!data) return unknown("Sato Hub's change feed could not be read");
  const entries = ["added", "changed", "updated", "removed"].flatMap((list) => (Array.isArray(data[list]) ? data[list] : []).map((e) => ({ list, entry: e })));
  const mine = when.slug ? entries.filter(({ entry }) => entry === when.slug || entry?.slug === when.slug) : entries;
  const ids = mine.map(({ list, entry }) => sha256(`${list}:${JSON.stringify(entry)}`).slice(0, 24));
  const seen = new Set(Array.isArray(state.seen) ? state.seen : []);
  const fresh = ids.filter((id) => !seen.has(id));
  const patch = { seen: [...seen, ...fresh].slice(-SEEN_CAP), checked_at: new Date(now).toISOString() };
  return { met: Array.isArray(state.seen) && fresh.length > 0, observed: fresh.length, patch };
}
