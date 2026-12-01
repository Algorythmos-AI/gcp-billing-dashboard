// One adapter per kind of Google Cloud resource the switch can control.
// Every adapter answers the same questions, so the engine can treat them alike:
//   read(r)            -> { state: "on" | "off" | "busy" | "other", detail }
//   act(r, target)     -> { op } for a long-running Google operation, or { done: true }
//   poll(r, op)        -> { done: false } | { done: true } | { done: true, error }
// "target" is "off" when pausing and "on" when resuming. Nothing here deletes anything.
import { gfetch } from "./gcp.js";

const enc = encodeURIComponent;
const COMPUTE = "https://compute.googleapis.com/compute/v1";
const SQL = "https://sqladmin.googleapis.com/v1";
const SCHED = "https://cloudscheduler.googleapis.com/v1";
const TASKS = "https://cloudtasks.googleapis.com/v2";
const MON = "https://monitoring.googleapis.com/v3";
const RUN = "https://run.googleapis.com/v2";

// Snoozes the switch creates carry this prefix, so it never touches snoozes made by hand.
export const SNOOZE_PREFIX = "Billing switch: ";
// Google allows a limited number of policies per snooze; stay well inside it.
const POLICIES_PER_SNOOZE = 10;

// --- virtual machines: stop and start, disks kept -------------------------------------
const vm = {
  async read(id, r) {
    const i = await gfetch(id, `${COMPUTE}/projects/${r.project}/zones/${r.zone}/instances/${r.name}`);
    const ip = i.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP || null;
    const state = i.status === "RUNNING" ? "on" : (i.status === "TERMINATED" || i.status === "STOPPED") ? "off" : "busy";
    return { state, detail: { status: i.status, ip } };
  },
  async act(id, r, target) {
    const verb = target === "off" ? "stop" : "start";
    const op = await gfetch(id, `${COMPUTE}/projects/${r.project}/zones/${r.zone}/instances/${r.name}/${verb}`, { method: "POST" });
    return { op: op.name };
  },
  async poll(id, r, op) {
    const o = await gfetch(id, `${COMPUTE}/projects/${r.project}/zones/${r.zone}/operations/${op}`);
    if (o.status !== "DONE") return { done: false };
    const e = o.error?.errors?.[0];
    return e ? { done: true, error: e.message || e.code } : { done: true };
  },
};

// --- Cloud SQL: activation policy NEVER (stopped, data kept) / ALWAYS -----------------
// The v1 API reports a stopped instance as state RUNNABLE with activationPolicy NEVER
// (there is no STOPPED state), so "changing" is worked out from unfinished operations.
export function sqlState(instance, ops = []) {
  if (ops.some(o => o.status === "PENDING" || o.status === "RUNNING")) return "busy";
  const policy = instance.settings?.activationPolicy, st = instance.state;
  if (st === "SUSPENDED" || st === "FAILED" || st === "PENDING_DELETE") return "other";
  if (st === "PENDING_CREATE" || st === "MAINTENANCE") return "busy";
  if (policy === "NEVER") return "off";
  if (policy === "ALWAYS" && (st === "RUNNABLE" || st === "ONLINE_MAINTENANCE")) return "on";
  return "other";
}
const sql = {
  async read(id, r) {
    const [i, ops] = await Promise.all([
      gfetch(id, `${SQL}/projects/${r.project}/instances/${r.name}`),
      gfetch(id, `${SQL}/projects/${r.project}/operations?instance=${enc(r.name)}&maxResults=5`).then(x => x.items || []),
    ]);
    return { state: sqlState(i, ops), detail: { status: i.settings?.activationPolicy === "NEVER" ? "STOPPED" : i.state, policy: i.settings?.activationPolicy } };
  },
  async act(id, r, target) {
    const op = await gfetch(id, `${SQL}/projects/${r.project}/instances/${r.name}`, {
      method: "PATCH",
      body: { settings: { activationPolicy: target === "off" ? "NEVER" : "ALWAYS" } },
    });
    return { op: op.name };
  },
  async poll(id, r, op) {
    const o = await gfetch(id, `${SQL}/projects/${r.project}/operations/${op}`);
    if (o.status !== "DONE") return { done: false };
    const e = o.error?.errors?.[0];
    return e ? { done: true, error: e.message || e.code } : { done: true };
  },
};

// --- Cloud Scheduler jobs: pause / resume ----------------------------------------------
const job = {
  async read(id, r) {
    const j = await gfetch(id, `${SCHED}/projects/${r.project}/locations/${r.location}/jobs/${enc(r.name)}`);
    const state = j.state === "ENABLED" ? "on" : j.state === "PAUSED" ? "off" : "other";
    return { state, detail: { status: j.state, schedule: j.schedule } };
  },
  async act(id, r, target) {
    await gfetch(id, `${SCHED}/projects/${r.project}/locations/${r.location}/jobs/${enc(r.name)}:${target === "off" ? "pause" : "resume"}`, { method: "POST", body: {} });
    return { done: true };
  },
};

// --- Cloud Tasks queues: pause / resume (queued tasks are kept) --------------------------
const queue = {
  async read(id, r) {
    const q = await gfetch(id, `${TASKS}/projects/${r.project}/locations/${r.location}/queues/${enc(r.name)}`);
    const state = q.state === "RUNNING" ? "on" : q.state === "PAUSED" ? "off" : "other";
    return { state, detail: { status: q.state } };
  },
  async act(id, r, target) {
    await gfetch(id, `${TASKS}/projects/${r.project}/locations/${r.location}/queues/${enc(r.name)}:${target === "off" ? "pause" : "resume"}`, { method: "POST", body: {} });
    return { done: true };
  },
};

// --- Alert emails: snooze every enabled policy in the project while paused ---------------
async function activeSwitchSnoozes(id, project) {
  const now = new Date().toISOString();
  const out = [];
  let pageToken = "";
  do {
    const res = await gfetch(id, `${MON}/projects/${project}/snoozes?pageSize=100${pageToken ? "&pageToken=" + enc(pageToken) : ""}`);
    for (const s of res.snoozes || []) {
      if (s.displayName?.startsWith(SNOOZE_PREFIX) && s.interval?.endTime > now) out.push(s);
    }
    pageToken = res.nextPageToken || "";
  } while (pageToken);
  return out;
}
const alerts = {
  async read(id, r) {
    const [active, pol] = await Promise.all([
      activeSwitchSnoozes(id, r.project),
      gfetch(id, `${MON}/projects/${r.project}/alertPolicies?pageSize=1&filter=${enc("enabled=true")}`),
    ]);
    if (!active.length && !(pol.alertPolicies || []).length) return { state: "none", detail: { status: "no alert policies" } };
    return { state: active.length ? "off" : "on", detail: { snoozes: active.length } };
  },
  // until: ISO time the snooze should end (the planned resume time, or 30 days).
  async act(id, r, target, opts = {}) {
    if (target === "off") {
      const policies = [];
      let pageToken = "";
      do {
        const res = await gfetch(id, `${MON}/projects/${r.project}/alertPolicies?pageSize=100${pageToken ? "&pageToken=" + enc(pageToken) : ""}`);
        for (const p of res.alertPolicies || []) if (p.enabled !== false) policies.push(p.name);
        pageToken = res.nextPageToken || "";
      } while (pageToken);
      if (!policies.length) return { done: true, nothingToDo: true, note: "no alert policies in this project" };
      const start = new Date(Date.now() + 15_000).toISOString();
      const end = opts.until || new Date(Date.now() + 30 * 864e5).toISOString();
      for (let i = 0; i < policies.length; i += POLICIES_PER_SNOOZE) {
        await gfetch(id, `${MON}/projects/${r.project}/snoozes`, {
          method: "POST",
          body: { displayName: SNOOZE_PREFIX + (opts.label || r.project), criteria: { policies: policies.slice(i, i + POLICIES_PER_SNOOZE) }, interval: { startTime: start, endTime: end } },
        });
      }
      return { done: true, note: `${policies.length} alert policies snoozed` };
    }
    // Resume: end our snoozes now (snoozes can't be deleted, only ended early).
    const end = new Date(Date.now() + 30_000).toISOString();
    const ours = await activeSwitchSnoozes(id, r.project);
    if (!ours.length) return { done: true, nothingToDo: true };
    for (const s of ours) {
      const startsInFuture = s.interval?.startTime > end;
      const interval = startsInFuture ? { startTime: s.interval.startTime, endTime: new Date(Date.parse(s.interval.startTime) + 1000).toISOString() } : { startTime: s.interval.startTime, endTime: end };
      await gfetch(id, `https://monitoring.googleapis.com/v3/${s.name}?updateMask=interval`, { method: "PATCH", body: { interval } });
    }
    return { done: true };
  },
};

// --- Cloud Run: watched only. Services here already scale to zero; flag any that don't. -
export async function cloudRunAlwaysOn(id, project, location) {
  const res = await gfetch(id, `${RUN}/projects/${project}/locations/${location}/services?pageSize=100`);
  return (res.services || [])
    .filter(s => (s.template?.scaling?.minInstanceCount || 0) > 0 || (s.scaling?.minInstanceCount || 0) > 0)
    .map(s => s.name.split("/").pop());
}

// Requests from outside (not uptime checks, scheduler or task queue), last 24 hours,
// from a log-based metric created by the setup script. Counts only; no log contents read.
export async function outsideRequests24h(id, project, metric) {
  const end = new Date(), start = new Date(Date.now() - 864e5);
  const url = `${MON}/projects/${project}/timeSeries?filter=${enc(`metric.type="logging.googleapis.com/user/${metric}"`)}` +
    `&interval.startTime=${start.toISOString()}&interval.endTime=${end.toISOString()}` +
    `&aggregation.alignmentPeriod=86400s&aggregation.perSeriesAligner=ALIGN_SUM&aggregation.crossSeriesReducer=REDUCE_SUM`;
  const res = await gfetch(id, url);
  if (!(res.timeSeries || []).length) return null;          // counter has no data yet (new, or no traffic recorded)
  return (res.timeSeries || []).reduce((n, t) => n + (t.points || []).reduce((m, p) => m + Number(p.value?.int64Value || 0), 0), 0);
}

export const ADAPTERS = { vm, sql, job, queue, alerts };
