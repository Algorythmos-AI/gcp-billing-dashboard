// Pure helpers for the billing data API: the BigQuery query over a billing export, the
// shaping of its rows, and the reading of an account's live status from the Cloud Billing API.
// Kept free of network code so they can be tested without Google.

// Net = usage after every credit and discount. Google's console calls this "Subtotal".
const NET = "cost + IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)";

export function billingSql(table) {
  const t = "`" + table + "`";
  const months = "invoice.month >= FORMAT_DATE('%Y%m', DATE_SUB(CURRENT_DATE(), INTERVAL 7 MONTH))";
  // Tax lines are kept out of every usage figure so they match the console's "before tax" totals,
  // and reported on their own so the page can show what the invoice comes to.
  const recent = `cost_type != 'tax' AND ${months}`;
  const days = "cost_type != 'tax' AND usage_start_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 40 DAY)";
  const lastTwo = "cost_type != 'tax' AND invoice.month >= FORMAT_DATE('%Y%m', DATE_SUB(CURRENT_DATE(), INTERVAL 1 MONTH))";
  return `
    SELECT 'svc' AS kind, invoice.month AS a, service.description AS b, SUM(${NET}) AS v, SUM(cost) AS g, ANY_VALUE(currency) AS cur FROM ${t} WHERE ${recent} GROUP BY 2, 3
    UNION ALL
    SELECT 'proj', invoice.month, IFNULL(project.id, '(no project)'), SUM(${NET}), SUM(cost), ANY_VALUE(currency) FROM ${t} WHERE ${recent} GROUP BY 2, 3
    UNION ALL
    SELECT 'credit', invoice.month, c.type, SUM(c.amount), NULL, ANY_VALUE(currency) FROM ${t}, UNNEST(credits) c WHERE ${recent} GROUP BY 2, 3
    UNION ALL
    SELECT 'tax', invoice.month, NULL, SUM(cost), NULL, ANY_VALUE(currency) FROM ${t} WHERE cost_type = 'tax' AND ${months} GROUP BY 2
    UNION ALL
    SELECT 'sku', invoice.month, CONCAT(service.description, ' · ', sku.description), SUM(${NET}), SUM(cost), ANY_VALUE(currency) FROM ${t} WHERE ${lastTwo} GROUP BY 2, 3
    UNION ALL
    SELECT 'start', invoice.month, CAST(MIN(DATE(usage_start_time)) AS STRING), NULL, NULL, ANY_VALUE(currency) FROM ${t} WHERE ${recent} GROUP BY 2
    UNION ALL
    SELECT 'end', invoice.month, CAST(MAX(DATE(usage_start_time)) AS STRING), NULL, NULL, ANY_VALUE(currency) FROM ${t} WHERE ${recent} GROUP BY 2
    UNION ALL
    SELECT 'day', CAST(DATE(usage_start_time) AS STRING), NULL, SUM(${NET}), SUM(cost), ANY_VALUE(currency) FROM ${t} WHERE ${days} GROUP BY 2
    UNION ALL
    SELECT 'export', CAST(MAX(export_time) AS STRING), NULL, NULL, NULL, NULL FROM ${t}`;
}

const r2 = v => (v == null ? null : Math.round(Number(v) * 100) / 100);
const SKU_LIMIT = 15; // per month; the rest are summed into one "Other" line

export function shapeRows(rows) {
  const out = {
    currency: null, months: {}, monthsGross: {}, projects: {}, projectsGross: {}, credits: {}, tax: {},
    skus: {}, monthStart: {}, monthEnd: {}, daily: {}, dailyGross: {}, exportedAt: null,
  };
  const skuRaw = {};
  for (const [kind, a, b, v, g, cur] of rows) {
    if (cur && !out.currency) out.currency = cur;
    const n = r2(v), gr = r2(g);
    if (kind === "svc") { if (n) (out.months[a] ??= {})[b] = n; if (gr) (out.monthsGross[a] ??= {})[b] = gr; }
    else if (kind === "proj") { if (n) (out.projects[a] ??= {})[b] = n; if (gr) (out.projectsGross[a] ??= {})[b] = gr; }
    else if (kind === "credit") { if (n) (out.credits[a] ??= {})[b || "OTHER"] = n; }
    else if (kind === "tax") { if (n) out.tax[a] = n; }
    else if (kind === "sku") { if (n || gr) (skuRaw[a] ??= []).push([b, n ?? 0, gr ?? 0]); }
    else if (kind === "start") out.monthStart[a] = b;
    else if (kind === "end") out.monthEnd[a] = b;
    else if (kind === "day") { out.daily[a] = n ?? 0; out.dailyGross[a] = gr ?? 0; }
    else if (kind === "export") out.exportedAt = a;
  }
  for (const [m, list] of Object.entries(skuRaw)) {
    list.sort((x, y) => y[2] - x[2]);
    const top = list.slice(0, SKU_LIMIT).map(([name, net, gross]) => ({ name, net, gross }));
    const rest = list.slice(SKU_LIMIT);
    if (rest.length) top.push({ name: `Other (${rest.length} items)`, net: r2(rest.reduce((s, x) => s + x[1], 0)), gross: r2(rest.reduce((s, x) => s + x[2], 0)) });
    out.skus[m] = top;
  }
  return out;
}

// Cloud Billing API answers -> what the page needs. `account` is billingAccounts.get,
// `projects` the concatenated projectBillingInfo pages. Either may be an Error.
export function shapeStatus(account, projects) {
  if (account instanceof Error) return { known: false, error: account.message };
  const out = { known: true, open: account.open === true, name: account.displayName || null, linked: null };
  if (!(projects instanceof Error)) {
    out.linked = projects.map(p => ({ id: p.projectId, billingEnabled: p.billingEnabled === true }));
  }
  return out;
}

// Cloud Billing Budget API answers -> the budgets the page can draw. A budget counts as
// "whole account" when it filters on nothing but the period, so it can be compared with the
// account's own month-to-date total. Scoped budgets are listed but not charted.
export function shapeBudgets(list) {
  if (list instanceof Error) return { ok: false, error: list.message };
  const out = [];
  for (const b of list || []) {
    const f = b.budgetFilter || {};
    const spec = b.amount?.specifiedAmount;
    const amount = spec ? Number(spec.units || 0) + Number(spec.nanos || 0) / 1e9 : null;
    const scoped = (f.projects?.length || 0) + (f.services?.length || 0) + (f.subaccounts?.length || 0) + Object.keys(f.labels || {}).length > 0;
    out.push({
      name: b.displayName || b.name?.split("/").pop() || "Budget",
      amount: amount == null ? null : r2(amount),
      currency: spec?.currencyCode || null,
      lastPeriod: !!b.amount?.lastPeriodAmount,
      period: f.customPeriod ? "CUSTOM" : (f.calendarPeriod || "MONTH"),
      wholeAccount: !scoped,
      credits: f.creditTypesTreatment || "INCLUDE_ALL_CREDITS",
      thresholds: (b.thresholdRules || []).map(t => ({ pct: Math.round(Number(t.thresholdPercent || 0) * 100), forecast: t.spendBasis === "FORECASTED_SPEND" }))
        .sort((a, c) => a.pct - c.pct || Number(a.forecast) - Number(c.forecast)),
    });
  }
  return { ok: true, list: out };
}

