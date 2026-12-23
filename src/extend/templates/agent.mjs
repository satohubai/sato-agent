// A starting point that only reads: the kit's status, then what Sato Hub lists for the goal in goal.json.
// Run it:  node agent.mjs

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const { goal } = JSON.parse(readFileSync(new URL("./goal.json", import.meta.url), "utf8"));
const cli = process.env.SATO_AGENT_CLI ?? "sato-agent";

/** One command of the kit, as its JSON document. No shell reads the arguments. */
function sato(command, ...args) {
  const [program, first] = /\.[cm]?js$/.test(cli) ? [process.execPath, [cli]] : [cli, []];
  return new Promise((resolve, reject) => {
    execFile(program, [...first, command, "--json", ...args], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout)); // a refusal is a document too: look at sato_agent
      } catch {
        reject(new Error(`sato-agent ${command} gave no answer (${err?.code ?? "no output"}).`));
      }
    });
  });
}

const status = await sato("status");
console.log("status:", status.sato_agent?.result ?? "unknown");

const found = await sato("search", "--limit=3", "--", goal);
console.log("search:", found.sato_agent?.result ?? "unknown");
for (const r of found.data?.resources ?? []) console.log(`  ${r.slug}  ${r.name}`);
