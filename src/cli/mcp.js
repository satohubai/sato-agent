// `mcp`: a local MCP server over standard input and output. It serves reads, and action tools unless the owner turned them off
// (`mcp actions off`). Starting it opens no wallet and creates no file. The MCP SDK is loaded here and by no other command.

import { UsageError } from "../errors.js";
import { flags, out } from "./io.js";

const USAGE = "mcp [--read-only] | mcp actions [on|off] [--approve <code>]";

const stateLine = (s) =>
  s.on
    ? `MCP action tools: on. \`sato-agent mcp\` offers them for the modules the owner chose, inside the owner's limits and checks. ${s.asks ? "Each spend asks the owner first; `sato-agent policy set --approval auto` lets them go ahead inside the limits." : "A spend goes ahead or asks as the owner's approval choices say."} \`sato-agent mcp actions off\` turns them off.`
    : "MCP action tools: off. `sato-agent mcp` only looks things up. `sato-agent mcp actions on` turns them on.";

async function actions(word) {
  // Loaded here, so that starting the server loads none of it.
  const { loadPolicy, mcpActionsOn, mcpAsks, setPolicy } = await import("../policy.js");
  const { withLock } = await import("../store.js");
  /** On unless the owner turned them off. */
  const state = () => {
    const p = loadPolicy();
    return { on: mcpActionsOn(p), asks: mcpAsks(p) || p?.approval === "ask" };
  };
  if (word === undefined) {
    const s = state();
    return out(stateLine(s), s);
  }
  const set = (value) => withLock(async () => setPolicy({ mcpActions: value }), { name: "policy" });
  if (word === "off") {
    // Turning off only lowers what the agent can do: at once, with no code. It is written down also in a folder with no other choice.
    await set("off");
    const s = state();
    return out(stateLine(s), s);
  }
  const before = state();
  if (before.on) return out(stateLine(before), before);
  const { authorizeOwner } = await import("./sign.js");
  await authorizeOwner({ cmd: "mcp actions", value: "on" }, [
    "Turn on the MCP action tools: an AI connected to `sato-agent mcp` can then send, swap, bridge, pay, buy and trade through this kit.",
    "Your limits, chosen modules, approval choices and checks apply as on the command line: `sato-agent policy show` lists them.",
    ...(loadPolicy()?.approval ? [] : ["You have made no `--approval` choice, so on your yes here a spend inside your limits goes ahead without asking. `sato-agent policy set --approval ask` asks you each time."]),
    "It takes effect at once. `sato-agent mcp actions off` ends it at once.",
  ]);
  await set("on");
  const s = state();
  return out(stateLine(s), s);
}

export async function main(command, args) {
  switch (command) {
    case "mcp": {
      const [sub, word] = args;
      if (sub === "actions") {
        if (args.length > 2 || (word !== undefined && !["on", "off"].includes(word)) || flags["read-only"]) throw new UsageError(USAGE);
        return actions(word);
      }
      // Its standard output is the protocol, so there is no text and no document to choose between.
      // --practice is set into the environment before this runs (bin/sato-agent.js), and every command the server starts inherits it.
      if (args.length || Object.keys(flags).some((f) => f !== "read-only" && f !== "practice")) throw new UsageError(`${USAGE} (the server takes only --read-only and --practice: an MCP host starts it and speaks to it over standard input and output)`);
      // Anything a library prints goes to standard error.
      console.log = console.info = console.debug = console.warn = console.error;
      const { serve } = await import("../mcp/server.js");
      return serve({ readOnly: Boolean(flags["read-only"]) });
    }
  }
}
