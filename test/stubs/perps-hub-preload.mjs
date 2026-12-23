// Test only, preloaded (node --import) into a spawned CLI that trades perps end to end: Hyperliquid testnet and the refusal of
// every other address are test/stubs/only-local.mjs's; on top of it the throwaway Sato Hub key is pinned and its JWKS served, so
// that a plan signed by test/outside-world.js (on 127.0.0.1) is accepted. Nothing in src/ knows about this.
import { register } from "node:module";
import "./only-local.mjs";

register("./pin-test-key-hooks.mjs", import.meta.url);

const inner = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === "https://satohub.ai/.well-known/jwks.json") return Response.json(JSON.parse(process.env.SATO_TEST_HUB || "{}").jwks ?? { keys: [] });
  return inner(input, init);
};
