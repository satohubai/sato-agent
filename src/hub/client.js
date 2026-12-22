// The library commands' one way to Sato Hub: a named read (HUB_READS in src/research/client.js, which holds the only request), turned into
// one result shape: { ok, data, source, fetched_at, freshness?, next?, untrusted_fields?, error? }.
// There is no address to pass in and no tool name to pass in. Nothing here reads a file of this agent.

import { DEFAULT_HOST, HUB_READS, ResearchStop, askHub } from "../research/client.js";
import { clean, cleanBody } from "../text.js";

const MAX_TEXT = 4000;

/** A copy of an outside value with control and format characters taken out of every string. Line breaks stay. */
export function scrubbed(value) {
  if (typeof value === "string") {
    const s = cleanBody(value).trim();
    return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
  }
  if (Array.isArray(value)) return value.map(scrubbed);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubbed(v)]));
  return value;
}

/** A run that ends before or after the request with a plain sentence. `exit`: 1 no answer, 2 the request has to change. */
export class HubStop extends ResearchStop {}
export const usage = (message) => new HubStop(2, "usage", message);

/** The Hub's answer for one read, or a HubStop. `meta` collects where the request went, also when it fails. */
export async function read(name, args, meta, deps = {}) {
  meta.tool = HUB_READS[name].tool;
  try {
    return await askHub(name, args, { ...deps, asked: (host) => (meta.host = host) });
  } catch (err) {
    if (err instanceof ResearchStop && err.extra?.status === 404) throw new HubStop(1, "not_found", "Sato Hub answered HTTP 404: nothing is there. It was asked once.");
    throw err;
  }
}

export const sourceOf = (meta) => ({ name: "Sato Hub", host: meta.host ?? DEFAULT_HOST, tool: meta.tool ?? null });

/** Set when the host is not Sato Hub's own, so nobody takes another server's answer for it. */
export const otherHost = (meta) => (meta.host && meta.host !== DEFAULT_HOST ? `This came from ${clean(meta.host, 200)}, not ${DEFAULT_HOST} (SATO_AGENT_MCP_URL).` : null);
