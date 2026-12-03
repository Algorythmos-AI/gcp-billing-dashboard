import { test } from "node:test";
import assert from "node:assert/strict";
import { shapeBudgets } from "../lib/billing.js";

test("an account-wide monthly budget keeps its amount and thresholds in order", () => {
  const r = shapeBudgets([{
    name: "billingAccounts/X/budgets/abc", displayName: "Algorythmos monthly A$80",
    budgetFilter: { creditTypesTreatment: "INCLUDE_ALL_CREDITS", calendarPeriod: "MONTH" },
    amount: { specifiedAmount: { currencyCode: "AUD", units: "80" } },
    thresholdRules: [
      { thresholdPercent: 1, spendBasis: "FORECASTED_SPEND" },
      { thresholdPercent: 0.9, spendBasis: "CURRENT_SPEND" },
      { thresholdPercent: 0.5, spendBasis: "CURRENT_SPEND" },
      { thresholdPercent: 1, spendBasis: "CURRENT_SPEND" },
    ],
  }]);
  assert.equal(r.ok, true);
  const b = r.list[0];
  assert.equal(b.name, "Algorythmos monthly A$80");
  assert.equal(b.amount, 80);
  assert.equal(b.currency, "AUD");
  assert.equal(b.wholeAccount, true);
  assert.equal(b.period, "MONTH");
  assert.deepEqual(b.thresholds, [{ pct: 50, forecast: false }, { pct: 90, forecast: false }, { pct: 100, forecast: false }, { pct: 100, forecast: true }]);
});

test("a budget filtered to projects is not whole-account; nanos and last-period amounts are handled", () => {
  const r = shapeBudgets([
    { displayName: "prod", budgetFilter: { projects: ["projects/123"] }, amount: { specifiedAmount: { currencyCode: "AUD", units: "12", nanos: 500000000 } } },
    { displayName: "same as last month", budgetFilter: {}, amount: { lastPeriodAmount: {} } },
  ]);
  assert.equal(r.list[0].wholeAccount, false);
  assert.equal(r.list[0].amount, 12.5);
  assert.equal(r.list[1].amount, null);
  assert.equal(r.list[1].lastPeriod, true);
  assert.equal(r.list[1].wholeAccount, true);
});

test("an API error is reported, not thrown", () => {
  assert.deepEqual(shapeBudgets(new Error("Permission denied")), { ok: false, error: "Permission denied" });
});
