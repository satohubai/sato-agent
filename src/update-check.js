// Is a newer Sato Agent out? `balance` asks the npm registry while it reads the chains, and prints one line if so.
//
// It is one GET of the public `sato-agent` version, with nothing about this agent in it. It never installs anything and
// changes no check, limit or approval. No answer in time, a malformed one or SATO_AGENT_UPDATE_CHECK=off: no line.

import { REGISTRY } from "./npm.js";
import { compareVersions } from "./kit-update.js";
import { kitUpdateCommand, kitUpdateSource } from "./text.js";
import { userAgent, VERSION } from "./version.js";

const LATEST = `${REGISTRY}sato-agent/latest`;
/** Short: `balance` waits for it, and a computer that cannot reach npm must not notice. */
const TIMEOUT_MS = 1_500;

/** The newest released version when it is above `installed`, else null. Never throws. */
export async function newerVersion({ fetchImpl = globalThis.fetch, env = process.env, installed = VERSION, timeoutMs = TIMEOUT_MS } = {}) {
  if (String(env.SATO_AGENT_UPDATE_CHECK ?? "").trim().toLowerCase() === "off") return null;
  try {
    const res = await fetchImpl(LATEST, { headers: { "user-agent": userAgent(), accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const { name, version } = await res.json();
    // compareVersions reads plain x.y.z only, so nothing else from the answer can reach the line below.
    return name === "sato-agent" && compareVersions(installed, version) === -1 ? version : null;
  } catch {
    return null;
  }
}

export const newerVersionLine = (version, installed = VERSION) =>
  `A newer Sato Agent is out: ${version} (this is ${installed}). Tell the owner and offer to update: \`${kitUpdateCommand(version)}\`. To install from GitHub instead, end the command in ${kitUpdateSource(version)}.`;
