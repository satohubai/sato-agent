// Test only: the real server of `sato-agent mcp` (src/mcp/server.js) over this process's standard input and output, with what a test
// cannot set from outside: short limits, a stand-in for the kit (mcp-entry.mjs), and one more tool, `probe`, bound to a command that
// belongs to the payments module. No real tool needs an optional module, so without it a module taken away could not be seen here.
//   SATO_TEST_SERVE  JSON: { timeoutMs, maxBytes, maxRuns }
import { fileURLToPath } from "node:url";
import { serve } from "../../src/mcp/server.js";
import { TOOLS } from "../../src/mcp/tools.js";

const probe = { ...TOOLS.find((t) => t.name === "research_market"), name: "probe", command: ["giftcard", "search"] };
await serve({ ...JSON.parse(process.env.SATO_TEST_SERVE || "{}"), tools: [...TOOLS, probe], entry: fileURLToPath(new URL("./mcp-entry.mjs", import.meta.url)) });
