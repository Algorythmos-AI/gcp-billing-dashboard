// Reads Cloud Billing exports from BigQuery and each billing account's live status from the
// Cloud Billing API, and returns monthly, project, credit, tax, SKU and daily figures.
// Auth is keyless: Vercel's OIDC token is exchanged for a short-lived Google token
// (Workload Identity Federation) that can only act as a read-only service account.
// Each company has its own identity inside its own Google organisation, because the
// Algorythmos organisation only allows its own accounts to be granted access.
// Status needs "Billing Account Viewer" on the account; without it the page says "unknown".
import { IDENTITIES, accessToken } from "../lib/gcp.js";
import { billingSql, shapeRows, shapeStatus, shapeBudgets } from "../lib/billing.js";

// One entry per billing account. A table that does not exist yet is reported, not fatal.
export const ACCOUNTS = [
  { id: "biteperk", identity: "biteperk", billingAccount: "01A790-3BE130-F3F172", table: "bp-shared-artifacts.billing_export.gcp_billing_export_v1_01A790_3BE130_F3F172" },
  // A billing account can only export into a project it pays for, so this one lives in staging.
  { id: "trial", identity: "biteperk", billingAccount: "01E7AE-3373E1-1A1439", table: "bp-voxtable-stg.billing_export.gcp_billing_export_v1_01E7AE_3373E1_1A1439" },
  // Main-Billing has no organisation, so the Biteperk identity was granted read access to it.
  { id: "main", identity: "biteperk", billingAccount: "01EB99-B62F0E-268080", table: "wassup-meeting.billing_export.gcp_billing_export_resource_v1_01EB99_B62F0E_268080" },
  { id: "algo", identity: "algorythmos", billingAccount: "01FDC8-CD8E58-F91D06", table: "algominutes-production.billing_export.gcp_billing_export_v1_01FDC8_CD8E58_F91D06" },
];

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

async function billingGet(token, path) {
  const res = await fetch(`https://cloudbilling.googleapis.com/v1/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `Cloud Billing HTTP ${res.status}`);
  return body;
}

async function liveStatus(token, billingAccount) {
  const name = `billingAccounts/${billingAccount}`;
  const account = await billingGet(token, name).catch(e => e);
  if (account instanceof Error) return shapeStatus(account, null);
  let projects = [];
  try {
    let pageToken = "";
    for (let i = 0; i < 10; i++) {
      const page = await billingGet(token, `${name}/projects?pageSize=100${pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : ""}`);
      projects.push(...(page.projectBillingInfo || []));
      if (!page.nextPageToken) break;
      pageToken = page.nextPageToken;
    }
  } catch (e) { projects = e; }
  return shapeStatus(account, projects);
}

// Budgets need "Billing Account Viewer" too, and the Budget API enabled in the identity's project.
async function liveBudgets(token, billingAccount) {
  const list = [];
  let pageToken = "";
  for (let i = 0; i < 10; i++) {
    const res = await fetch(`https://billingbudgets.googleapis.com/v1/billingAccounts/${billingAccount}/budgets?pageSize=100${pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : ""}`, { headers: { Authorization: `Bearer ${token}` } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error?.message || `Budget API HTTP ${res.status}`);
    list.push(...(body.budgets || []));
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return list;
}

export default async function handler(req, res) {
  const result = { generatedAt: new Date().toISOString(), accounts: {}, status: {}, budgets: {} };
  const tokens = {};
  await Promise.all(["biteperk", "algorythmos"].map(async id => {
    try { tokens[id] = await accessToken(id); }
    catch (e) { tokens[id] = new Error("Could not sign in to Google Cloud (" + id + "): " + e.message); }
  }));
  await Promise.all(ACCOUNTS.map(async a => {
    const tok = tokens[a.identity];
    if (tok instanceof Error) {
      result.accounts[a.id] = { ok: false, error: tok.message };
      result.status[a.id] = { known: false, error: tok.message };
      result.budgets[a.id] = { ok: false, error: tok.message };
      return;
    }
    const [data, status, budgets] = await Promise.all([
      runQuery(a.identity, tok, billingSql(a.table)).then(rows => ({ ok: true, ...shapeRows(rows) }), e => ({ ok: false, error: e.message })),
      liveStatus(tok, a.billingAccount).catch(e => ({ known: false, error: e.message })),
      liveBudgets(tok, a.billingAccount).then(shapeBudgets, e => shapeBudgets(e)),
    ]);
    result.budgets[a.id] = budgets;
    result.accounts[a.id] = data;
    result.status[a.id] = status;
  }));
  // Billing exports update a few times a day; cache at the edge for an hour so a closed account
  // or a payment problem shows the same morning. Never cache a response where every account
  // failed, so a fix shows up immediately.
  const anyOk = Object.values(result.accounts).some(a => a.ok);
  res.setHeader("Cache-Control", anyOk ? "s-maxage=3600, stale-while-revalidate=86400" : "no-store");
  res.status(200).json(result);
}
