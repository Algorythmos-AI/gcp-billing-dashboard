// Product on/off switch.
//   GET  /api/switch                  -> live status of every product
//   POST /api/switch {product, action} -> preview | pause | resume | retry | reset | tick
// The page is behind Vercel login; on top of that, writes must come from the page itself
// (same-origin), name a product defined in lib/products.js, and repeat the typed
// confirmation where the product asks for one. Locked products are refused here and the
// operator identities have no access to them in Google Cloud either.
import { waitUntil } from "@vercel/functions";
import { PRODUCTS, byId, switchable } from "../lib/products.js";
import { createEngine, SwitchError, isActive, isStuck } from "../lib/engine.js";
import { gcsStore } from "../lib/store.js";
import { ADAPTERS, cloudRunAlwaysOn, outsideRequests24h } from "../lib/resources.js";

const engines = new Map();
function engineFor(p) {
  if (!engines.has(p.id)) engines.set(p.id, createEngine({ store: gcsStore({ identity: p.identity, bucket: p.bucket }), adapters: ADAPTERS, identityOf: x => x.identity }));
  return engines.get(p.id);
}

// What the card needs, without ever throwing: problems are reported per product.
async function statusOf(p) {
  const base = { id: p.id, name: p.name, group: p.group, project: p.project, saving: p.saving || null, warnings: p.warnings || [], realUsers: !!p.realUsers, confirmTyped: !!p.confirmTyped };
  if (p.locked) return { ...base, kind: "locked", reason: p.lockedReason };
  if (p.comingSoon) return { ...base, kind: "coming", reason: p.comingSoon };
  const engine = engineFor(p);
  let stored;
  try { stored = (await engine.load(p)).data; }
  catch (e) { return { ...base, kind: "setup", error: setupHint(e) }; }
  const [live, alwaysOn, traffic] = await Promise.all([
    engine.readAll(p),
    p.watchCloudRun ? cloudRunAlwaysOn(p.identity, p.project, p.watchCloudRun.location).catch(() => null) : null,
    p.trafficMetric ? outsideRequests24h(p.identity, p.project, p.trafficMetric).catch(() => null) : null,
  ]);
  const resources = p.steps.map(s => ({ key: s.key, label: s.label, type: s.type, state: live[s.key]?.state, detail: live[s.key]?.detail || null, error: live[s.key]?.error || null }));
  if (resources.every(r => r.state === "error")) return { ...base, kind: "setup", error: setupHint(new Error(resources[0].error)) };

  // Overall state comes from the live resources; the stored run only adds context.
  const counted = resources.filter(r => r.state !== "none");      // e.g. a project with no alert policies
  const ons = counted.filter(r => r.state === "on").length, offs = counted.filter(r => r.state === "off").length;
  let state = ons === counted.length ? "on" : offs === counted.length ? "off" : "partial";
  if (isActive(stored)) state = isStuck(stored) ? "stuck" : stored.status;               // pausing / resuming
  else if (stored.status === "partial") state = "partial";
  const drift = stored.status === "off" && !isActive(stored) ? resources.filter(r => r.state === "on" && stored.record?.[r.key] !== "off").map(r => r.label) : [];
  if (drift.length) state = "drift";
  return {
    ...base, kind: "switch", state,
    resources, alwaysOn: alwaysOn || [], outsideRequests24h: traffic,
    run: stored.run || null, record: stored.record || {}, pausedAt: stored.pausedAt || null, resumeAt: stored.resumeAt || null,
    hasRecord: Object.keys(stored.record || {}).length > 0, drift,
  };
}

function setupHint(e) {
  const m = String(e?.message || e);
  if (/gaia id not found|invalid_target|audience|workload|iam\.serviceAccounts\.getAccessToken|PERMISSION_DENIED|403|404/i.test(m))
    return "Can't reach it: either the one-time setup script (scripts/setup-switch-*.sh) has not been run, or Google refused access. Google said: " + m.slice(0, 160);
  return m.slice(0, 200);
}

// Keep a run moving after the response is sent (up to about 4 minutes), so it finishes
// even if the page is closed. The page and the daily cron also advance it.
function keepGoing(p) {
  waitUntil((async () => {
    const until = Date.now() + 240_000;
    while (Date.now() < until) {
      const d = await engineFor(p).tick(p).catch(() => null);
      if (!d || !isActive(d)) return;
      await new Promise(r => setTimeout(r, 8_000));
    }
  })());
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  return !!origin && origin === `https://${req.headers.host}`;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET") {
    if (req.query?.history) {
      const p = byId(String(req.query.history));
      if (!switchable(p)) return res.status(404).json({ error: "Unknown product." });
      const events = await gcsStore({ identity: p.identity, bucket: p.bucket }).listHistory(p.id).catch(() => []);
      return res.status(200).json({ product: p.id, events });
    }
    const products = await Promise.all(PRODUCTS.map(statusOf));
    return res.status(200).json({ at: new Date().toISOString(), products });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!sameOrigin(req)) return res.status(403).json({ error: "Requests must come from the dashboard page." });

  const body = typeof req.body === "string" ? safeJson(req.body) : (req.body || {});
  const p = byId(body.product);
  if (!p) return res.status(404).json({ error: "Unknown product." });
  if (p.locked) return res.status(403).json({ error: `${p.name} is locked and cannot be switched.` });
  if (!switchable(p)) return res.status(400).json({ error: `${p.name} has no switch yet.` });
  const engine = engineFor(p);

  try {
    switch (body.action) {
      case "preview": {
        const live = await engine.readAll(p);
        const stored = (await engine.load(p)).data;
        const action = body.for === "resume" ? "resume" : "pause";
        const target = action === "pause" ? "off" : "on";
        const order = action === "pause" ? p.steps : [...p.steps].reverse();
        const steps = order.map(s => {
          const st = live[s.key]?.state;
          const keptOff = action === "resume" && stored.record?.[s.key] === "off";
          return { key: s.key, label: s.label, now: st, willChange: st !== target && st !== "none" && !keptOff, keptOff, error: live[s.key]?.error || null };
        });
        return res.status(200).json({ action, steps, hasRecord: Object.keys(stored.record || {}).length > 0, warnings: p.warnings || [], saving: p.saving });
      }
      case "pause":
      case "resume": {
        if (p.confirmTyped && String(body.confirm || "").trim().toLowerCase() !== p.name.toLowerCase())
          return res.status(400).json({ error: `Type "${p.name}" to confirm.` });
        let resumeAt = null;
        if (body.action === "pause" && body.resumeAt) {
          const t = Date.parse(body.resumeAt);
          if (!Number.isFinite(t) || t < Date.now() + 3600_000 || t > Date.now() + 60 * 864e5) return res.status(400).json({ error: "Pick a resume time between 1 hour and 60 days from now." });
          resumeAt = new Date(t).toISOString();
        }
        const includeKeys = Array.isArray(body.includeKeys) ? body.includeKeys.filter(k => p.steps.some(s => s.key === k)) : [];
        const d = await engine.start(p, body.action, { resumeAt, includeKeys });
        if (isActive(d)) keepGoing(p);
        return res.status(202).json({ ok: true, state: d });
      }
      case "retry": { const d = await engine.retry(p); if (isActive(d)) keepGoing(p); return res.status(202).json({ ok: true, state: d }); }
      case "reset": { const d = await engine.reset(p); return res.status(200).json({ ok: true, state: d }); }
      case "tick": { const d = await engine.tick(p); return res.status(200).json({ ok: true, state: d }); }
      default: return res.status(400).json({ error: "Unknown action." });
    }
  } catch (e) {
    if (e instanceof SwitchError) return res.status(409).json({ error: e.message, code: e.code });
    return res.status(502).json({ error: setupHint(e) });
  }
}

function safeJson(s) { try { return JSON.parse(s); } catch { return {}; } }
