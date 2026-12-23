// The commands that need no wallet: `price`, `research`, `chains`, `version` and `help`. Of this agent's files, only `help` reads any: the owner's choice of
// modules (src/grants.js), to show what is there.

import { CAPABILITIES, chainLines, chainMatrix } from "../coverage/chains.js";
import { moduleState } from "../grants.js";
import { helpDocument } from "../machine.js";
import { documentFor, helpFor } from "../modules.js";
import { previewPrice } from "../price-preview.js";
import { research } from "../research/index.js";
import { VERSION } from "../version.js";
import { flags, machine, out } from "./io.js";
import { HELP } from "./usage.js";

export async function main(command, args) {
  const rest = args;
  switch (command) {
    case "price": {
      // Needs no wallet and reads none of this agent's files, so it prints every ending itself: the handler at the bottom of this
      // file reads the settings and the wallet's addresses.
      const r = await previewPrice({ from: flags.from, to: flags.to, amount: flags.amount, chain: flags.chain, fromDecimals: flags["from-decimals"], toDecimals: flags["to-decimals"], words: rest });
      if (flags.json || r.exit === 0) out(r.lines.join("\n"), r.json, { code: r.json.reason, message: r.json.message });
      else console.error(r.lines.join("\n"));
      process.exitCode = r.exit;
      return;
    }
    case "research": {
      // Like `price`: no wallet, no file of this agent, and every ending printed here.
      const r = await research({ words: rest, flags });
      if (flags.json || r.exit === 0) out(r.lines.join("\n"), r.json, { code: r.json.reason, message: r.json.message });
      else console.error(r.lines.join("\n"));
      process.exitCode = r.exit;
      return;
    }
    case "chains": {
      // What the kit does on each chain (src/coverage/chains.js). Static: no wallet, no file of this agent, no network.
      const matrix = chainMatrix();
      return out(chainLines(matrix).join("\n"), { command: "chains", capabilities: CAPABILITIES, chains: matrix });
    }
    case "version":
      return out(VERSION, { version: VERSION });
    case "help": {
      // Only what this agent may run (src/modules.js). With no choice of modules it is the whole text, unchanged.
      const state = await moduleState({ look: true });
      const text = helpFor(HELP, state);
      return out(text, machine && documentFor(helpDocument(text), state));
    }
  }
}
