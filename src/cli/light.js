// The commands that need no wallet and read none of this agent's files: `price`, `research` and `help`.

import { helpDocument } from "../machine.js";
import { previewPrice } from "../price-preview.js";
import { research } from "../research/index.js";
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
    case "help":
      return out(HELP, machine && helpDocument(HELP));
  }
}
