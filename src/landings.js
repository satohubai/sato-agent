// A module of its own: the ledger and the spending authority both read ledger lines, and the ledger imports the authority.

/** The statuses that say the money went. */
const LANDED = ["confirmed", "sent", "filled"];

/**
 * A spend the owner released with `holds clear` and that went through after all (a later line says so: `reconcile`'s proof, or the
 * command that was still at work) no longer reads as failed: the release line loses its status, so every reader counts the spend
 * once, from the time it was reserved.
 */
export function withLandings(rows) {
  const released = new Set();
  const landed = new Set();
  for (const r of rows) {
    if (r?.released_with === "holds clear") released.add(r.id);
    else if (r && released.has(r.id) && (r.landed_after_release === true || LANDED.includes(r.status))) landed.add(r.id);
  }
  if (!landed.size) return rows;
  return rows.map((r) => {
    if (r?.released_with !== "holds clear" || !landed.has(r.id)) return r;
    const { status: _released, ...rest } = r;
    return rest;
  });
}
