// What `status`, `doctor` and `overview` can print about a signer: which one, its address, who holds the key, who enforces each
// limit. Built field by field, so nothing else an adapter carries can end up in the output. Addresses, never key material.

import { clean } from "../text.js";
import { METHODS, limitReports } from "./adapter.js";

const KEY_STORES = ["file", "keychain"];

const read = async (fn) => {
  try {
    return await fn();
  } catch {
    return null;
  }
};

/** null: could not be read. Never throws. */
export async function describeSigner(adapter) {
  const can = await read(() => adapter.capabilities());
  const address = await read(() => adapter.address());
  const stored = await read(() => adapter.keyStore?.());
  return {
    id: clean(adapter.id, 40),
    family: adapter.family,
    address: typeof address === "string" ? clean(address, 60) : null,
    status: (await read(() => adapter.status())) ?? "unavailable",
    custody: can?.custody ?? null,
    key_store: KEY_STORES.includes(stored) ? stored : null, // null: the kit does not keep this signer's key, or it could not be read
    approval: can?.approval ?? null,
    can: can ? Object.values(METHODS).filter((name) => can[name] === true) : null,
    chains: can ? [...can.chains] : null,
    limits: can ? limitReports(can.limits) : null,
    ...(adapter.facts ? { facts: Object.fromEntries(Object.entries(adapter.facts).map(([k, v]) => [k, clean(String(v), 300)])) } : {}),
  };
}
