// Loaded into every test process and every CLI the tests start (`npm test` sets NODE_OPTIONS=--import this file): approval
// codes work at once, so a test can use the code a command just printed. test/hardening.test.js turns the wait back on
// (SATO_TEST_APPROVAL_WAIT=1) to test it.
import { fileURLToPath } from "node:url";
// Refuses every connection to a host other than this computer, here and in every process a test starts.
import "./network-guard.js";
import { approvalTiming } from "../src/approvals.js";

if (process.env.SATO_TEST_APPROVAL_WAIT !== "1") approvalTiming.minWaitMs = 0;

// No test touches this computer's keychain. The kit runs its tool from fixed system paths, never from PATH, so every test process
// gets a stand-in here: SATO_TEST_KEYCHAIN_TOOL names one (test/keystore.test.js), else one that only fails. Only this file reads
// that variable.
const NO_KEYCHAIN = fileURLToPath(new URL(`./fixtures/no-keychain/${process.platform === "linux" ? "secret-tool" : "security"}`, import.meta.url));
globalThis[Symbol.for("sato-agent.test.keychain-tool")] = process.env.SATO_TEST_KEYCHAIN_TOOL || NO_KEYCHAIN;
process.env.SATO_AGENT_KEYSTORE ??= "file";

// A test cannot open a terminal, so it says it is one (test/keystore.test.js and the backup tests).
if (process.env.SATO_TEST_TTY === "1") Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });

// `balance` asks npm for the newest version. Tests of that turn it back on (test/update-check.test.js).
process.env.SATO_AGENT_UPDATE_CHECK ??= "off";
