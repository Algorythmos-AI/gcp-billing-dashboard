// The billing export query and the shaping of its answer, without touching Google.
import { test } from "node:test";
import assert from "node:assert/strict";
import { billingSql, shapeRows, shapeStatus } from "../lib/billing.js";

test("the query keeps tax out of usage and reports it separately", () => {
  const q = billingSql("p.d.t");
  assert.match(q, /SELECT 'svc'.*cost_type != 'tax'/s);
  assert.match(q, /SELECT 'tax'.*cost_type = 'tax'/s);
  assert.match(q, /SELECT 'credit'.*UNNEST\(credits\) c/s);
  assert.match(q, /`p\.d\.t`/);
});

test("rows are shaped into net, gross, credits, tax and days", () => {
  const out = shapeRows([
    ["svc", "202611", "Cloud SQL", "100.004", "130", "AUD"],
    ["proj", "202611", "algo-trading-510205", "62.09", "78.94", "AUD"],
    ["credit", "202611", "SUSTAINED_USAGE_DISCOUNT", "-25.5", null, "AUD"],
    ["credit", "202611", null, "-4.5", null, "AUD"],
    ["tax", "202611", null, "21.6", null, "AUD"],
    ["day", "2026-11-29", null, "8.3", "10", "AUD"],
    ["export", "2026-11-30 23:52:19+00", null, null, null, null],
  ]);
  assert.equal(out.currency, "AUD");
  assert.deepEqual(out.months, { "202611": { "Cloud SQL": 100 } });
  assert.deepEqual(out.monthsGross, { "202611": { "Cloud SQL": 130 } });
  assert.deepEqual(out.credits, { "202611": { SUSTAINED_USAGE_DISCOUNT: -25.5, OTHER: -4.5 } });
  assert.deepEqual(out.tax, { "202611": 21.6 });
  assert.equal(out.daily["2026-11-29"], 8.3);
  assert.equal(out.exportedAt, "2026-11-30 23:52:19+00");
});

test("top items keep the 15 biggest and sum the rest", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ["sku", "202611", "S · item " + i, String(i), String(i + 1), "AUD"]);
  const { skus } = shapeRows(rows);
  assert.equal(skus["202611"].length, 16);
  assert.equal(skus["202611"][0].name, "S · item 19");
  assert.deepEqual(skus["202611"].at(-1), { name: "Other (5 items)", net: 10, gross: 15 });
});

test("account status: open, closed and unreadable", () => {
  assert.deepEqual(shapeStatus({ open: true, displayName: "A" }, [{ projectId: "p1", billingEnabled: true }, { projectId: "p2" }]),
    { known: true, open: true, name: "A", linked: [{ id: "p1", billingEnabled: true }, { id: "p2", billingEnabled: false }] });
  assert.equal(shapeStatus({ open: false }, []).open, false);
  assert.equal(shapeStatus({}, []).open, false, "a missing flag is not taken as open");
  assert.equal(shapeStatus({ open: true }, new Error("denied")).linked, null);
  assert.deepEqual(shapeStatus(new Error("The caller does not have permission"), null), { known: false, error: "The caller does not have permission" });
});
