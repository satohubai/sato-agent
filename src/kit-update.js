// Sato Hub's update notice for an older kit (`kit_update`, an additive field in a signed swap answer).
//
// WHAT IT DOES. When Sato Hub knows a kit version below some release cannot build a route it quoted, it can add
// `kit_update: { min_version, your_version, reason, how }` to the swap answer before signing it. This module reads that
// field, and the kit prints ONE plain line telling the owner a newer kit exists and how to update.
//
// WHAT IT NEVER DOES. It is information only. It is read only AFTER the answer's signature has been verified (an unsigned or
// unverified answer never reaches readKitUpdate), and it changes nothing the kit checks before signing: no limit, approval,
// fee rule, pause or refusal depends on it, and the kit never updates itself. A malformed field is ignored (null), and every
// field the kit does not know is ignored. The words in the line are the kit's own (src/text.js); from Sato Hub only the version
// number, the reason (cleaned, cut short) and a link on satohub.ai or github.com/satohubai are shown.

import { VERSION } from "./version.js";
import { clean } from "./text.js";

const SEMVER = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

/** -1, 0 or 1 for two plain `x.y.z` versions; null when either is not one. */
export function compareVersions(a, b) {
  const pa = SEMVER.exec(String(a ?? ""));
  const pb = SEMVER.exec(String(b ?? ""));
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** True for an https link on satohub.ai (or a subdomain) or under github.com/satohubai/. Nothing else is ever shown. */
export function isAllowedUpdateUrl(raw) {
  if (typeof raw !== "string" || raw.length > 300) return false;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const host = u.hostname.toLowerCase();
  if (host === "satohub.ai" || host.endsWith(".satohub.ai")) return true;
  if (host === "github.com" && /^\/satohubai(\/|$)/i.test(u.pathname)) return true;
  return false;
}

/** The first allowed link in a piece of text (trailing punctuation dropped), or null. */
function firstAllowedUrl(text) {
  if (typeof text !== "string") return null;
  for (const m of text.matchAll(/https:\/\/[^\s<>"'()]+/g)) {
    const url = m[0].replace(/[.,;:!?)\]]+$/, "");
    if (isAllowedUpdateUrl(url)) return url;
  }
  return null;
}

/**
 * The notice to show from a VERIFIED Sato Hub answer, or null. Call it only after the answer's signature has been checked.
 * Null when the field is absent or malformed, or when this kit is already at or above the version it names.
 * Returns { min_version, installed, reason, url }: the reason is cleaned and cut, the url is null unless it is an allowed link.
 */
export function readKitUpdate(body, installed = VERSION) {
  const k = body && typeof body === "object" ? body.kit_update : undefined;
  if (!k || typeof k !== "object" || Array.isArray(k)) return null;
  if (typeof k.min_version !== "string" || !SEMVER.test(k.min_version)) return null;
  if (typeof k.reason !== "string" || !k.reason.trim()) return null;
  const cmp = compareVersions(installed, k.min_version);
  if (cmp === null || cmp >= 0) return null; // this kit already meets it (or its own version is not a plain x.y.z)
  const reason = clean(k.reason, 240);
  if (!reason) return null;
  const url = firstAllowedUrl(k.url) ?? firstAllowedUrl(k.how);
  return { min_version: k.min_version, installed: String(installed), reason, url };
}

// The notice seen in the last verified swap answer this run, so the CLI can still show it when a later check refuses the swap
// (a refusal is when the owner most needs to know an update exists). Display only: nothing reads it to decide anything.
let lastNotice = null;
let shown = false;

/** Remember a notice read from a verified answer (or clear it with null). A new notice has not been shown yet. */
export function noteKitUpdate(notice) {
  lastNotice = notice ?? null;
  shown = false;
}

/** The notice remembered this run, or null. */
export const lastKitUpdate = () => lastNotice;

/** The CLI printed the swap's lines (the notice included): a later refusal does not print it again. */
export function markKitUpdateShown() {
  shown = true;
}

/** Whether the remembered notice was already printed this run. */
export const kitUpdateShown = () => shown;

/**
 * For the swap paths, right after the signature check passed: read the notice, remember it, return it. Never throws (a notice
 * that cannot be read is simply not shown), so it can never stop, or change, a swap.
 */
export function verifiedKitUpdate(body) {
  try {
    const n = readKitUpdate(body);
    noteKitUpdate(n);
    return n;
  } catch {
    return null;
  }
}
