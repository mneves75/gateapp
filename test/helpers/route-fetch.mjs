// Preloaded with `node --import` into the compiled CLI under test. Sends every HTTPS request to the
// local stub over real HTTP, so the CLI needs no test-only endpoint override and cannot reach the network.
const stub = process.env.APPSGATE_TEST_STUB;
if (!stub) throw new Error("APPSGATE_TEST_STUB is required");
const realFetch = globalThis.fetch;

globalThis.fetch = (input, init = {}) => {
  const url = new URL(input);
  const headers = new Headers(init.headers);
  headers.set("x-stub-host", url.host);
  return realFetch(new URL(`${url.pathname}${url.search}`, stub), { ...init, headers });
};
