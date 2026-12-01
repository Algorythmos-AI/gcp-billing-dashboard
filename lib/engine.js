// The on/off switch engine.
//
// A "run" is a pause or a resume of one product. Its progress lives in a state object in
// Cloud Storage, written with generation checks so two callers can never both act:
// whoever writes second gets a conflict and backs off. Every step is idempotent: it reads
// the resource first and skips it if it is already in the target state, so Retry and
// overlapping ticks are always safe. Long Google operations are started, their IDs saved,
// and finished by later ticks, so nothing depends on one request or the page staying open.

export const STALE_MS = 30 * 60_000;        // a run with no progress for this long is "stuck"
export const CLAIM_MS = 2 * 60_000;         // a step claimed but not confirmed is re-checked after this
export const DB_START_LIMIT_MS = 15 * 60_000; // a database that hasn't come up by then is a failure
export const COOLDOWN_MS = 60_000;          // gap between finishing one run and starting the next

export class SwitchError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const nowIso = () => new Date().toISOString();
const terminal = s => s === "done" || s === "skipped" || s === "failed" || s === "blocked";

// Steps for a run. Pause follows the product's order; resume is the reverse, so the
// database comes back first and everything that depends on it starts after it.
export function planSteps(product, action) {
  const steps = action === "pause" ? product.steps : [...product.steps].reverse();
  return steps.map(s => ({ key: s.key, label: s.label, type: s.type, status: "pending" }));
}

export function isActive(state) {
  return !!state?.run && (state.status === "pausing" || state.status === "resuming");
}
export function isStuck(state, now = Date.now()) {
  return isActive(state) && now - Date.parse(state.run.updatedAt) > STALE_MS;
}

export function createEngine({ store, adapters, identityOf, clock = () => Date.now() }) {
  const resource = (product, key) => product.steps.find(s => s.key === key);

  async function load(product) {
    return (await store.get(product.id)) || { data: { status: null, record: {} }, generation: 0 };
  }
  async function save(product, data, generation) {
    data.run && (data.run.updatedAt = new Date(clock()).toISOString());
    return store.put(product.id, data, generation); // throws SwitchError("conflict") on a race
  }

  // Read every resource of a product. Errors are reported per resource, never thrown.
  async function readAll(product) {
    const out = {};
    await Promise.all(product.steps.map(async r => {
      try { out[r.key] = await adapters[r.type].read(identityOf(product), r); }
      catch (e) { out[r.key] = { state: "error", error: e.message }; }
    }));
    return out;
  }

  // Start a pause or resume. opts: { resumeAt, includeKeys } (includeKeys: on resume, also
  // turn on resources that were already off before the pause).
  async function start(product, action, opts = {}) {
    if (product.locked) throw new SwitchError("locked", `${product.name} is locked and cannot be switched.`);
    if (action !== "pause" && action !== "resume") throw new SwitchError("bad_action", "Unknown action.");
    const { data, generation } = await load(product);
    if (isActive(data) && !isStuck(data, clock())) throw new SwitchError("busy", `${product.name} is already ${data.status}.`);
    if (data.finishedAt && clock() - Date.parse(data.finishedAt) < COOLDOWN_MS) throw new SwitchError("cooldown", "Please wait a minute before switching again.");

    const live = await readAll(product);
    const unreadable = Object.entries(live).filter(([, v]) => v.state === "error");
    if (unreadable.length) throw new SwitchError("unreadable", `Can't read ${unreadable.map(([k]) => resource(product, k).label).join(", ")}: ${unreadable[0][1].error}`);
    // Never record a half-changed resource as "before": wait until it settles.
    const changing = Object.entries(live).filter(([, v]) => v.state === "busy");
    if (changing.length) throw new SwitchError("changing", `${changing.map(([k]) => resource(product, k).label).join(", ")} is changing state right now. Try again in a minute.`);

    const next = { ...data, status: action === "pause" ? "pausing" : "resuming", finishedAt: null };
    if (action === "pause") {
      // Remember exactly how things were, so resume can put back precisely that.
      next.record = Object.fromEntries(Object.entries(live).filter(([, v]) => v.state !== "none").map(([k, v]) => [k, v.state === "off" ? "off" : "on"]));
      next.pausedAt = new Date(clock()).toISOString();
      next.resumeAt = opts.resumeAt || null;
    }
    const include = new Set(opts.includeKeys || []);
    next.run = {
      id: `${action}-${clock()}`, action, startedAt: new Date(clock()).toISOString(), updatedAt: null,
      steps: planSteps(product, action).map(s => {
        // On resume, leave off whatever was already off before the pause, unless asked.
        if (action === "resume" && data.record?.[s.key] === "off" && !include.has(s.key)) return { ...s, status: "skipped", note: "was already off before the pause" };
        return s;
      }),
    };
    await save(product, next, generation);
    return tick(product);
  }

  // Advance the current run as far as possible within the time budget.
  async function tick(product, budgetMs = 20_000) {
    const deadline = clock() + budgetMs;
    let { data, generation } = await load(product);
    if (!isActive(data)) return data;
    const target = data.run.action === "pause" ? "off" : "on";
    const id = identityOf(product);

    for (let i = 0; i < data.run.steps.length && clock() < deadline; i++) {
      const step = data.run.steps[i];
      if (terminal(step.status)) continue;
      const r = resource(product, step.key);
      const a = adapters[r.type];

      try {
        if (step.status === "pending" || (step.status === "claimed" && clock() - Date.parse(step.claimedAt) > CLAIM_MS)) {
          const cur = await a.read(id, r);
          if (cur.state === "none") { Object.assign(step, { status: "skipped", note: cur.detail?.status || "not applicable" }); ({ generation } = await save(product, data, generation)); continue; }
          if (cur.state === target) { Object.assign(step, { status: step.status === "pending" ? "skipped" : "done", note: step.status === "pending" ? `already ${target}` : step.note, detail: cur.detail }); ({ generation } = await save(product, data, generation)); continue; }
          if (cur.state === "busy") { step.status = "running"; step.waitSince ??= new Date(clock()).toISOString(); ({ generation } = await save(product, data, generation)); break; }
          if (cur.state === "other") throw new Error(`it is in an unexpected state (${cur.detail?.status || "unknown"}) — check it in Google Cloud`);
          // Claim the step before acting, so an overlapping tick can't act twice.
          Object.assign(step, { status: "claimed", claimedAt: new Date(clock()).toISOString() });
          ({ generation } = await save(product, data, generation));
          const res = await a.act(id, r, target, { until: data.resumeAt || undefined, label: product.name });
          if (res.op) Object.assign(step, { status: "running", op: res.op, opStartedAt: new Date(clock()).toISOString() });
          else if (res.nothingToDo) Object.assign(step, { status: "skipped" });   // e.g. no alert policies to snooze
          else Object.assign(step, { status: "verifying" });
          if (res.note) step.note = res.note;
          ({ generation } = await save(product, data, generation));
        }
        if (step.status === "running" && step.op) {
          const p = await a.poll(id, r, step.op);
          if (!p.done) break;                                  // still going; next tick continues
          if (p.error) throw new Error(p.error);
          step.status = "verifying";
          ({ generation } = await save(product, data, generation));
        }
        if (step.status === "running" && !step.op) {           // was mid-transition before we started
          const cur = await a.read(id, r);
          if (cur.state === "busy") {
            if (clock() - Date.parse(step.waitSince) > DB_START_LIMIT_MS) throw new Error(`it has been changing state for over 15 minutes (${cur.detail?.status || "busy"})`);
            break;
          }
          step.status = cur.state === target ? "done" : "pending";
          ({ generation } = await save(product, data, generation));
          if (step.status === "pending") { i--; continue; }
          continue;
        }
        if (step.status === "verifying") {
          const cur = await a.read(id, r);
          if (cur.state === target || cur.state === "none") {
            Object.assign(step, { status: "done", detail: cur.detail });
            ({ generation } = await save(product, data, generation));
            continue;
          }
          // A database start can report success and still not be up yet: keep checking.
          const since = Date.parse(step.opStartedAt || step.claimedAt || data.run.startedAt);
          if (clock() - since > (r.type === "sql" ? DB_START_LIMIT_MS : CLAIM_MS * 3)) throw new Error(`it did not reach "${target}" (now ${cur.detail?.status || cur.state})`);
          break;
        }
      } catch (e) {
        if (e instanceof SwitchError && e.code === "conflict") return (await load(product)).data; // someone else advanced it
        Object.assign(step, { status: "failed", error: e.message });
        // On resume, nothing after a failed database start may run: it would crash-loop.
        if (data.run.action === "resume" && r.critical) {
          for (const later of data.run.steps.slice(i + 1)) if (!terminal(later.status)) Object.assign(later, { status: "blocked", note: `waiting for ${r.label}` });
        }
        try { ({ generation } = await save(product, data, generation)); }
        catch (e2) { if (e2 instanceof SwitchError && e2.code === "conflict") return (await load(product)).data; throw e2; }
      }
    }

    if (data.run.steps.every(s => terminal(s.status))) {
      const failed = data.run.steps.filter(s => s.status === "failed" || s.status === "blocked");
      data.status = failed.length ? "partial" : (data.run.action === "pause" ? "off" : "on");
      data.finishedAt = new Date(clock()).toISOString();
      if (!failed.length && data.run.action === "resume") { data.record = {}; data.resumeAt = null; data.pausedAt = null; }
      try {
        ({ generation } = await save(product, data, generation));
        await store.history(product.id, { at: data.finishedAt, action: data.run.action, result: data.status, steps: data.run.steps.map(s => ({ label: s.label, status: s.status, note: s.note || s.error || "" })) });
      } catch (e) { if (!(e instanceof SwitchError && e.code === "conflict")) throw e; }
    }
    return data;
  }

  // Retry the failed or blocked steps of a partly finished run.
  async function retry(product) {
    const { data, generation } = await load(product);
    if (!data.run || data.status !== "partial") throw new SwitchError("nothing_to_retry", "There is nothing to retry.");
    data.status = data.run.action === "pause" ? "pausing" : "resuming";
    data.finishedAt = null;
    for (const s of data.run.steps) if (s.status === "failed" || s.status === "blocked") Object.assign(s, { status: "pending", error: undefined, note: undefined, op: undefined });
    await save(product, data, generation);
    return tick(product);
  }

  // Abandon a stuck run. The card then shows the live state, and you can switch again.
  async function reset(product) {
    const { data, generation } = await load(product);
    if (!isActive(data)) throw new SwitchError("not_stuck", "Nothing is in progress.");
    if (!isStuck(data, clock())) throw new SwitchError("not_stuck", "It is still making progress; give it a little longer.");
    data.status = "partial";
    data.finishedAt = new Date(clock()).toISOString();
    for (const s of data.run.steps) if (!terminal(s.status)) Object.assign(s, { status: "failed", error: "abandoned after no progress for 30 minutes" });
    await save(product, data, generation);
    await store.history(product.id, { at: data.finishedAt, action: data.run.action, result: "reset", steps: [] });
    return data;
  }

  return { start, tick, retry, reset, readAll, load };
}
