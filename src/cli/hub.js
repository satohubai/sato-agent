// The "Sato Hub data" commands (src/hub/commands.js). Like `price` and `research`: no wallet, no settings or limits of this agent, and
// every ending is printed here. `changes` keeps its own small file outside the wallet's folder.

import { hub } from "../hub/commands.js";
import { flags, out } from "./io.js";

async function run(command, words) {
  const r = await hub(command, words, flags);
  // `preflight --fail-on` ends with exit 3 on a result that was read: it is printed like any other, with what to do next.
  const next = r.failed ? { next: { by: "agent", action: "tell_owner", args: null, message: "The verdict is at or below the level given to --fail-on. Do not go on with what this check was a gate for; tell the owner the verdict and the evidence." } } : {};
  // An incomplete page of `changes` has rows: they are printed like a result, and the exit code says it is not whole.
  if (flags.json || r.json.ok || r.reason === "partial_answer") out(r.lines.join("\n"), r.json, { code: r.reason, message: r.failed ?? r.json.error?.message, ...next });
  else console.error(r.lines.join("\n"));
  process.exitCode = r.exit;
}

export async function main(command, args) {
  switch (command) {
    case "search": {
      return run("search", args);
    }
    case "resource": {
      return run("resource", args);
    }
    case "skills": {
      return run("skills", args);
    }
    case "preflight": {
      return run("preflight", args);
    }
    case "install-steps": {
      return run("install-steps", args);
    }
    case "plan": {
      return run("plan", args);
    }
    case "agents": {
      return run("agents", args);
    }
    case "changes": {
      return run("changes", args);
    }
    case "find-service": {
      return run("find-service", args);
    }
  }
}
