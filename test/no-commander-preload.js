// Preloaded (node --import) by test/setup-docs.test.js into a spawned process: fails any ESM import that resolves into a
// `commander` package, and prints a marker for any CommonJS copy that ends up loaded. Commander 15 declares Node >=22.12 while
// the kit declares >=20.18; it is only the command-line helper of @solana/errors, and the kit must never load it.
import { Module, register } from "node:module";

const HOOK = `
export async function resolve(specifier, context, next) {
  const r = await next(specifier, context);
  if (/[\\\\/]node_modules[\\\\/]commander[\\\\/]/.test(r.url)) throw new Error("COMMANDER_LOADED " + specifier + " from " + context.parentURL);
  return r;
}
`;
register(`data:text/javascript,${encodeURIComponent(HOOK)}`);

process.on("exit", () => {
  for (const k of Object.keys(Module._cache)) if (/[\\/]node_modules[\\/]commander[\\/]/.test(k)) process.stderr.write(`COMMANDER_LOADED ${k}\n`);
});
