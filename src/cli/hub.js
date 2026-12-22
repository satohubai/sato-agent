// The "Sato Hub data" commands (src/hub/commands.js). Like `price` and `research`: no wallet, no settings or limits of this agent, and
// every ending is printed here. `changes` keeps its own small file outside the wallet's folder.

import { hub } from "../hub/commands.js";
import { flags, out } from "./io.js";

async function run(command, words) {
  const r = await hub(command, words, flags);
  if (flags.json || r.exit === 0) out(r.lines.join("\n"), r.json, { code: r.reason, message: r.json.error?.message });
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
