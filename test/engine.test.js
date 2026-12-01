// Engine tests with simulated Google APIs and storage. Run: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine, SwitchError, STALE_MS, COOLDOWN_MS, DB_START_LIMIT_MS } from "../lib/engine.js";

// --- fakes ---------------------------------------------------------------------------
function memStore() {
  const objs = new Map(), hist = [];
  return {
    objs, hist,
    async get(id) { const o = objs.get(id); return o ? { data: structuredClone(o.data), generation: o.generation } : null; },
    async put(id, data, generation) {
      const cur = objs.get(id)?.generation || 0;
      if (cur !== generation) throw new SwitchError("conflict", "conflict");
      objs.set(id, { data: structuredClone(data), generation: cur + 1 });
      return { generation: cur + 1 };
    },
    async history(id, e) { hist.push({ id, ...e }); },
  };
}

// Simulated cloud. Long-running kinds (vm, sql) go "busy" and finish after `opTicks` polls.
function fakeCloud(initial, { opTicks = 1, fail = {}, sqlLag = 0 } = {}) {
  const res = structuredClone(initial); const calls = []; const ops = new Map(); const lag = {};
  const mk = kind => ({
    async read(id, r) {
      if (fail.read?.[r.key]) throw new Error(fail.read[r.key]);
      // A started database can stay "busy" for a while after its operation reports done.
      if (lag[r.key]?.left > 0) { lag[r.key].left--; if (lag[r.key].left === 0) res[r.key] = lag[r.key].target; }
      return { state: res[r.key], detail: { status: res[r.key] } };
    },
    async act(id, r, target) {
      calls.push(`${r.key}:${target}`);
      if (fail.act?.[r.key]) throw new Error(fail.act[r.key]);
      if (kind === "vm" || kind === "sql") { res[r.key] = "busy"; const op = `op-${calls.length}`; ops.set(op, { key: r.key, target, left: opTicks }); return { op }; }
      res[r.key] = target; return { done: true };
    },
    async poll(id, r, op) {
      const o = ops.get(op); if (o.left-- > 0) return { done: false };
      if (fail.op?.[r.key]) { res[r.key] = o.target === "on" ? "off" : "on"; return { done: true, error: fail.op[r.key] }; }
      if (kind === "sql" && o.target === "on" && sqlLag > 0) { res[r.key] = "busy"; lag[r.key] = { left: sqlLag, target: "on" }; return { done: true }; }
      res[r.key] = o.target; return { done: true };
    },
  });
  return { res, calls, adapters: { vm: mk("vm"), sql: mk("sql"), job: mk("job"), queue: mk("queue"), alerts: mk("alerts") } };
}

const product = (extra = {}) => ({
  id: "p", name: "Product", identity: "x",
  steps: [
    { key: "alerts", type: "alerts", label: "Alerts" },
    { key: "job", type: "job", label: "Job" },
    { key: "queue", type: "queue", label: "Queue" },
    { key: "vm", type: "vm", label: "VM" },
    { key: "db", type: "sql", label: "DB", critical: true },
  ], ...extra,
});
const allOn = { alerts: "on", job: "on", queue: "on", vm: "on", db: "on" };

function setup(initial = allOn, cloudOpts) {
  let t = Date.parse("2026-10-16T00:00:00Z");
  const clock = () => t; const advance = ms => { t += ms; };
  const store = memStore(); const cloud = fakeCloud(initial, cloudOpts);
  const engine = createEngine({ store, adapters: cloud.adapters, identityOf: () => "x", clock });
  return { engine, store, cloud, advance };
}
async function runToEnd(engine, p, advance, max = 50) {
  let d; for (let i = 0; i < max; i++) { d = await engine.tick(p); if (!["pausing", "resuming"].includes(d.status)) return d; advance(5_000); }
  return d;
}

// --- tests ---------------------------------------------------------------------------
test("pause turns everything off, in order, and records how it was", async () => {
  const { engine, cloud, store, advance } = setup();
  const p = product();
  await engine.start(p, "pause");
  const d = await runToEnd(engine, p, advance);
  assert.equal(d.status, "off");
  assert.deepEqual(Object.values(cloud.res), ["off", "off", "off", "off", "off"]);
  assert.deepEqual(cloud.calls, ["alerts:off", "job:off", "queue:off", "vm:off", "db:off"]);
  assert.deepEqual(d.record, allOn);
  assert.equal(store.hist.at(-1).result, "off");
});

test("resume runs in reverse with the database first, and restores exactly", async () => {
  const { engine, cloud, advance } = setup();
  const p = product();
  await engine.start(p, "pause"); await runToEnd(engine, p, advance);
  advance(COOLDOWN_MS); cloud.calls.length = 0;
  await engine.start(p, "resume");
  const d = await runToEnd(engine, p, advance);
  assert.equal(d.status, "on");
  assert.deepEqual(cloud.calls, ["db:on", "vm:on", "queue:on", "job:on", "alerts:on"]);
  assert.deepEqual(cloud.res, allOn);
  assert.deepEqual(d.record, {});
});

test("something already off before the pause stays off on resume, unless included", async () => {
  const { engine, cloud, advance } = setup({ ...allOn, job: "off" });
  const p = product();
  await engine.start(p, "pause"); let d = await runToEnd(engine, p, advance);
  assert.equal(d.run.steps.find(s => s.key === "job").status, "skipped");
  advance(COOLDOWN_MS);
  await engine.start(p, "resume"); d = await runToEnd(engine, p, advance);
  assert.equal(cloud.res.job, "off", "job was off before, so it stays off");
  // Pause and resume again, this time asking to include it.
  advance(COOLDOWN_MS); await engine.start(p, "pause"); await runToEnd(engine, p, advance);
  advance(COOLDOWN_MS); await engine.start(p, "resume", { includeKeys: ["job"] }); await runToEnd(engine, p, advance);
  assert.equal(cloud.res.job, "on");
});

test("steps are idempotent: running ticks repeatedly never acts twice", async () => {
  const { engine, cloud, advance } = setup(allOn, { opTicks: 3 });
  const p = product();
  await engine.start(p, "pause");
  for (let i = 0; i < 20; i++) { await engine.tick(p); await engine.tick(p); advance(1000); }
  assert.equal(cloud.calls.filter(c => c === "vm:off").length, 1);
  assert.equal(cloud.calls.filter(c => c === "db:off").length, 1);
});

test("a second switch while one is running is refused", async () => {
  const { engine } = setup(allOn, { opTicks: 5 });
  const p = product();
  await engine.start(p, "pause");
  await assert.rejects(engine.start(p, "pause"), e => e.code === "busy");
  await assert.rejects(engine.start(p, "resume"), e => e.code === "busy");
});

test("two overlapping ticks race safely (storage conflict, no double action)", async () => {
  const { engine, cloud, advance } = setup(allOn, { opTicks: 2 });
  const p = product();
  await engine.start(p, "pause");
  for (let i = 0; i < 15; i++) { await Promise.all([engine.tick(p), engine.tick(p), engine.tick(p)]); advance(2000); }
  const d = (await engine.load(p)).data;
  assert.equal(d.status, "off");
  for (const k of ["alerts", "job", "queue", "vm", "db"]) assert.equal(cloud.calls.filter(c => c === `${k}:off`).length, 1, k);
});

test("a failed pause step leaves the rest going and shows partly off; retry completes it", async () => {
  const fail = { act: { vm: "quota exceeded" } };
  const { engine, cloud, advance } = setup(allOn, { fail });
  const p = product();
  await engine.start(p, "pause");
  let d = await runToEnd(engine, p, advance);
  assert.equal(d.status, "partial");
  assert.equal(d.run.steps.find(s => s.key === "vm").status, "failed");
  assert.equal(cloud.res.db, "off", "steps after a failed pause step still run");
  delete fail.act.vm;
  await engine.retry(p); d = await runToEnd(engine, p, advance);
  assert.equal(d.status, "off");
  assert.equal(cloud.res.vm, "off");
});

test("if the database fails to start on resume, nothing after it runs", async () => {
  const fail = {};
  const { engine, cloud, advance } = setup(allOn, { fail });
  const p = product();
  await engine.start(p, "pause"); await runToEnd(engine, p, advance);
  advance(COOLDOWN_MS); cloud.calls.length = 0;
  fail.op = { db: "instance failed to start" };
  await engine.start(p, "resume");
  const d = await runToEnd(engine, p, advance);
  assert.equal(d.status, "partial");
  assert.deepEqual(cloud.calls, ["db:on"], "VM, queues, jobs must not start against a dead database");
  assert.ok(d.run.steps.filter(s => s.key !== "db").every(s => s.status === "blocked"));
  delete fail.op.db;
  await engine.retry(p);
  assert.equal((await runToEnd(engine, p, advance)).status, "on");
});

test("a database that reports success but isn't up yet is waited for, then accepted", async () => {
  const { engine, advance } = setup(allOn, { sqlLag: 3 });
  const p = product();
  await engine.start(p, "pause"); await runToEnd(engine, p, advance);
  advance(COOLDOWN_MS);
  await engine.start(p, "resume");
  assert.equal((await runToEnd(engine, p, advance)).status, "on");
});

test("a database that never comes up fails after the limit", async () => {
  const { engine, advance } = setup(allOn, { sqlLag: 10_000 });
  const p = product();
  await engine.start(p, "pause"); await runToEnd(engine, p, advance);
  advance(COOLDOWN_MS);
  await engine.start(p, "resume");
  for (let i = 0; i < 10; i++) { await engine.tick(p); advance(DB_START_LIMIT_MS / 5); }
  const d = (await engine.load(p)).data;
  assert.equal(d.status, "partial");
  assert.match(d.run.steps.find(s => s.key === "db").error, /did not reach "on"/);
});

test("locked products are refused", async () => {
  const { engine } = setup();
  await assert.rejects(engine.start(product({ locked: true }), "pause"), e => e.code === "locked");
});

test("refuses to start while a resource is mid-change", async () => {
  const { engine } = setup({ ...allOn, vm: "busy" });
  await assert.rejects(engine.start(product(), "pause"), e => e.code === "changing");
});

test("refuses to start if a resource can't be read", async () => {
  const { engine } = setup(allOn, { fail: { read: { db: "permission denied" } } });
  await assert.rejects(engine.start(product(), "pause"), e => e.code === "unreadable");
});

test("cooldown between runs", async () => {
  const { engine, advance } = setup();
  const p = product();
  await engine.start(p, "pause"); await runToEnd(engine, p, advance);
  await assert.rejects(engine.start(p, "resume"), e => e.code === "cooldown");
  advance(COOLDOWN_MS);
  await engine.start(p, "resume");
});

test("a stuck run can be reset only after 30 minutes without progress", async () => {
  const { engine, advance } = setup(allOn, { opTicks: 10_000 });
  const p = product();
  await engine.start(p, "pause");
  await assert.rejects(engine.reset(p), e => e.code === "not_stuck");
  advance(STALE_MS + 1);
  const d = await engine.reset(p);
  assert.equal(d.status, "partial");
});

test("a run survives the page closing: state alone is enough to continue", async () => {
  const { engine, store, cloud, advance } = setup(allOn, { opTicks: 2 });
  const p = product();
  await engine.start(p, "pause");
  // A brand-new engine (new server instance, page reopened) picks up from storage.
  const engine2 = createEngine({ store, adapters: cloud.adapters, identityOf: () => "x", clock: () => Date.parse("2026-10-16T00:10:00Z") });
  let d; for (let i = 0; i < 10; i++) d = await engine2.tick(p);
  assert.equal(d.status, "off");
});

test("a step with nothing to do (e.g. no alert policies) is skipped, not waited on", async () => {
  const { engine, cloud, advance } = setup();
  const p = product();
  const orig = cloud.adapters.alerts.act;
  cloud.adapters.alerts.act = async () => ({ done: true, nothingToDo: true });   // alerts stay "on" forever
  await engine.start(p, "pause");
  const d = await runToEnd(engine, p, advance);
  assert.equal(d.status, "off");
  assert.equal(d.run.steps.find(s => s.key === "alerts").status, "skipped");
  cloud.adapters.alerts.act = orig;
});

test("a resource that doesn't apply (no alert policies) is skipped and not recorded", async () => {
  const { engine, advance } = setup({ ...allOn, alerts: "none" });
  const p = product();
  await engine.start(p, "pause");
  const d = await runToEnd(engine, p, advance);
  assert.equal(d.status, "off");
  assert.equal(d.run.steps.find(s => s.key === "alerts").status, "skipped");
  assert.equal("alerts" in d.record, false);
});
