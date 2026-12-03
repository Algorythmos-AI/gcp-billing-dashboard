// Local preview with synthetic data: serves public/ and fake /api/data and /api/switch.
// Google's sign-in only accepts the production deploy, so this is how to see the page locally.
//   node dev/fixture-server.mjs [port]   (default 3480)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2] || 3480);

function days(n, perDay, endIso) {
  const out = {}, end = new Date(endIso + "T00:00:00Z");
  for (let i = n - 1; i >= 0; i--) { const d = new Date(end - i * 864e5).toISOString().slice(0, 10); out[d] = perDay(i); }
  return out;
}
function fixture() {
  const now = new Date(), y = now.getUTCFullYear(), m = now.getUTCMonth();
  const ym = k => { const d = new Date(Date.UTC(y, m - k, 1)); return d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, "0"); };
  const thisM = ym(0), prevM = ym(1);
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  // Algorythmos: everything ran until last month; this month only the trading host (~A$2 a day).
  const algoDays = days(40, () => 0, yesterday);
  for (const d of Object.keys(algoDays)) algoDays[d] = d.slice(0, 7).replace("-", "") === thisM ? 2.05 : 8.2;
  const budget = (name, units, extra = {}) => ({ name, amount: units, currency: "AUD", lastPeriod: false, period: "MONTH", wholeAccount: true, credits: "INCLUDE_ALL_CREDITS",
    thresholds: [{ pct: 50, forecast: false }, { pct: 90, forecast: false }, { pct: 100, forecast: false }, { pct: 100, forecast: true }], ...extra });
  return {
    generatedAt: now.toISOString(),
    accounts: {
      algo: { ok: true, currency: "AUD", exportedAt: new Date(Date.now() - 6 * 36e5).toISOString().replace("T", " ").replace("Z", "+00"),
        months: { [prevM]: { "Cloud SQL": 82.0, "Compute Engine": 92.1, "Cloud Run": 21.9, "Networking": 20.0 } },
        monthsGross: { [prevM]: { "Cloud SQL": 101.3, "Compute Engine": 123.6, "Cloud Run": 29.2, "Networking": 43.7 } },
        projects: { [prevM]: { "algominutes-production": 126.19, "algo-trading-510205": 62.09, "algominutes-staging": 27.68 } },
        projectsGross: { [prevM]: { "algominutes-production": 164.13, "algo-trading-510205": 78.94, "algominutes-staging": 54.47 } },
        credits: { [prevM]: { SUSTAINED_USAGE_DISCOUNT: -61.4, FREE_TIER: -20.33 } }, tax: { [prevM]: 21.6 },
        skus: { [prevM]: [
          { name: "Cloud SQL · Cloud SQL for PostgreSQL: Zonal - vCPU in Sydney", net: 45.32, gross: 55.97 },
          { name: "Compute Engine · E2 Instance Core running in Americas", net: 35.41, gross: 43.74 },
          { name: "Cloud SQL · Cloud SQL for PostgreSQL: Zonal - RAM in Sydney", net: 28.93, gross: 35.74 },
          { name: "Cloud Run · Services Min Instance CPU Tier 2", net: 14.63, gross: 19.44 } ] },
        monthStart: { [prevM]: prevM.slice(0, 4) + "-" + prevM.slice(4) + "-01" }, monthEnd: {}, daily: algoDays, dailyGross: algoDays },
      biteperk: { ok: true, currency: "AUD", exportedAt: new Date(Date.now() - 3 * 36e5).toISOString().replace("T", " ").replace("Z", "+00"),
        months: { [prevM]: { "Cloud SQL": 17.45, "Secret Manager": 3.88, "Compute Engine": -2.08 } }, monthsGross: { [prevM]: { "Cloud SQL": 29.53, "Secret Manager": 6.88, "Networking": 2.82, "Artifact Registry": 3.03 } },
        projects: { [prevM]: { "bp-voxtable-stg": 21.01, "vocotable": 0.73, "bp-shared-artifacts": -2.73 } }, projectsGross: {},
        credits: { [prevM]: { FREE_TIER: -22.99 } }, tax: { [prevM]: 1.9 }, skus: {},
        monthStart: {}, monthEnd: {}, daily: days(40, i => (i < 12 ? 1.54 : 0), yesterday), dailyGross: days(40, () => 1.63, yesterday) },
      main: { ok: true, currency: "AUD", exportedAt: new Date(Date.now() - 3 * 36e5).toISOString().replace("T", " ").replace("Z", "+00"),
        months: { [prevM]: { "Cloud SQL": 8.1, "Compute Engine": 3.38 } }, monthsGross: {}, projects: { [prevM]: { "wassup-meeting": 11.48 } }, projectsGross: {},
        credits: {}, tax: { [prevM]: 1.15 }, skus: {}, monthStart: {}, monthEnd: {}, daily: days(40, () => 0.25, yesterday), dailyGross: {} },
      trial: { ok: true, currency: "GBP", exportedAt: "2026-11-01 17:56:29+00", months: {}, monthsGross: {}, projects: {}, projectsGross: {}, credits: {}, tax: {}, skus: {},
        monthStart: {}, monthEnd: {}, daily: {}, dailyGross: {} },
    },
    status: {
      algo: { known: true, open: true, name: "Algorythmos Pty Ltd", linked: [{ id: "algo-trading-510205", billingEnabled: true }] },
      biteperk: { known: true, open: true, name: "Biteperk-Main", linked: ["vocotable", "bp-shared-artifacts", "bp-voxtable-stg", "bp-platform-stg"].map(id => ({ id, billingEnabled: true })) },
      main: { known: true, open: true, name: "Main-Billing", linked: [{ id: "wassup-meeting", billingEnabled: true }] },
      trial: { known: false, error: "The caller does not have permission" },
    },
    budgets: {
      algo: { ok: true, list: [budget("Algorythmos monthly A$80", 80), budget("algominutes-prod-budget", 500, { wholeAccount: false })] },
      biteperk: { ok: true, list: [budget("Biteperk monthly", 30)] },
      main: { ok: true, list: [] },
      trial: { ok: false, error: "The caller does not have permission" },
    },
  };
}
const switchState = { products: [
  { id: "algo-trading", name: "Algo Trading", group: "algorythmos", project: "algo-trading-510205", kind: "setup", saving: { cur: "AUD", perMonth: 75, stillCharged: "2 disks" }, warnings: [],
    error: "Can't reach it: either the one-time setup script (scripts/setup-switch-*.sh) has not been run, or Google refused access. Google said: The billing account for the owning project is disabled in state closed" },
  { id: "wassup", name: "Wassup Meeting", group: "algorythmos", project: "wassup-meeting", kind: "switch", state: "off", pausedAt: "2026-11-05T03:18:00Z", resources: [], saving: { cur: "AUD", perMonth: 2, stillCharged: "database storage" }, warnings: [] },
] };

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/api/data") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify(fixture())); }
  if (url.pathname === "/api/switch") { res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify(url.searchParams.has("history") ? { events: [] } : switchState)); }
  try {
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const body = await readFile(join(here, "..", "public", file));
    res.setHeader("Content-Type", file.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream"); res.setHeader("Cache-Control", "no-store");
    res.end(body);
  } catch { res.statusCode = 404; res.end("not found"); }
}).listen(port, "127.0.0.1", () => console.log("billing dashboard fixture on http://127.0.0.1:" + port));
