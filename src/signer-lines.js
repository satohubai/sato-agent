// The lines `status`, `doctor` and `overview` print for the two signers (`describeSigners` in signers/sign.js). Addresses, never
// key material.

import { clean } from "./text.js";

const FAMILY = { evm: "EVM", svm: "Solana" };
const ENFORCER = { chain: "the chain", provider: "the signer's provider", kit: "this kit's commands", person: "a person" };
const KIND = { "per-tx": "per payment", window: "over time", recipient: "recipients", chain: "chains", contract: "contracts", expiry: "expires" };

/** "enforced by this kit's commands: per payment 25 USD; recipients any" for each enforcer that has a limit. */
function limitsText({ limits, status }) {
  // Another wallet, which these lines never ask: its own rules are unread, and the kit's limits still apply to what the kit does.
  if (limits === null && status === "not checked") return "limits: that wallet's own rules are not read here; this kit's limits apply to its own commands";
  if (limits === null) return "limits: could not be read";
  if (!limits.length) return "limits: none on record";
  const by = new Map();
  for (const l of limits) by.set(l.enforcedBy, [...(by.get(l.enforcedBy) ?? []), `${KIND[l.kind] ?? l.kind} ${l.value ?? "not read"}`]);
  return [...by].map(([who, list]) => `limits enforced by ${ENFORCER[who] ?? who}: ${list.join("; ")}`).join(" · ");
}

/** One line for each family, then who enforces its limits (once, when both say the same). */
export function signerLines(signers) {
  if (!signers) return [];
  const rows = [signers.evm, signers.svm];
  const head = (s) => `signer (${FAMILY[s.family] ?? s.family}): ${s.id} · ${s.address ?? "no address"} · ${s.status ?? "not checked here"} · custody: ${s.custody ?? "unknown"}${s.key_store ? ` · key_store: ${s.key_store}` : ""}`;
  const same = limitsText(rows[0]) === limitsText(rows[1]);
  const lines = same ? [...rows.map(head), `  ${limitsText(rows[0])}`] : rows.flatMap((s) => [head(s), `  ${limitsText(s)}`]);
  return lines.map((l) => clean(l, 600));
}
