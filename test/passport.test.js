// The Sato Passport link in the ERC-8004 registration file, offline: the services entry, the file with no passport (byte for byte what it
// was before), a bad id refused before anything is built or sent, no duplicate entry, no call to Sato Hub, and the saved passport
// surviving a later --resume. A stub client stands in for the chain; nothing here reaches a node or Sato Hub.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, keccak256 } from "viem";
import { freshHome } from "./helpers.js";

let home = freshHome();
const { initWallet } = await import("../src/wallet.js");
const { setPolicy } = await import("../src/policy.js");
const { entries, record } = await import("../src/ledger.js");
const { paths } = await import("../src/store.js");
const { Pending, Refused } = await import("../src/errors.js");
const { patchSettings, loadSettings } = await import("../src/settings.js");
const { registerAgent, registrationUri, agentStanding, keepsPassport, IDENTITY_REGISTRY, identityRegistryAbi } = await import("../src/base.js");
const { PASSPORT_ID_RE, PASSPORT_SERVICE_NAME, parsePassportId, passportService, passportUrl, passportResultLines, resolveForRegister, resolvePassport, savedPassport, savePassport, withPassportService } = await import("../src/passport.js");

const { filled, realSign } = await import("./evm-fake-sign.js");

const ID = "sato:agt:exmpexmpexmp";
const ID2 = "sato:agt:pqrstuvwxy23";
const card = (uri) => JSON.parse(Buffer.from(uri.split(",")[1], "base64").toString());
const settingsFile = () => join(home, "settings.json");

let me;
function reset() {
  home = freshHome();
  me = initWallet().base;
  setPolicy({ chains: "base", perTx: "1", perDay: "2" });
}
reset();

/** The registry's Registered event for `agent`, as a receipt's log. */
const registeredLog = (agent) => ({
  address: IDENTITY_REGISTRY,
  topics: encodeEventTopics({ abi: identityRegistryAbi, eventName: "Registered", args: { agentId: agent, owner: me } }),
  data: encodeAbiParameters([{ type: "string" }], ["data:application/json;base64,e30="]),
});

/** A stub chain client: step one registers agent `agentId` (99046 unless told), step two (setAgentURI) is accepted. Every prepared request is kept in `sent`. */
function client({ owner, agentId = 99046n } = {}) {
  const state = { sent: [], simulated: 0 };
  const c = {
    account: { address: me },
    sleep: async () => {},
    wallet: {
      async prepareTransactionRequest(req) {
        state.sent.push(req);
        return { ...req, ...filled(req), nonce: req.nonce ?? 7 };
      },
      signTransaction: realSign,
    },
    pub: {
      async simulateContract() {
        state.simulated++;
        return {};
      },
      async readContract({ functionName }) {
        if (functionName === "ownerOf") return owner ?? me;
        throw new Error(`unexpected read ${functionName}`);
      },
      async getTransactionReceipt({ hash }) {
        return { transactionHash: hash, status: "success", logs: [] };
      },
      async call() {
        return { data: "0x" };
      },
      async sendRawTransaction() {},
      async waitForTransactionReceipt({ hash }) {
        return { transactionHash: hash, status: "success", logs: state.sent.length === 1 ? [registeredLog(agentId)] : [] };
      },
    },
  };
  return { c, state };
}

/** The data: URI inside a prepared register / setAgentURI request. */
function uriOf(req) {
  const { functionName, args } = decodeFunctionData({ abi: identityRegistryAbi, data: req.data });
  // register(uri) or, with a passport, register(uri, metadata): the uri is the first argument; setAgentURI(agentId, uri): the last.
  return { functionName, uri: functionName === "register" ? args[0] : args[args.length - 1] };
}

// ---------------------------------------------------------------- the file itself

test("the id: only sato:agt: plus 12 characters of the passport alphabet; anything else is refused, never fixed up", () => {
  assert.equal(PASSPORT_ID_RE.source, "^sato:agt:[abcdefghjkmnpqrstuvwxyz23456789]{12}$");
  assert.equal(parsePassportId(ID), ID);
  assert.equal(parsePassportId(`  ${ID}\n`), ID, "surrounding spaces are ignored");
  const bad = [
    "", " ", "none-ish", "sato:agt:", "sato:agt:exmpexmpexm", "sato:agt:exmpexmpexmpp", "sato:agt:EXMPEXMPEXMP", "SATO:AGT:exmpexmpexmp",
    "sato:agt:exmpexmpexm1", "sato:agt:exmpexmpexm0", "sato:agt:exmpexmpexmi", "sato:agt:exmpexmpexml", "sato:agt:exmpexmpexmo",
    "sato:agt:exmpexmpexm-", "sato:agt:exmpexmpex m", "sato:usr:exmpexmpexmp", "https://satohub.ai/passport/exmpexmpexmp", "exmpexmpexmp",
    "sato:agt:exmpexmpexmp/../x", `${ID}\n${ID}`, "sato:agt:exmpexmpexmp\u202e",
  ];
  for (const v of bad) assert.throws(() => parsePassportId(v), /--passport must be a Sato Passport id like sato:agt:/, JSON.stringify(v));
  for (const v of [undefined, null, 12, {}, []]) assert.throws(() => parsePassportId(v), /--passport must be/, String(v));
  assert.throws(() => parsePassportId("x".repeat(5_000)), (e) => e.message.length < 300, "a long value is not echoed whole");
});

test("with a passport, the registration file gets one SatoPassport entry (name, endpoint, version) after the others", () => {
  const c = card(registrationUri({ agentId: 7, name: "Sato Base Agent", description: "test", services: [{ name: "web", endpoint: "https://x.y" }], x402Support: true, passport: ID }));
  assert.deepEqual(c.services, [
    { name: "web", endpoint: "https://x.y" },
    { name: "SatoPassport", endpoint: "https://satohub.ai/passport/exmpexmpexmp", version: "1" },
  ]);
  // Nothing else in the file moved.
  assert.equal(c.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.equal(c.x402Support, true);
  assert.equal(c.active, true);
  assert.deepEqual(c.registrations, [{ agentId: 7, agentRegistry: `eip155:8453:${IDENTITY_REGISTRY}` }]);
  assert.deepEqual(Object.keys(c), ["type", "name", "description", "image", "services", "x402Support", "active", "registrations"]);
  // The entry alone, and the helpers it is built from.
  assert.deepEqual(passportService(ID), { name: PASSPORT_SERVICE_NAME, endpoint: "https://satohub.ai/passport/exmpexmpexmp", version: "1" });
  assert.equal(passportUrl(ID), "https://satohub.ai/passport/exmpexmpexmp");
  const only = card(registrationUri({ name: "a", description: "b", passport: ID2 }));
  assert.deepEqual(only.services, [{ name: "SatoPassport", endpoint: "https://satohub.ai/passport/pqrstuvwxy23", version: "1" }]);
});

test("the entry says nothing about verification, safety or trust: three keys, and the link is the whole claim", () => {
  const entry = passportService(ID);
  assert.deepEqual(Object.keys(entry), ["name", "endpoint", "version"]);
  assert.doesNotMatch(JSON.stringify(entry), /verif|safe|trust|audit|score/i);
});

test("without a passport the file is byte for byte what it was before the option existed", () => {
  // These three data: URIs were produced by registrationUri at v0.5.4, before this change.
  const GOLDEN_SERVICES =
    "data:application/json;base64,eyJ0eXBlIjoiaHR0cHM6Ly9laXBzLmV0aGVyZXVtLm9yZy9FSVBTL2VpcC04MDA0I3JlZ2lzdHJhdGlvbi12MSIsIm5hbWUiOiJTYXRvIEJhc2UgQWdlbnQiLCJkZXNjcmlwdGlvbiI6InRlc3QiLCJpbWFnZSI6IiIsInNlcnZpY2VzIjpbeyJuYW1lIjoid2ViIiwiZW5kcG9pbnQiOiJodHRwczovL3gueSJ9XSwieDQwMlN1cHBvcnQiOnRydWUsImFjdGl2ZSI6dHJ1ZSwicmVnaXN0cmF0aW9ucyI6W3siYWdlbnRJZCI6NywiYWdlbnRSZWdpc3RyeSI6ImVpcDE1NTo4NDUzOjB4ODAwNEExNjlGQjRhMzMyNTEzNkVCMjlmQTBjZUI2RDJlNTM5YTQzMiJ9XX0=";
  const GOLDEN_BARE =
    "data:application/json;base64,eyJ0eXBlIjoiaHR0cHM6Ly9laXBzLmV0aGVyZXVtLm9yZy9FSVBTL2VpcC04MDA0I3JlZ2lzdHJhdGlvbi12MSIsIm5hbWUiOiJTYXRvIEJhc2UgQWdlbnQiLCJkZXNjcmlwdGlvbiI6InRlc3QiLCJpbWFnZSI6IiIsInNlcnZpY2VzIjpbXSwieDQwMlN1cHBvcnQiOmZhbHNlLCJhY3RpdmUiOnRydWUsInJlZ2lzdHJhdGlvbnMiOltdfQ==";
  const GOLDEN_ARB =
    "data:application/json;base64,eyJ0eXBlIjoiaHR0cHM6Ly9laXBzLmV0aGVyZXVtLm9yZy9FSVBTL2VpcC04MDA0I3JlZ2lzdHJhdGlvbi12MSIsIm5hbWUiOiJTYXRvIEFyYml0cnVtIEJvdCIsImRlc2NyaXB0aW9uIjoiR3JvayBCb3Qgb25jaGFpbiBhZ2VudCIsImltYWdlIjoiaHR0cHM6Ly9leGFtcGxlLmNvbS9pLnBuZyIsInNlcnZpY2VzIjpbXSwieDQwMlN1cHBvcnQiOmZhbHNlLCJhY3RpdmUiOnRydWUsInJlZ2lzdHJhdGlvbnMiOlt7ImFnZW50SWQiOjk5MDQ2LCJhZ2VudFJlZ2lzdHJ5IjoiZWlwMTU1OjQyMTYxOjB4ODAwNEExNjlGQjRhMzMyNTEzNkVCMjlmQTBjZUI2RDJlNTM5YTQzMiJ9XX0=";
  assert.equal(registrationUri({ agentId: 7, name: "Sato Base Agent", description: "test", services: [{ name: "web", endpoint: "https://x.y" }], x402Support: true }), GOLDEN_SERVICES);
  assert.equal(registrationUri({ name: "Sato Base Agent", description: "test" }), GOLDEN_BARE);
  assert.equal(registrationUri({ agentId: 99046, name: "Sato Arbitrum Bot", description: "Grok Bot onchain agent", image: "https://example.com/i.png", chain: "arbitrum" }), GOLDEN_ARB);
  // An absent passport is the same thing however it is spelled.
  for (const passport of [undefined, null]) {
    assert.equal(registrationUri({ name: "Sato Base Agent", description: "test", passport }), GOLDEN_BARE);
  }
  // The caller's own list is returned as it was given (same array), so nothing about it can change.
  const list = [{ name: "web", endpoint: "https://x.y" }];
  assert.equal(withPassportService(list, undefined), list);
  assert.equal(withPassportService(list, null), list);
});

test("no duplicate entry: a SatoPassport entry the caller passed (any case) is replaced, the other services stay", () => {
  const given = [
    { name: "web", endpoint: "https://x.y" },
    { name: "SatoPassport", endpoint: "https://elsewhere.example/p/zzz", version: "9" },
    { name: " satopassport ", endpoint: "https://elsewhere.example/q" },
    { name: "MCP", endpoint: "https://mcp.example/", version: "2025-06-18" },
  ];
  const before = JSON.stringify(given);
  const c = card(registrationUri({ name: "a", description: "b", services: given, passport: ID }));
  assert.deepEqual(c.services, [
    { name: "web", endpoint: "https://x.y" },
    { name: "MCP", endpoint: "https://mcp.example/", version: "2025-06-18" },
    { name: "SatoPassport", endpoint: "https://satohub.ai/passport/exmpexmpexmp", version: "1" },
  ]);
  assert.equal(c.services.filter((s) => /satopassport/i.test(s.name)).length, 1);
  assert.equal(JSON.stringify(given), before, "the caller's list is not changed");
  // Run twice over its own output: still one.
  const again = card(registrationUri({ name: "a", description: "b", services: c.services, passport: ID2 }));
  assert.equal(again.services.filter((s) => /satopassport/i.test(s.name)).length, 1);
  assert.equal(again.services.at(-1).endpoint, "https://satohub.ai/passport/pqrstuvwxy23");
  // With no passport the caller's own entry is left alone (the option is the only thing that touches it).
  assert.deepEqual(card(registrationUri({ name: "a", description: "b", services: given })).services, given);
});

test("an invalid id throws a plain error before the file is built", () => {
  for (const passport of ["", "sato:agt:short", "sato:agt:ABCDEFGHJKMN", "nope", 5]) {
    assert.throws(() => registrationUri({ name: "a", description: "b", passport }), /--passport must be a Sato Passport id/, String(passport));
  }
});

// ---------------------------------------------------------------- registering

test("register --passport: both transactions carry the entry, the id is saved, and Sato Hub is never called", async () => {
  reset();
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched++;
    throw new Error("no network in this test");
  };
  try {
    const { c, state } = client();
    const r = await registerAgent({ name: "Sato Base Agent", description: "test", services: [{ name: "web", endpoint: "https://x.y" }], passport: ID }, c);
    assert.equal(fetched, 0, "register made no network call of its own (the chain is the stub)");
    assert.equal(r.agent_id, "99046");
    assert.equal(r.passport, ID);
    assert.equal(r.passport_url, "https://satohub.ai/passport/exmpexmpexmp");
    assert.equal(state.sent.length, 2);
    const [one, two] = state.sent.map(uriOf);
    assert.equal(one.functionName, "register");
    assert.equal(two.functionName, "setAgentURI");
    for (const { uri } of [one, two]) {
      const s = card(uri).services;
      assert.deepEqual(s, [{ name: "web", endpoint: "https://x.y" }, { name: "SatoPassport", endpoint: "https://satohub.ai/passport/exmpexmpexmp", version: "1" }]);
    }
    assert.deepEqual(card(two.uri).registrations, [{ agentId: 99046, agentRegistry: `eip155:8453:${IDENTITY_REGISTRY}` }], "the final file names the new agent id");
    // Saved in settings.json (beside the policy) and logged as a settings change.
    const saved = JSON.parse(readFileSync(settingsFile(), "utf8"));
    assert.equal(saved.passport, ID);
    assert.equal(saved.schema, "sato-agent.settings/v1");
    assert.equal(savedPassport(), ID);
    assert.ok(entries().some((e) => e.kind === "settings" && e.status === "passport_set" && e.to === ID && e.from === null));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("register with no passport anywhere: the same two files as before, nothing saved, no passport in the result", async () => {
  reset();
  const { c, state } = client();
  const r = await registerAgent({ name: "Sato Base Agent", description: "test" }, c);
  assert.deepEqual(Object.keys(r), ["agent_id", "registry", "tx", "explorer"]);
  assert.equal(state.sent.length, 2);
  for (const req of state.sent) {
    assert.equal(card(uriOf(req).uri).services.length, 0);
    assert.equal(uriOf(req).uri, registrationUri({ agentId: uriOf(req).functionName === "register" ? undefined : 99046, name: "Sato Base Agent", description: "test" }));
  }
  assert.throws(() => readFileSync(settingsFile(), "utf8"), /ENOENT/, "settings.json was not even created");
  assert.equal(entries().filter((e) => e.kind === "settings").length, 0);
});

test("an invalid id stops register before anything is simulated, signed or saved", async () => {
  reset();
  for (const passport of ["sato:agt:ABCDEFGHJKMN", "sato:agt:abc", "", "https://satohub.ai/passport/exmpexmpexmp"]) {
    const { c, state } = client();
    await assert.rejects(registerAgent({ name: "Sato Base Agent", description: "test", passport }, c), /--passport must be a Sato Passport id/, JSON.stringify(passport));
    assert.equal(state.sent.length, 0, "nothing prepared or sent");
    assert.equal(state.simulated, 0, "not even simulated");
  }
  assert.throws(() => readFileSync(settingsFile(), "utf8"), /ENOENT/, "nothing saved");
  assert.equal(entries().filter((e) => e.kind !== "policy" && e.kind !== "wallet").length, 0, "nothing in the ledger but the policy and the wallet set up above");
  // Same on a --resume.
  const { c, state } = client();
  await assert.rejects(registerAgent({ name: "Sato Base Agent", description: "test", resume: 4242, passport: "nope" }, c), /--passport must be/);
  assert.equal(state.sent.length, 0);
});

test("a registration that is refused before signing does not save the passport", async () => {
  reset();
  // The owner chose Base only: BNB Chain is refused by the policy check.
  const a = client();
  await assert.rejects(registerAgent({ name: "x", description: "y", chain: "bnb", passport: ID }, a.c), /set to work on base only/);
  assert.equal(a.state.sent.length, 0);
  // A --resume for an agent this wallet does not own.
  const b = client({ owner: "0x9999999999999999999999999999999999999999" });
  await assert.rejects(registerAgent({ name: "x", description: "y", resume: 5151, passport: ID }, b.c), /belongs to 0x9999.*nothing was signed/s);
  assert.equal(b.state.sent.length, 0);
  assert.equal(savedPassport(), null, "neither refusal saved it");
  assert.throws(() => readFileSync(settingsFile(), "utf8"), /ENOENT/);
  // This wallet already registered an agent and did not say --again.
  const ok = client();
  await registerAgent({ name: "x", description: "y", passport: ID }, ok.c);
  await assert.rejects(registerAgent({ name: "x", description: "y", passport: ID2 }, client().c), /already registered agent id 99046; add --again/);
  assert.equal(savedPassport(), ID, "the refused call did not replace the saved passport");
});

test("the saved passport survives the update path: a later --resume with no --passport writes the same entry", async () => {
  reset();
  const first = client();
  await registerAgent({ name: "Sato Base Agent", description: "test", passport: ID }, first.c);
  // Later, in a new process in real life (settings.json is the only thing carried over): finish or refresh the file with --resume.
  const later = client();
  const r = await registerAgent({ name: "Sato Base Agent", description: "test", resume: 99046 }, later.c);
  assert.equal(later.state.sent.length, 1, "only setAgentURI");
  const { functionName, uri } = uriOf(later.state.sent[0]);
  assert.equal(functionName, "setAgentURI");
  assert.deepEqual(card(uri).services, [{ name: "SatoPassport", endpoint: "https://satohub.ai/passport/exmpexmpexmp", version: "1" }]);
  assert.equal(r.passport, ID);
  assert.equal(r.passport_url, "https://satohub.ai/passport/exmpexmpexmp");
  assert.equal(entries().filter((e) => e.status === "passport_set").length, 1, "an unchanged passport is not logged again");
});

test("a failed step two leaves the passport saved, so the --resume the error names writes it", async () => {
  reset();
  const { c, state } = client();
  c.pub.call = async () => {
    throw Object.assign(new Error("Execution reverted for an unknown reason."), { shortMessage: "Execution reverted for an unknown reason." });
  };
  await assert.rejects(registerAgent({ name: "Sato Base Agent", description: "test", passport: ID }, c), /registered as agent 99046, but writing its registration file failed.*--resume 99046/s);
  assert.equal(state.sent.length, 1, "only step one was sent");
  assert.equal(card(uriOf(state.sent[0]).uri).services.at(-1).name, "SatoPassport", "step one already carried it");
  assert.equal(savedPassport(), ID);
  const retry = client();
  await registerAgent({ name: "Sato Base Agent", description: "test", resume: 99046 }, retry.c);
  assert.equal(card(uriOf(retry.state.sent[0]).uri).services.at(-1).endpoint, "https://satohub.ai/passport/exmpexmpexmp");
});

test("a new --passport replaces the saved one; none drops it and later files carry no entry", async () => {
  reset();
  await registerAgent({ name: "n", description: "d", passport: ID }, client().c);
  const swap = client();
  await registerAgent({ name: "n", description: "d", resume: 99046, passport: ID2 }, swap.c);
  assert.equal(card(uriOf(swap.state.sent[0]).uri).services.at(-1).endpoint, "https://satohub.ai/passport/pqrstuvwxy23");
  assert.equal(savedPassport(), ID2);
  const drop = client();
  const r = await registerAgent({ name: "n", description: "d", resume: 99046, passport: null }, drop.c);
  assert.deepEqual(card(uriOf(drop.state.sent[0]).uri).services, []);
  assert.equal(r.passport, undefined);
  assert.equal(savedPassport(), null);
  assert.equal("passport" in JSON.parse(readFileSync(settingsFile(), "utf8")), false);
  const after = client();
  await registerAgent({ name: "n", description: "d", resume: 99046 }, after.c);
  assert.deepEqual(card(uriOf(after.state.sent[0]).uri).services, [], "nothing saved, nothing added");
  assert.deepEqual(entries().filter((e) => e.kind === "settings").map((e) => [e.status, e.from, e.to]), [
    ["passport_set", null, ID],
    ["passport_set", ID, ID2],
    ["passport_cleared", ID2, null],
  ]);
});

// ---------------------------------------------------------------- another agent from the same wallet (--again)

/** The services of the file in each prepared request (register, then setAgentURI). */
const servicesSent = (state) => state.sent.map((req) => card(uriOf(req).uri).services);
const PASSPORT_ENTRY = { name: "SatoPassport", endpoint: "https://satohub.ai/passport/exmpexmpexmp", version: "1" };
const PASSPORT_ENTRY_2 = { name: "SatoPassport", endpoint: "https://satohub.ai/passport/pqrstuvwxy23", version: "1" };

/** Agent 99046 registered with the first passport (saved), as every --again test below starts. */
async function firstAgentWithPassport() {
  reset();
  await registerAgent({ name: "First", description: "d", passport: ID }, client().c);
  assert.equal(savedPassport(), ID);
}

test("--again with no --passport: the second agent's file has no SatoPassport entry, the saved one is left alone, and the result says it was skipped", async () => {
  await firstAgentWithPassport();
  const settingsBefore = readFileSync(settingsFile(), "utf8");
  const rowsBefore = entries().filter((e) => e.kind === "settings").length;
  const second = client({ agentId: 99047n });
  const r = await registerAgent({ name: "Second", description: "d", again: true }, second.c);
  assert.equal(r.agent_id, "99047");
  assert.equal(second.state.sent.length, 2);
  for (const services of servicesSent(second.state)) assert.deepEqual(services, [], "no SatoPassport entry in either transaction");
  assert.equal(r.passport, undefined);
  assert.equal(r.passport_url, undefined);
  assert.equal(r.passport_skipped, ID, "the saved id that was left out is named, so the caller can say so");
  assert.equal(readFileSync(settingsFile(), "utf8"), settingsBefore, "settings.json is byte for byte as it was");
  assert.equal(entries().filter((e) => e.kind === "settings").length, rowsBefore, "no settings row");
});

test("the skipped line gives the reason that is true, and it is handed to the caller before anything is signed", async () => {
  await firstAgentWithPassport();
  const told = async (opts, c = client({ agentId: 99047n })) => {
    const plans = [];
    await registerAgent({ name: "Second", description: "d", ...opts }, c.c, {
      authorize: async (plan) => {
        assert.equal(c.state.sent.length, 0, "nothing is prepared or signed yet");
        assert.equal(c.state.reads ?? 0, 0);
        plans.push(plan);
      },
    });
    assert.equal(plans.length, 1);
    assert.deepEqual([plans[0].passport, plans[0].leftOut], [null, ID]);
    return plans[0].notes;
  };
  const line = (why) => `The saved Sato Passport link (${ID}) is not added to this registration file: ${why}, and a passport belongs to one agent. Add --passport <this agent's own id> to give it one.`;
  assert.deepEqual(await told({ again: true }), [line("--again says that this is another agent from the same wallet")]);
  assert.deepEqual(await told({ resume: 99047 }), [line("this computer's ledger has agent 99047 marked as another agent from the same wallet")]);
  // As an older kit wrote it: no mark, listed after the first one.
  record({ kind: "register", status: "registered", chain: "base", usd: 0, agent_id: "99048", tx: `0x${"8".repeat(64)}` });
  assert.deepEqual(await told({ resume: 99048 }), [line("this computer's ledger lists agent 99046 before agent 99048, so this is another agent from the same wallet")]);
});

test("--again with --passport: that entry, for that file alone (not saved; the saved passport stays)", async () => {
  await firstAgentWithPassport();
  const rowsBefore = entries().filter((e) => e.kind === "settings").length;
  const second = client({ agentId: 99047n });
  const r = await registerAgent({ name: "Second", description: "d", again: true, passport: ID2 }, second.c);
  for (const services of servicesSent(second.state)) assert.deepEqual(services, [PASSPORT_ENTRY_2]);
  assert.equal(r.passport, ID2);
  assert.equal(r.passport_url, "https://satohub.ai/passport/pqrstuvwxy23");
  assert.equal(r.passport_skipped, undefined, "nothing was skipped: no note");
  assert.equal(savedPassport(), ID, "the first agent's passport is still the saved one");
  assert.equal(entries().filter((e) => e.kind === "settings").length, rowsBefore, "and nothing was logged as a change");
});

test("--again with --passport none: no entry, no skipped note (it was asked for), the saved passport is not dropped", async () => {
  await firstAgentWithPassport();
  const second = client({ agentId: 99047n });
  const r = await registerAgent({ name: "Second", description: "d", again: true, passport: null }, second.c);
  for (const services of servicesSent(second.state)) assert.deepEqual(services, []);
  assert.equal(r.passport, undefined);
  assert.equal(r.passport_skipped, undefined);
  assert.equal(savedPassport(), ID);
});

test("--again with a bad --passport is refused before anything is sent, like any other bad id", async () => {
  await firstAgentWithPassport();
  const second = client({ agentId: 99047n });
  await assert.rejects(registerAgent({ name: "Second", description: "d", again: true, passport: "sato:agt:nope" }, second.c), /--passport must be a Sato Passport id/);
  assert.equal(second.state.sent.length, 0);
  assert.equal(second.state.simulated, 0);
});

test("--resume keeps the saved entry for the wallet's first agent, also after a second agent was registered; --resume with --again says that it is another agent, so it does not", async () => {
  await firstAgentWithPassport();
  await registerAgent({ name: "Second", description: "d", again: true }, client({ agentId: 99047n }).c);
  // The first agent (99046): the saved passport, as before.
  const resumeFirst = client();
  const r = await registerAgent({ name: "First", description: "d", resume: 99046 }, resumeFirst.c);
  assert.deepEqual(servicesSent(resumeFirst.state), [[PASSPORT_ENTRY]]);
  assert.equal(r.passport, ID);
  assert.equal(r.passport_skipped, undefined);
  // With --again on the command: the command states that this is another agent, and it is believed even about an id the ledger holds.
  const both = client();
  const r2 = await registerAgent({ name: "First", description: "d", resume: 99046, again: true }, both.c);
  assert.deepEqual(servicesSent(both.state), [[]]);
  assert.equal(r2.passport_skipped, ID, "and the result says that the saved one was left out");
  assert.equal(savedPassport(), ID);
  // --again on the command was about that run alone: the ledger still shows it as the first one.
  const plain = client();
  await registerAgent({ name: "First", description: "d", resume: 99046 }, plain.c);
  assert.deepEqual(servicesSent(plain.state), [[PASSPORT_ENTRY]]);
});

// ---------------------------------------------------------------- an agent the ledger does not know: the owner says which

/** `registerAgent` with these options is refused before a chain is read, anything signed or a row or setting written. Returns the refusal. */
async function undecided(opts) {
  const { c, state } = client();
  c.pub.readContract = async () => assert.fail("a chain was read");
  const ledger = readFileSync(paths.ledger(), "utf8");
  const settings = readFileSync(settingsFile(), "utf8");
  const err = await registerAgent({ name: "Plain", description: "d", ...opts }, c, { authorize: async () => assert.fail("asked for approval") }).catch((e) => e);
  assert.ok(err instanceof Refused, String(err?.stack ?? err));
  assert.equal(err.refusals.length, 1);
  assert.equal(err.refusals[0].rule, "passport_undecided");
  assert.equal(state.sent.length, 0);
  assert.equal(readFileSync(paths.ledger(), "utf8"), ledger, "no row was written");
  assert.equal(readFileSync(settingsFile(), "utf8"), settings);
  return err.refusals[0];
}
const row = (e) => record({ status: "registered", chain: "base", usd: 0, ...e });
const hash = (n) => `0x${String(n).padStart(64, "0")}`;
/** What an older kit wrote for a registration: no mark on it, also with --again. */
const oldSent = (n) => row({ kind: "register_sent", status: "signed", tx: hash(n) });
const oldDone = (agent, n) => row({ kind: "register", agent_id: String(agent), ...(n ? { tx: hash(n) } : {}) });
const oldFile = (agent) => row({ kind: "register_uri", status: "confirmed", agent_id: String(agent), tx: hash(`9${agent}`) });

test("a --resume of an agent the ledger does not know, with a saved passport: refused, with the sentence and the two commands, whatever else the ledger holds", async () => {
  const ledgers = {
    "nothing at all": () => {},
    "only another id, registered by an older kit": () => (oldSent(1), oldDone(99047, 1)),
    "only another id, marked": () => row({ kind: "register", agent_id: "99047", another_agent: true }),
    "only an unconfirmed --again": () => row({ kind: "register_sent", status: "signed", tx: hash(1), another_agent: true }),
    "only an unconfirmed registration of an older kit, which does not say whether --again was typed": () => oldSent(1),
    "an agent on another chain": () => row({ kind: "register", agent_id: "99046", chain: "bnb", tx: hash(3) }),
  };
  for (const [what, fill] of Object.entries(ledgers)) {
    reset();
    savePassport(ID);
    fill();
    const r = await undecided({ resume: 99046 });
    assert.equal(r.message, `The saved Sato Passport (${ID}) belongs to one agent, and this computer's ledger does not show whether that is agent 99046. --resume writes the whole registration file again, so the owner has to say whether it links to that passport. Nothing was signed, sent or saved.`, what);
    assert.deepEqual(r.choices.include.args, ["register", "--resume", "99046", "--passport", ID, "--name", "Plain", "--description", "d"], what);
    assert.deepEqual(r.choices.leave_out.args, ["register", "--resume", "99046", "--passport", "none", "--name", "Plain", "--description", "d"], what);
  }
});

test("the owner's answer about an unknown agent: the saved id is written and kept from then on; none leaves it out, keeps it saved, and is never taken for a mark of another agent", async () => {
  const start = () => {
    reset();
    savePassport(ID);
    oldSent(1);
    oldDone(99047, 1);
  };
  start();
  const include = client();
  const r = await registerAgent({ name: "First", description: "d", resume: 99046, passport: ID }, include.c);
  assert.deepEqual(servicesSent(include.state), [[PASSPORT_ENTRY]]);
  assert.equal(keepsPassport(r), true);
  assert.deepEqual(entries().filter((e) => e.agent_id === "99046").map(({ id, ts, tx, ...e }) => e), [
    { kind: "register_uri", status: "signed", chain: "base", usd: 0, agent_id: "99046", passport: ID, tx_nonce: 7, tx_max_fee: "0", tx_tip: "0" },
    { kind: "register_uri", status: "confirmed",chain: "base", usd: 0, agent_id: "99046", passport: ID },
    { kind: "register", status: "registered", chain: "base", usd: 0, agent_id: "99046" },
  ]);
  const later = client();
  await registerAgent({ name: "First", description: "d", resume: 99046 }, later.c);
  assert.deepEqual(servicesSent(later.state), [[PASSPORT_ENTRY]], "a plain --resume keeps it now");
  // The other one was taken for the first agent before. Its file never had the passport, and now the ledger shows whose it is.
  assert.match((await undecided({ resume: 99047 })).message, /whether that is agent 99047\. The last file written here with that link is agent 99046's\. --resume writes/);

  start();
  const leave = client();
  const r2 = await registerAgent({ name: "First", description: "d", resume: 99046, passport: null }, leave.c, { authorize: async (plan) => assert.deepEqual(plan, { passport: null, leftOut: ID, notes: [`The saved Sato Passport link (${ID}) is not added to this registration file. It stays saved on this computer, because the ledger does not show whether it is agent 99046's.`] }) });
  assert.deepEqual(servicesSent(leave.state), [[]]);
  assert.equal(r2.passport_skipped, undefined, "it was asked for");
  assert.equal(savedPassport(), ID);
  assert.equal(entries().some((e) => "another_agent" in e), false);
  await undecided({ resume: 99046 }); // and the next plain --resume asks again, it does not skip it

  // Another id than the saved one: for that file, and the saved one stays.
  start();
  const own = client();
  const r3 = await registerAgent({ name: "First", description: "d", resume: 99046, passport: ID2 }, own.c);
  assert.deepEqual(servicesSent(own.state), [[PASSPORT_ENTRY_2]]);
  assert.equal(savedPassport(), ID);
  assert.equal(keepsPassport(r3), false);
});

test("an unknown agent and no saved passport: nothing is at stake, so it carries on, without a mark; an id given is saved only when the ledger lists no other agent", async () => {
  for (const other of [false, true]) {
    reset();
    if (other) (oldSent(1), oldDone(99047, 1));
    const plain = client();
    await registerAgent({ name: "First", description: "d", resume: 99046 }, plain.c, { authorize: async (plan) => assert.deepEqual(plan, { passport: null, leftOut: null, notes: [] }) });
    assert.deepEqual(servicesSent(plain.state), [[]]);
    assert.equal(entries().some((e) => "another_agent" in e), false);
    const given = client();
    const r = await registerAgent({ name: "First", description: "d", resume: 99046, passport: ID }, given.c);
    assert.deepEqual(servicesSent(given.state), [[PASSPORT_ENTRY]]);
    assert.equal(savedPassport(), other ? null : ID, "saved, it could reach agent 99047's file");
    assert.equal(keepsPassport(r), !other);
    // The next plain --resume: kept when it was saved, else the owner hears that this file loses the link the last one had.
    const next = client();
    const notes = other ? [`The last registration file this computer wrote for agent 99046 links to Sato Passport ${ID}, and this one does not. Add --passport ${ID} to keep that link.`] : [];
    await registerAgent({ name: "First", description: "d", resume: 99046 }, next.c, { authorize: async (plan) => assert.deepEqual(plan.notes, notes) });
    assert.deepEqual(servicesSent(next.state), [other ? [] : [PASSPORT_ENTRY]]);
  }
});

test("ledgers of an older kit, which never says that --again was typed: the first agent keeps the saved passport, a later one never gets it, and one that cannot be told is refused", async () => {
  const cases = [
    { what: "one agent, sent and registered here", rows: () => (oldSent(1), oldDone(1, 1), oldFile(1)), 1: "first" },
    { what: "one agent, as v0.1 wrote it (no register_sent row, no chain)", rows: () => record({ kind: "register", status: "registered", usd: 0, agent_id: "1", tx: hash(1) }), 1: "first" },
    { what: "a second one after it", rows: () => (oldSent(1), oldDone(1, 1), oldFile(1), oldSent(2), oldDone(2, 2), oldFile(2)), 1: "first", 2: "another" },
    { what: "registered after a registration that was never settled: that one can be the first agent, with --again typed here", rows: () => (oldSent(1), oldSent(2), oldDone(2, 2), oldFile(2)), 2: "unknown" },
    { what: "the unsettled one came later", rows: () => (oldSent(1), oldDone(1, 1), oldFile(1), oldSent(2)), 1: "first", 2: "unknown" },
    { what: "listed by a --resume, with nothing else", rows: () => (oldFile(1), oldDone(1)), 1: "unknown" },
    { what: "listed by a --resume after another one: its place says nothing about its age", rows: () => (oldSent(2), oldDone(2, 2), oldFile(2), oldFile(1), oldDone(1)), 1: "unknown", 2: "first" },
    { what: "finished by a --resume that found its transaction", rows: () => (oldSent(1), oldFile(1), oldDone(1, 1)), 1: "first" },
    { what: "the same, after another one was registered", rows: () => (oldSent(2), oldDone(2, 2), oldFile(2), oldSent(1), oldFile(1), oldDone(1, 1)), 1: "another", 2: "first" },
    { what: "sent first, and finished by a --resume only after a second one (--again) was registered", rows: () => (oldSent(1), oldSent(2), oldDone(2, 2), oldFile(2), oldFile(1), oldDone(1, 1)), 1: "first", 2: "another" },
    { what: "the same, before the second one's file was written", rows: () => (oldSent(1), oldSent(2), oldDone(2, 2), oldFile(1), oldDone(1, 1)), 1: "first", 2: "another" },
  ];
  for (const { what, rows, ...expected } of cases) {
    reset();
    savePassport(ID);
    rows();
    for (const [agent, kind] of Object.entries(expected)) {
      assert.equal(agentStanding(agent, { saved: ID }).kind, kind, `${what}: agent ${agent}`);
      if (kind === "unknown") await undecided({ resume: agent });
    }
  }
});

test("a registration file whose transaction is not confirmed: never taken for a written one, and never lost from sight", () => {
  const file = (agent, status, more = {}) => row({ kind: "register_uri", status, usd: 0, agent_id: String(agent), tx: hash(`8${agent}`), passport: ID, ...more });
  /** `reconcile`'s line: it names only the row and its outcome. */
  const settle = (r, status) => record({ id: r.id, status, reconciled: true });
  const kind = (agent) => agentStanding(agent, { saved: ID });
  const start = () => (reset(), savePassport(ID));

  // Of an agent the ledger does not know, sent by a --resume: still not known while it is open, and its own once it went through.
  start();
  let open = file(1, "signed");
  assert.deepEqual([kind(1).kind, kind(1).linkedTo], ["unknown", null]);
  settle(open, "confirmed");
  assert.equal(kind(1).kind, "first");
  start();
  settle(file(1, "signed"), "failed");
  assert.equal(kind(1).kind, "unknown", "a file that was never written shows nothing");

  // Of another agent, sent with the saved passport after the first agent's file: whose the passport is now depends on it.
  start();
  file(1, "confirmed");
  open = file(2, "signed");
  assert.deepEqual([kind(1).kind, kind(1).linkedTo, kind(2).kind, kind(2).linkedTo], ["unknown", null, "unknown", "1"]);
  settle(open, "failed");
  assert.deepEqual([kind(1).kind, kind(2).kind], ["first", "unknown"]);
  open = file(2, "signed");
  settle(open, "confirmed");
  assert.deepEqual([kind(1).kind, kind(1).linkedTo, kind(2).kind], ["unknown", "2", "first"]);
  // One that carries it for that file only says nothing about whose it is.
  start();
  file(1, "confirmed");
  file(2, "signed", { passport_only_here: true });
  assert.equal(kind(1).kind, "first");

  // Registered here, with only its own file open: it stays the first agent.
  start();
  oldSent(1), oldDone(1, 1), file(1, "signed");
  assert.equal(kind(1).kind, "first");
});

test("a row of a transaction that was marked when it was sent is another agent's, also when the ledger learned that only from its receipt", async () => {
  reset();
  savePassport(ID);
  row({ kind: "register_sent", status: "signed", tx: hash(1), another_agent: true });
  const finish = client();
  finish.c.pub.getTransactionReceipt = async ({ hash: h }) => ({ transactionHash: h, status: "success", logs: [registeredLog(99047n)] });
  await registerAgent({ name: "Second", description: "d", resume: 99047, passport: null }, finish.c);
  const own = entries().find((e) => e.kind === "register");
  assert.deepEqual([own.agent_id, own.tx, "another_agent" in own], ["99047", hash(1), false]);
  assert.deepEqual(agentStanding(99047, { saved: ID }), { kind: "another", why: "marked", id: "99047" });
});

test("the two commands hold everything that was typed, one line each, and a shell reads them back as typed", async () => {
  reset();
  savePassport(ID);
  const typed = { name: "Bot's \"one\" $HOME `id`", description: "-starts with a dash\nand has a line break, \u202e and \\n", image: "https://x.example/a b.png", services: [{ name: "web", endpoint: "https://x.y/?a=1&b=2" }, { name: "MCP", endpoint: "https://mcp.example/" }], x402Support: true };
  for (const json of [false, true]) {
    const { choices } = await undecided({ resume: "0099046", ...typed, json });
    for (const [choice, passport] of [["include", ID], ["leave_out", "none"]]) {
      const { args, command } = choices[choice];
      assert.deepEqual(args, ["register", "--resume", "99046", "--passport", passport, "--name", typed.name, `--description=${typed.description}`, "--image", typed.image, "--service", "web=https://x.y/?a=1&b=2", "--service", "MCP=https://mcp.example/", "--x402-support", ...(json ? ["--json"] : [])]);
      assert.equal(/[\p{Cc}\p{Cf}]/u.test(command), false, "one line, no hidden character");
      for (const shell of ["bash", "zsh"].filter((s) => existsSync(`/bin/${s}`))) {
        const back = execFileSync(`/bin/${shell}`, [...(shell === "zsh" ? ["-f"] : ["--norc"]), "-c", `sato-agent() { printf '%s\\0' "$@"; }; ${command}`], { encoding: "utf8" });
        assert.deepEqual(back.split("\0").slice(0, -1), args, shell);
      }
    }
  }
});

test("a second agent whose step one is not confirmed: the error prints the --resume with --again, and a plain --resume of it does not take the saved passport either", async () => {
  // `recorded`: whether the ledger holds the first agent's registration. Without it, only the mark on the unconfirmed one tells.
  for (const recorded of [true, false]) {
    if (recorded) await firstAgentWithPassport();
    else {
      reset();
      savePassport(ID);
    }
    const second = client({ agentId: 99047n });
    second.c.pub.waitForTransactionReceipt = async () => {
      throw Object.assign(new Error("Timed out while waiting for the transaction."), { name: "WaitForTransactionReceiptTimeoutError" });
    };
    const err = await registerAgent({ name: "Second", description: "d", again: true, passport: ID2 }, second.c).catch((e) => e);
    assert.ok(err instanceof Pending, "still signed and not confirmed (exit 4)");
    assert.match(err.message, /Do NOT retry; check https:\/\/basescan\.org\/tx\/0x[0-9a-f]{64} first\.\nIf it did go through, that link shows the new agent id\. Then finish with: /);
    assert.deepEqual(optionsOf(err.message.replace("<agent id>", "99047")), { name: "Second", description: "d", resume: "99047", again: true, passport: ID2 });
    assert.equal(entries().findLast((e) => e.kind === "register_sent").another_agent, true);

    for (const time of ["first", "second"]) {
      const plain = client();
      // A plain --resume cannot tell which of the two this id is, so it is refused; the owner says it is the other one.
      if (time === "first") {
        await undecided({ resume: 99047 });
        await registerAgent({ name: "Second", description: "d", resume: 99047, again: true, passport: null }, plain.c);
      } else {
        const r = await registerAgent({ name: "Second", description: "d", resume: 99047 }, plain.c);
        assert.equal(r.passport_skipped, ID);
      }
      assert.deepEqual(servicesSent(plain.state), [[]], `recorded: ${recorded}, the ${time} time`);
    }
    assert.equal(savedPassport(), ID);
  }
  // A first registration that is not confirmed: its row has no mark, and the command names its passport, because the ledger cannot tell later
  // that this id is the one it sent.
  reset();
  const first = client();
  first.c.pub.sendRawTransaction = async () => {
    throw new Error("socket hang up");
  };
  const err = await registerAgent({ name: "First", description: "d", passport: ID }, first.c).catch((e) => e);
  assert.ok(err instanceof Pending);
  assert.deepEqual(optionsOf(err.message.replace("<agent id>", "99046")), { name: "Second", description: "d", resume: "99046", passport: ID });
  assert.equal("another_agent" in entries().find((e) => e.kind === "register_sent"), false);
  await undecided({ resume: 99046 });
  const printed = client();
  await registerAgent({ name: "First", description: "d", resume: 99046, passport: ID }, printed.c);
  assert.deepEqual(servicesSent(printed.state), [[PASSPORT_ENTRY]]);
  const plain = client();
  await registerAgent({ name: "First", description: "d", resume: 99046 }, plain.c);
  assert.deepEqual(servicesSent(plain.state), [[PASSPORT_ENTRY]], "and from then on by itself");
  // With no passport anywhere there is nothing to say.
  reset();
  const none = client();
  none.c.pub.sendRawTransaction = first.c.pub.sendRawTransaction;
  await assert.rejects(registerAgent({ name: "First", description: "d" }, none.c), (e) => e instanceof Pending && !/--resume/.test(e.message));
});

test("a second agent finished with --resume --again keeps being another agent on a later plain --resume, also when the first one was never recorded", async () => {
  reset();
  savePassport(ID); // the first agent's, whose registration is not in this ledger
  await registerAgent({ name: "Second", description: "d", resume: 99047, again: true }, client().c);
  assert.equal(entries().find((e) => e.kind === "register" && e.agent_id === "99047").another_agent, true, "its row says so");
  const plain = client();
  const r = await registerAgent({ name: "Second", description: "d", resume: 99047 }, plain.c);
  assert.deepEqual(servicesSent(plain.state), [[]]);
  assert.equal(r.passport_skipped, ID);
  // A fresh --again registration marks its rows too; the first agent's have no mark.
  await firstAgentWithPassport();
  await registerAgent({ name: "Second", description: "d", again: true }, client({ agentId: 99047n }).c);
  assert.deepEqual(entries().filter((e) => /^register(_sent)?$/.test(e.kind)).map((e) => [e.kind, e.agent_id, e.another_agent]), [["register_sent", undefined, undefined], ["register", "99046", undefined], ["register_sent", undefined, true], ["register", "99047", true]]);
});

/** The options `registerAgent` gets from the `register` command at the end of `message`, as the CLI would read them. */
function optionsOf(message) {
  const [, command] = /(sato-agent register --resume .*)$/.exec(message);
  const words = command.split(" ").slice(2);
  const o = { name: "Second", description: "d" };
  while (words.length) {
    const flag = words.shift();
    if (flag === "--again") o.again = true;
    else if (["--resume", "--passport", "--chain"].includes(flag)) o[flag.slice(2)] = words.shift();
    else {
      assert.ok(["--name", "--description"].includes(flag), `unknown flag in the printed command: ${flag}`);
      assert.equal(words.shift(), "...");
    }
  }
  return o;
}

test("a second agent whose step one could not be recorded: the exact command that was printed finishes it without the first agent's saved passport, and registers nothing", async () => {
  // How the second agent's own passport reaches its file: not at all, from the first command (so the error prints it), or added to the printed command.
  for (const { given, added, entry } of [{ entry: [] }, { given: ID2, entry: [PASSPORT_ENTRY_2] }, { added: ID2, entry: [PASSPORT_ENTRY_2] }]) {
    await firstAgentWithPassport();
    const settingsBefore = readFileSync(settingsFile(), "utf8");
    const second = client({ agentId: 99047n });
    const wait = second.c.pub.waitForTransactionReceipt;
    let refused;
    second.c.pub.waitForTransactionReceipt = async (q) => {
      chmodSync(paths.ledger(), 0o400); // the disk refuses the next line
      try {
        record({ kind: "check", status: "probe" });
      } catch (e) {
        refused = e.code;
      }
      return wait(q);
    };
    const err = await registerAgent({ name: "Second", description: "d", again: true, passport: given }, second.c)
      .catch((e) => e)
      .finally(() => chmodSync(paths.ledger(), 0o600));
    assert.equal(refused, "EACCES", "the ledger really could not be written");
    assert.equal(entries().some((e) => e.kind === "register" && e.agent_id === "99047"), false, "so it does not know the second agent");
    assert.equal(second.state.sent.length, 1, "one transaction so far: step one");

    // The ledger can be written again, and the owner runs what was printed.
    const opts = optionsOf(err.message);
    assert.equal(opts.resume, "99047");
    const finish = client();
    const r = await registerAgent({ ...opts, ...(added ? { passport: added } : {}) }, finish.c);
    assert.deepEqual(finish.state.sent.map((req) => uriOf(req).functionName), ["setAgentURI"], "one transaction, and not a registration");
    assert.deepEqual(servicesSent(finish.state), [entry], "never the first agent's passport");
    assert.equal(r.agent_id, "99047");
    assert.equal(readFileSync(settingsFile(), "utf8"), settingsBefore, "settings.json is byte for byte as it was");

    // The first agent still has its saved passport on a plain --resume.
    const first = client();
    await registerAgent({ name: "First", description: "d", resume: 99046 }, first.c);
    assert.deepEqual(servicesSent(first.state), [[PASSPORT_ENTRY]]);
  }
});

test("--resume of the second agent does not take the saved passport either: only an id given on that command, used for that file alone", async () => {
  await firstAgentWithPassport();
  await registerAgent({ name: "Second", description: "d", again: true }, client({ agentId: 99047n }).c);
  const bare = client();
  const r = await registerAgent({ name: "Second", description: "d", resume: 99047 }, bare.c);
  assert.deepEqual(servicesSent(bare.state), [[]], "no entry");
  assert.equal(r.passport_skipped, ID);
  const own = client();
  const r2 = await registerAgent({ name: "Second", description: "d", resume: 99047, passport: ID2 }, own.c);
  assert.deepEqual(servicesSent(own.state), [[PASSPORT_ENTRY_2]]);
  assert.equal(r2.passport, ID2);
  assert.equal(savedPassport(), ID, "the first agent's saved passport was neither replaced nor dropped");
  assert.equal(entries().filter((e) => e.kind === "settings").length, 1, "one settings row in all: the first agent's");
});

test("a second agent whose step two fails: the --resume the error names carries its own passport, and none when it had none", async () => {
  await firstAgentWithPassport();
  const failing = (agentId) => {
    const x = client({ agentId });
    x.c.pub.call = async () => {
      throw Object.assign(new Error("Execution reverted for an unknown reason."), { shortMessage: "Execution reverted for an unknown reason." });
    };
    return x;
  };
  await assert.rejects(registerAgent({ name: "Second", description: "d", again: true, passport: ID2 }, failing(99047n).c), /registered as agent 99047, but writing its registration file failed.*--resume 99047 --again --name \.\.\. --description \.\.\. --passport sato:agt:pqrstuvwxy23$/s);
  await assert.rejects(registerAgent({ name: "Third", description: "d", again: true }, failing(99048n).c), (e) => /--resume 99048 --again --name \.\.\. --description \.\.\.$/.test(e.message) && !/--passport/.test(e.message.split("Finish with:")[1]));
  // The id named is the one used for that file, whichever it is.
  await assert.rejects(registerAgent({ name: "x", description: "y", again: true, passport: ID2 }, failing(99049n).c), /--passport sato:agt:pqrstuvwxy23$/);
  // Signed and not confirmed: the same command, in the other text.
  const unconfirmed = client({ agentId: 99050n });
  unconfirmed.c.pub.sendRawTransaction = async () => {
    if (unconfirmed.state.sent.length === 2) throw new Error("socket hang up");
  };
  await assert.rejects(registerAgent({ name: "x", description: "y", again: true, passport: ID2 }, unconfirmed.c), /not confirmed.*--resume 99050 --again --name \.\.\. --description \.\.\. --passport sato:agt:pqrstuvwxy23/s);
  // The first agent's own --resume has no --again, and names its passport. What else was given is in it too.
  await assert.rejects(registerAgent({ name: "First", description: "d", resume: 99046, image: "https://x.y/i.png", services: [{ name: "my web", endpoint: "https://x.y" }], x402Support: true }, failing().c), /--resume 99046 --name \.\.\. --description \.\.\. --image \.\.\. --service 'my web'=\.\.\. --x402-support --passport sato:agt:exmpexmpexmp$/);
  assert.equal(savedPassport(), ID);
});

test("what register prints under its result: the link line, with what a later --resume does with it, and nothing when the file has no passport", async () => {
  const lines = (r) => passportResultLines(r, { keeps: keepsPassport(r) });
  const link = (id, later) => [`Registration file links to Sato Passport ${id}: https://satohub.ai/passport/${id.slice(9)} (this agent's own declaration, not checked by the kit; ${later}).`];
  reset();
  const fresh = await registerAgent({ name: "First", description: "d", passport: ID }, client().c);
  assert.deepEqual(lines(fresh), link(ID, "saved here so --resume keeps it"));
  // Another agent with nothing given: that was said before anything was signed, and the result has no line.
  assert.deepEqual(lines(await registerAgent({ name: "Second", description: "d", again: true }, client({ agentId: 99047n }).c)), []);
  // Its own id: for that file. The saved id, given on purpose for another agent: it IS saved, so the line does not say otherwise.
  const own = await registerAgent({ name: "Third", description: "d", again: true, passport: ID2 }, client({ agentId: 99048n }).c);
  assert.deepEqual(lines(own), link(ID2, "for this registration file only, not saved"));
  const same = await registerAgent({ name: "Third", description: "d", resume: 99048, passport: ID }, client().c);
  assert.deepEqual(lines(same), link(ID, "for this registration file only: a later --resume of this agent does not add it by itself"));
  assert.equal(agentStanding(99046, { saved: ID }).kind, "first", "and that did not move the saved passport to it");
  for (const l of [fresh, own, same].flatMap(lines)) assert.doesNotMatch(l, /verified|\bsafe\b|trusted|audited/i, l);
  reset();
  assert.deepEqual(lines(await registerAgent({ name: "Plain", description: "d" }, client().c)), []);
});

test("resolveForRegister: the rules in one table", () => {
  const base = { passport: null, save: false, skippedSaved: null, undecided: null, another: false };
  const first = { kind: "first" };
  const another = { kind: "another", why: "again" };
  const unknown = { kind: "unknown", id: "5", others: false };
  const crowded = { ...unknown, others: true };
  const table = [
    // saved, standing, --passport, what differs from the base
    [ID, first, undefined, { passport: ID }],
    [ID, first, ID2, { passport: ID2, save: true }],
    [ID, first, null, { save: true }],
    [ID, another, undefined, { skippedSaved: ID, another: true }],
    [ID, another, ID2, { passport: ID2, another: true }],
    [ID, another, ID, { passport: ID, another: true }],
    [ID, another, null, { another: true }],
    [ID, unknown, undefined, { undecided: ID }],
    [ID, unknown, ID, { passport: ID }],
    [ID, unknown, ID2, { passport: ID2 }],
    [ID, unknown, null, {}],
    [null, first, undefined, {}],
    [null, first, ID, { passport: ID, save: true }],
    [null, another, undefined, { another: true }],
    [null, another, ID, { passport: ID, another: true }],
    [null, unknown, undefined, {}],
    [null, unknown, null, {}],
    [null, unknown, ID, { passport: ID, save: true }],
    [null, crowded, ID, { passport: ID }],
  ];
  for (const [saved, standing, input, more] of table) {
    reset();
    if (saved) savePassport(saved);
    assert.deepEqual(resolveForRegister(input, standing), { ...base, ...more }, JSON.stringify([saved, standing, input]));
    assert.throws(() => resolveForRegister("nope", standing), /--passport must be/);
  }
});

// ---------------------------------------------------------------- what is saved

test("settings: saving and clearing the passport leaves the other settings (referral, shipping) alone", () => {
  reset();
  patchSettings((s) => ({ ...s, referrer: "sunny-otter", ship_to_id: "abc123" }));
  assert.equal(savePassport(ID), true);
  assert.equal(savePassport(ID), false, "unchanged");
  let s = loadSettings();
  assert.equal(s.referrer, "sunny-otter");
  assert.equal(s.ship_to_id, "abc123");
  assert.equal(s.passport, ID);
  assert.match(s.passport_set_at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(savePassport(null), true);
  assert.equal(savePassport(null), false);
  s = loadSettings();
  assert.equal(s.referrer, "sunny-otter");
  assert.equal(s.ship_to_id, "abc123");
  assert.equal("passport" in s, false);
  assert.equal("passport_set_at" in s, false);
});

test("a hand-edited value that is not a passport id reads as none", () => {
  reset();
  for (const v of ["sato:agt:ABCDEFGHJKMN", "junk", 5, null, ["sato:agt:exmpexmpexmp"]]) {
    patchSettings((s) => ({ ...s, passport: v }));
    assert.equal(savedPassport(), null, JSON.stringify(v));
    assert.equal(resolvePassport(undefined).passport, null);
  }
});

test("resolvePassport: nothing given uses the saved one; none, off and clear mean no passport; an id is checked", () => {
  reset();
  assert.deepEqual(resolvePassport(undefined), { passport: null, explicit: false });
  savePassport(ID);
  assert.deepEqual(resolvePassport(undefined), { passport: ID, explicit: false });
  for (const v of ["none", "NONE", " off ", "clear", null]) assert.deepEqual(resolvePassport(v), { passport: null, explicit: true }, String(v));
  assert.deepEqual(resolvePassport(ID2), { passport: ID2, explicit: true });
  assert.throws(() => resolvePassport("sato:agt:nope"), /--passport must be/);
  assert.equal(savedPassport(), ID, "resolving writes nothing");
});
