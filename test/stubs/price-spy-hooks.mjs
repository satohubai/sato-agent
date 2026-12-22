// Test only (price-spy.mjs): every exported function of the modules below says that it was called, by a line added to its source
// as the module is loaded. The functions themselves run unchanged.
const WATCHED = /\/src\/(wallet|settings|policy|approvals|ledger|reconcile|last-outcome|base|solana|integrity|referral-names|satohub|purchase|store|swap\/run|swap\/evm|swap\/solana|swap\/referral)\.js$/;

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  const file = WATCHED.exec(url)?.[1];
  if (!file) return result;
  const source = String(result.source).replace(/^(export (?:async )?function\*? (\w+)\(.*\{)$/gm, (_line, head, name) => `${head} globalThis.__satoTestCall?.("${file}.js:${name}");`);
  return { ...result, source };
}
