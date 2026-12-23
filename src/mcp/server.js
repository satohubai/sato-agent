// The transport of `sato-agent mcp`: MCP over standard input and output, with the official SDK. The only file that knows the SDK; the
// tools and what they do are in src/mcp/tools.js and src/mcp/invoke.js. It serves one client on this computer and listens on no port.
//
// `tools/list` and `tools/call` ask the same function each time, so a tool the owner's modules no longer allow is refused on the next call
// even when the client still lists it. No `tools/list_changed` is sent: noticing the change would mean watching the owner's files.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { EXTENSION_INSTRUCTIONS, extensions } from "../extend/mcp.js";
import { VERSION } from "../version.js";
import { createInvoker } from "./invoke.js";
import { INSTRUCTIONS } from "./tools.js";

export const SERVER_NAME = "sato-agent";
/** As in the library's server. The whole answer is in `structuredContent`; the text repeats it for a client that shows only text. */
export const TEXT_MAX_CHARS = 20_000;
/**
 * The longest message read from the client. The longest input any tool takes is a few KB. At a longer one the
 * SDK's transport closes, and the server ends as it does when the client leaves.
 */
const MAX_MESSAGE_BYTES = 1024 * 1024;

export function textOf(document) {
  const { sato_agent: head, ...fields } = document;
  // The result, the error and the next step come before the fields, so that a cut never takes them.
  const full = JSON.stringify({ sato_agent: head, ...fields }, null, 2);
  if (full.length <= TEXT_MAX_CHARS) return full;
  const note = "\n[truncated: this text is capped; the complete answer is in structuredContent]";
  return full.slice(0, TEXT_MAX_CHARS - note.length) + note;
}

const toTool = (t) => ({
  name: t.name,
  title: t.title,
  description: t.description,
  inputSchema: t.inputSchema,
  annotations: { title: t.title, readOnlyHint: !t.action, destructiveHint: Boolean(t.action && !t.action.lowers), idempotentHint: !t.action || t.action.jobId || t.action.lowers, openWorldHint: t.command !== null },
});

const toResult = (document) => ({
  content: [{ type: "text", text: textOf(document) }],
  structuredContent: document,
  ...(document.sato_agent.ok ? {} : { isError: true }),
});

/** The server with its tools, on no transport yet. With `readOnly`, it has no action tool whatever the owner chose. */
export function buildServer(options = {}) {
  const invoker = createInvoker(options);
  const added = extensions(); // tools of the extensions the owner added (src/extend/mcp.js)
  const server = new Server({ name: SERVER_NAME, title: "Sato Agent", version: VERSION }, { capabilities: { tools: { listChanged: false } }, instructions: `${INSTRUCTIONS}\n${EXTENSION_INSTRUCTIONS}` });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...(await invoker.offered()).map(toTool), ...(await added.tools())] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => toResult(added.handles(params.name) ? await added.call(params.name, params.arguments) : await invoker.call(params.name, params.arguments, { signal })));
  // What could not be read is not repeated.
  server.onerror = () => console.error("sato-agent mcp: a message from the client could not be handled");
  return { server, invoker };
}

/** Serves until the client leaves or the process is told to stop. Then every command still running is killed, except one that may sign. */
export async function serve({ stdin = process.stdin, stdout = process.stdout, ...options } = {}) {
  const { server, invoker } = buildServer(options);

  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const leave = () => void server.close().catch(() => {});
  const ended = new Promise((resolve) => {
    server.onclose = resolve;
  });
  // The SDK's transport does not watch for the end of its input: without this the process would outlive its client.
  stdin.once("end", leave);
  stdin.once("close", leave);
  stdout.on("error", leave);
  for (const s of signals) process.on(s, leave);
  process.on("exit", () => invoker.stop());

  await server.connect(new StdioServerTransport(stdin, stdout, { maxBufferSize: MAX_MESSAGE_BYTES }));
  await ended;
  invoker.stop();
  for (const s of signals) process.off(s, leave);
  stdin.unref?.();
}
