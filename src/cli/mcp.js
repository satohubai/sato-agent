// `mcp`: a local MCP server over standard input and output. It serves reads, and action tools only once the owner turned them on
// (`mcp actions on`). Starting it opens no wallet and creates no file. The MCP SDK is loaded here and by no other command.

import { PlainError, UsageError } from "../errors.js";
import { RAISE_DELAY_MS } from "../facts.js";
import { isPractice } from "../store.js";
import { flags, out } from "./io.js";

const USAGE = "mcp [--read-only] | mcp actions [on|off] [--approve <code>]";

/** What the policy says about action tools: on now, off, or approved and waiting out its delay. */
function actionsState(loadPolicy) {
  const policy = loadPolicy();
  return { on: policy?.mcp_actions === true, waiting_until: policy?.pending?.mcp_actions?.effective_at ?? null };
}

const stateLine = (s) =>
  s.on
    ? "MCP action tools: on. `sato-agent mcp` offers them for the modules the owner chose; every limit and check of the command line applies."
    : s.waiting_until
      ? `MCP action tools: off until ${s.waiting_until}, then on. \`sato-agent mcp actions off\` cancels that at once.`
      : "MCP action tools: off. `sato-agent mcp` only looks things up.";

async function actions(word) {
  // Loaded here, so that starting the server loads none of it.
  const { loadPolicy, setPolicy } = await import("../policy.js");
  const { withLock } = await import("../store.js");
  if (word === undefined) {
    const s = actionsState(loadPolicy);
    return out(stateLine(s), s);
  }
  const set = (value) => withLock(async () => setPolicy({ mcpActions: value }), { name: "policy" });
  if (word === "off") {
    // Turning off only lowers what the agent can do: at once, with no code.
    if (loadPolicy()) await set("off");
    const s = actionsState(loadPolicy);
    return out(stateLine(s), s);
  }
  const before = actionsState(loadPolicy);
  if (!loadPolicy()) throw new PlainError("set the spending limits first (`sato-agent policy set`): the action tools act only inside them");
  if (before.on || before.waiting_until) return out(stateLine(before), before);
  const { authorizeOwner } = await import("./sign.js");
  const hours = RAISE_DELAY_MS / 3_600_000;
  await authorizeOwner({ cmd: "mcp actions", value: "on" }, [
    "Turn on the MCP action tools: an AI connected to `sato-agent mcp` can then send, swap, bridge, pay, buy and trade through this kit.",
    "Your limits, chosen modules, approval choices and checks apply as on the command line. Inside them it acts without asking you.",
    `It takes effect ${isPractice() ? "at once in a practice folder" : `${hours} hours after this approval`}. \`sato-agent mcp actions off\` ends it at once.`,
  ]);
  await set("on");
  const s = actionsState(loadPolicy);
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
