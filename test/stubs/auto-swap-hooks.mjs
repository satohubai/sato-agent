// Test only: resolve src/swap/evm.js to the stand-in beside this file (which itself gets the real one).
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (resolved.url.endsWith("/src/swap/evm.js") && !context.parentURL?.endsWith("/auto-swap-evm.mjs")) return { ...resolved, url: new URL("./auto-swap-evm.mjs", import.meta.url).href };
  return resolved;
}
