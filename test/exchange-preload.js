// For test/exchange.test.js: the exchange's address is answered by the stand-in the test runs, and nothing else is reachable.
const fake = process.env.CB_FAKE_URL;
const real = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const to = String(url);
  if (fake && to.startsWith("https://api.coinbase.com/")) return real(fake + to.slice("https://api.coinbase.com".length), init);
  return Promise.reject(new TypeError("no network in tests"));
};
