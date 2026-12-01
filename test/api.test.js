// Request-level checks that must hold before anything touches Google Cloud.
import { test } from "node:test";
import assert from "node:assert/strict";
import handler from "../api/switch.js";

function call({ method = "POST", origin = "https://dash.example", host = "dash.example", body = {} } = {}) {
  return new Promise(resolve => {
    const res = { code: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(o) { resolve({ code: this.code, body: o }); } };
    handler({ method, headers: { origin, host }, body, query: {} }, res);
  });
}

test("writes from another site are refused", async () => {
  const r = await call({ origin: "https://evil.example", body: { product: "algo-trading", action: "pause" } });
  assert.equal(r.code, 403);
});
test("writes with no origin are refused", async () => {
  const r = await call({ origin: null, body: { product: "algo-trading", action: "pause" } });
  assert.equal(r.code, 403);
});
test("VoxTable prod is refused by the server", async () => {
  for (const action of ["pause", "resume", "preview", "tick", "retry", "reset"]) {
    const r = await call({ body: { product: "voxtable-prod", action } });
    assert.equal(r.code, 403, action);
  }
});
test("unknown products are refused", async () => {
  const r = await call({ body: { product: "bp-voxtable-prod", action: "pause" } });
  assert.equal(r.code, 404);
});
test("products without a switch yet are refused", async () => {
  const r = await call({ body: { product: "voxtable-stg", action: "pause" } });
  assert.equal(r.code, 400);
});
test("AlgoMinutes needs the typed name to pause or resume", async () => {
  for (const confirm of [undefined, "", "algo", "AlgoMinutes!"]) {
    const r = await call({ body: { product: "algominutes", action: "pause", confirm } });
    assert.equal(r.code, 400, String(confirm));
    assert.match(r.body.error, /Type "AlgoMinutes"/);
  }
});
test("resume dates outside 1 hour to 60 days are refused", async () => {
  for (const resumeAt of ["not a date", new Date(Date.now() + 60_000).toISOString(), new Date(Date.now() + 90 * 864e5).toISOString()]) {
    const r = await call({ body: { product: "algo-trading", action: "pause", resumeAt } });
    assert.equal(r.code, 400, resumeAt);
  }
});
test("other methods are refused", async () => {
  const r = await call({ method: "DELETE" });
  assert.equal(r.code, 405);
});
