// Daily (Vercel cron): resume products whose planned pause has ended, and finish any run
// that was left half way. Only Vercel's scheduler can call it (shared CRON_SECRET).
import { PRODUCTS, switchable } from "../lib/products.js";
import { createEngine, isActive } from "../lib/engine.js";
import { gcsStore } from "../lib/store.js";
import { ADAPTERS } from "../lib/resources.js";

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "Unauthorised" });
  const results = {};
  for (const p of PRODUCTS.filter(switchable)) {
    const engine = createEngine({ store: gcsStore({ identity: p.identity, bucket: p.bucket }), adapters: ADAPTERS, identityOf: x => x.identity });
    try {
      let { data } = await engine.load(p);
      if (isActive(data)) data = await engine.tick(p, 50_000);
      else if (data.status === "off" && data.resumeAt && Date.parse(data.resumeAt) <= Date.now()) data = await engine.start(p, "resume");
      for (let i = 0; i < 4 && isActive(data); i++) { await new Promise(r => setTimeout(r, 10_000)); data = await engine.tick(p, 40_000); }
      results[p.id] = data.status || "unknown";
    } catch (e) {
      results[p.id] = "error: " + e.message.slice(0, 120);
    }
  }
  res.status(200).json({ at: new Date().toISOString(), results });
}
