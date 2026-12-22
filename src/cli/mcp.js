// `mcp`: a local MCP server over standard input and output, for looking things up. It opens no wallet and creates no file. The MCP SDK
// is loaded here and by no other command.

import { UsageError } from "../errors.js";
import { flags } from "./io.js";

export async function main(command, args) {
  switch (command) {
    case "mcp": {
      // Its standard output is the protocol, so there is no text and no document to choose between.
      if (args.length || Object.keys(flags).length) throw new UsageError("mcp (it takes no options: an MCP host starts it and speaks to it over standard input and output)");
      // Anything a library prints goes to standard error.
      console.log = console.info = console.debug = console.warn = console.error;
      const { serve } = await import("../mcp/server.js");
      return serve();
    }
  }
}
