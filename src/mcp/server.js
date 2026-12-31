// The transport of `sato-agent mcp`: MCP over standard input and output, with the official SDK. The only file that knows the SDK; the
// tools and what they do are in src/mcp/tools.js and src/mcp/invoke.js. It serves one client on this computer and listens on no port.
//
// `tools/list` and `tools/call` ask the same function each time, so a tool the owner's modules no longer allow is refused on the next call
// even when the client still lists it. No `tools/list_changed` is sent: noticing the change would mean watching the owner's files.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { EXTENSION_INSTRUCTIONS, extensions } from "../extend/mcp.js";
import { whyNotInPractice } from "../practice/guard.js";
import { documentInPractice, practising } from "../practice/suggest.js";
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
/** How long a client that closed its input is still waited on: the requests it had sent are answered, within this long. */
export const CLOSE_GRACE_MS = 10_000;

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
  annotations: { title: t.title, readOnlyHint: !t.action && !t.records, destructiveHint: Boolean(t.action && !t.action.lowers), idempotentHint: !t.action || t.action.jobId || t.action.lowers, openWorldHint: t.command !== null },
});

/**
 * A tool as a practice server lists it: a command its description names acts on the practice folder, and a tool whose command has no
 * practice version says that in place of how to set it up.
 */
function toPracticeTool(t) {
  const why = t.command && whyNotInPractice(t.command[0]);
  return documentInPractice({ ...toTool(t), ...(why ? { description: `${t.title}. ${why[0].toUpperCase()}${why.slice(1)}. A call is refused.` } : {}) }, true);
}

/** A request that waits for the owner's yes is an answer, not an error: a host that sees an error may drop it or try again. */
const answered = ({ ok, result }) => ok || result === "needs_approval";

const toResult = (document) => ({
  content: [{ type: "text", text: textOf(document) }],
  structuredContent: document,
  ...(answered(document.sato_agent) ? {} : { isError: true }),
});

/** The server with its tools, on no transport yet. With `readOnly`, it has no action tool whatever the owner chose. */
export function buildServer(options = {}) {
  const invoker = createInvoker(options);
  const added = extensions(); // tools of the extensions the owner added (src/extend/mcp.js)
  const server = new Server({ name: SERVER_NAME, title: "Sato Agent", version: VERSION }, { capabilities: { tools: { listChanged: false } }, instructions: `${INSTRUCTIONS}\n${EXTENSION_INSTRUCTIONS}` });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...(await invoker.offered()).map(practising() ? toPracticeTool : (t) => toTool(t)), ...(await added.tools())] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => toResult(added.handles(params.name) ? await added.call(params.name, params.arguments) : await invoker.call(params.name, params.arguments, { signal })));
  // What could not be read is not repeated.
  server.onerror = () => console.error("sato-agent mcp: a message from the client could not be handled");
  return { server, invoker };
}

/**
 * The requests read from `transport` and not answered yet. Called before `connect`, which keeps the `onmessage` set here and runs it first.
 * Returns a function that resolves once there are none. A cancelled request gets no answer, so it is not waited for.
 */
function unanswered(transport) {
  const open = new Set();
  let idle = null;
  const settle = (id) => {
    open.delete(id);
    if (!open.size) idle?.();
  };
  transport.onmessage = ({ method, id, params }) => {
    if (method === "notifications/cancelled") settle(params?.requestId);
    else if (method !== undefined && id !== undefined) open.add(id);
  };
  const send = transport.send.bind(transport);
  transport.send = async (message) => {
    await send(message);
    if (message.method === undefined) settle(message.id); // an answer, written
  };
  return () =>
    new Promise((resolve) => {
      if (!open.size) return resolve();
      idle = resolve;
    });
}

/**
 * Serves until the client leaves or the process is told to stop. A client that closes its input is first answered what it had asked,
 * for at most CLOSE_GRACE_MS. Then every command still running is killed, except one that may sign.
 */
export async function serve({ stdin = process.stdin, stdout = process.stdout, ...options } = {}) {
  const { server, invoker } = buildServer(options);
  const transport = new StdioServerTransport(stdin, stdout, { maxBufferSize: MAX_MESSAGE_BYTES });
  const idle = unanswered(transport);

  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const leave = () => void server.close().catch(() => {});
  const ended = new Promise((resolve) => {
    server.onclose = resolve;
  });
  // The SDK's transport does not watch for the end of its input: without this the process would outlive its client.
  let grace = null;
  const inputClosed = () => {
    if (grace) return;
    grace = setTimeout(leave, CLOSE_GRACE_MS);
    void idle().then(leave);
  };
  stdin.once("end", inputClosed);
  stdin.once("close", inputClosed);
  stdout.on("error", leave);
  for (const s of signals) process.on(s, leave);
  process.on("exit", () => invoker.stop());

  await server.connect(transport);
  await ended;
  clearTimeout(grace);
  invoker.stop();
  for (const s of signals) process.off(s, leave);
  stdin.unref?.();
}
