// Reads Cloud Billing exports from BigQuery and returns monthly, project and daily totals.
// Auth is keyless: Vercel's OIDC token is exchanged for a short-lived Google token
// (Workload Identity Federation) that can only act as a read-only service account.
// Each company has its own identity inside its own Google organisation, because the
// Algorythmos organisation only allows its own accounts to be granted access.
import { IDENTITIES, accessToken } from "../lib/gcp.js";

// One entry per billing account. A table that does not exist yet is reported, not fatal.
const ACCOUNTS = [
  { id: "biteperk", identity: "biteperk", table: "bp-shared-artifacts.billing_export.gcp_billing_export_v1_01A790_3BE130_F3F172" },
  // A billing account can only export into a project it pays for, so this one lives in staging.
  { id: "trial", identity: "biteperk", table: "bp-voxtable-stg.billing_export.gcp_billing_export_v1_01E7AE_3373E1_1A1439" },
  // Main-Billing has no organisation, so the Biteperk identity was granted read access to it.
  { id: "main", identity: "biteperk", table: "wassup-meeting.billing_export.gcp_billing_export_resource_v1_01EB99_B62F0E_268080" },
  { id: "algo", identity: "algorythmos", table: "algominutes-production.billing_export.gcp_billing_export_v1_01FDC8_CD8E58_F91D06" },
];

const NET = "cost + IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)";

function sql(table) {
  const t = "`" + table + "`";
  // Tax lines are excluded so figures match the console's "before tax" totals.
  const recent = "cost_type != 'tax' AND invoice.month >= FORMAT_DATE('%Y%m', DATE_SUB(CURRENT_DATE(), INTERVAL 7 MONTH))";
  const days = "cost_type != 'tax' AND usage_start_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 40 DAY)";
  return `
    SELECT 'svc' AS kind, invoice.month AS a, service.description AS b, SUM(${NET}) AS v, SUM(cost) AS g, ANY_VALUE(currency) AS cur FROM ${t} WHERE ${recent} GROUP BY 2, 3
    UNION ALL
    SELECT 'proj', invoice.month, IFNULL(project.id, '(no project)'), SUM(${NET}), SUM(cost), ANY_VALUE(currency) FROM ${t} WHERE ${recent} GROUP BY 2, 3
    UNION ALL
    SELECT 'start', invoice.month, CAST(MIN(DATE(usage_start_time)) AS STRING), NULL, NULL, ANY_VALUE(currency) FROM ${t} WHERE ${recent} GROUP BY 2
    UNION ALL
    SELECT 'end', invoice.month, CAST(MAX(DATE(usage_start_time)) AS STRING), NULL, NULL, ANY_VALUE(currency) FROM ${t} WHERE ${recent} GROUP BY 2
    UNION ALL
    SELECT 'day', CAST(DATE(usage_start_time) AS STRING), NULL, SUM(${NET}), SUM(cost), ANY_VALUE(currency) FROM ${t} WHERE ${days} GROUP BY 2
    UNION ALL
    SELECT 'export', CAST(MAX(export_time) AS STRING), NULL, NULL, NULL, NULL FROM ${t}`;
}

async function runQuery(identity, token, query) {
  const res = await fetch(`https://bigquery.googleapis.com/bigquery/v2/projects/${IDENTITIES[identity].queryProject}/queries`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, useLegacySql: false, location: "US", timeoutMs: 25000 }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error?.message || `BigQuery HTTP ${res.status}`);
  if (!body.jobComplete) throw new Error("BigQuery query did not finish in time");
  return (body.rows || []).map(r => r.f.map(c => c.v));
}

const r2 = v => (v == null ? null : Math.round(Number(v) * 100) / 100);

function shape(rows) {
  const out = { currency: null, months: {}, monthsGross: {}, projects: {}, projectsGross: {}, monthStart: {}, monthEnd: {}, daily: {}, dailyGross: {}, exportedAt: null };
  for (const [kind, a, b, v, g, cur] of rows) {
    if (cur && !out.currency) out.currency = cur;
    const n = r2(v), gr = r2(g);
    if (kind === "svc") { if (n) (out.months[a] ??= {})[b] = n; if (gr) (out.monthsGross[a] ??= {})[b] = gr; }
    else if (kind === "proj") { if (n) (out.projects[a] ??= {})[b] = n; if (gr) (out.projectsGross[a] ??= {})[b] = gr; }
    else if (kind === "start") out.monthStart[a] = b;
    else if (kind === "end") out.monthEnd[a] = b;
    else if (kind === "day") { out.daily[a] = n ?? 0; out.dailyGross[a] = gr ?? 0; }
    else if (kind === "export") out.exportedAt = a;
  }
  return out;
}

export default async function handler(req, res) {
  const result = { generatedAt: new Date().toISOString(), accounts: {} };
  const tokens = {};
  await Promise.all(["biteperk", "algorythmos"].map(async id => {
    try { tokens[id] = await accessToken(id); }
    catch (e) { tokens[id] = new Error("Could not sign in to Google Cloud (" + id + "): " + e.message); }
  }));
  await Promise.all(ACCOUNTS.map(async a => {
    const tok = tokens[a.identity];
    if (tok instanceof Error) { result.accounts[a.id] = { ok: false, error: tok.message }; return; }
    try {
      result.accounts[a.id] = { ok: true, ...shape(await runQuery(a.identity, tok, sql(a.table))) };
    } catch (e) {
      result.accounts[a.id] = { ok: false, error: e.message };
    }
  }));
  // Billing exports update a few times a day; cache at the edge for 3 hours.
  // Never cache a response where every account failed, so a fix shows up immediately.
  const anyOk = Object.values(result.accounts).some(a => a.ok);
  res.setHeader("Cache-Control", anyOk ? "s-maxage=10800, stale-while-revalidate=86400" : "no-store");
  res.status(200).json(result);
}
