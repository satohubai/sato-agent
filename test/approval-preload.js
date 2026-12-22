// Loaded into every test process and every CLI the tests start (`npm test` sets NODE_OPTIONS=--import this file): approval
// codes work at once, so a test can use the code a command just printed. test/hardening.test.js turns the wait back on
// (SATO_TEST_APPROVAL_WAIT=1) to test it.
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { approvalTiming } from "../src/approvals.js";

if (process.env.SATO_TEST_APPROVAL_WAIT !== "1") approvalTiming.minWaitMs = 0;

// No test touches this computer's keychain: the file store is chosen, and `security` / `secret-tool` on PATH are stand-ins that fail,
// also for a CLI started with an environment of its own (it keeps PATH). test/keystore.test.js puts its own fake first.
const NO_KEYCHAIN = fileURLToPath(new URL("./fixtures/no-keychain", import.meta.url));
if (!(process.env.PATH ?? "").split(delimiter).includes(NO_KEYCHAIN)) process.env.PATH = `${NO_KEYCHAIN}${delimiter}${process.env.PATH ?? ""}`;
process.env.SATO_AGENT_KEYSTORE ??= "file";

// A test cannot open a terminal, so it says it is one (test/keystore.test.js and the backup tests).
if (process.env.SATO_TEST_TTY === "1") Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
