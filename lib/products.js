// The only resources the switch may touch. Nothing outside this file is ever changed:
// no wildcards, so new or unrelated resources are never swept up.
// Pause runs the steps top to bottom; resume runs them bottom to top (database first).
// critical: on resume, if this step fails, the steps after it are not run.

const algoJobs = ["billing-reconcile-apple", "meetings-purge-media", "billing-cancel-stripe", "db-sweep", "meetings-reconcile"];
const algoQueues = ["embed", "extract", "meetings", "notify", "summarize", "transcode"];

export const PRODUCTS = [
  {
    id: "algo-trading", name: "Algo Trading", group: "algorythmos", project: "algo-trading-510205",
    identity: "algorythmos-switch", bucket: "algominutes-production-switch-state",
    saving: { cur: "AUD", perMonth: 75, stillCharged: "2 disks (about A$3 a month)" },
    warnings: ["trading-lab-host has a temporary public IP (136.108.106.176). After resume it gets a new one; anything that allow-lists the old IP will stop working."],
    steps: [
      { key: "alerts", type: "alerts", project: "algo-trading-510205", label: "Alert emails" },
      { key: "vm", type: "vm", project: "algo-trading-510205", zone: "us-east1-b", name: "trading-lab-host", label: "VM trading-lab-host", critical: true },
    ],
  },
  {
    id: "algominutes", name: "AlgoMinutes", group: "algorythmos", project: "algominutes-staging",
    identity: "algorythmos-switch", bucket: "algominutes-production-switch-state",
    realUsers: true, confirmTyped: true,
    trafficMetric: "switch_external_requests",
    watchCloudRun: { location: "australia-southeast1" },
    saving: { cur: "AUD", perMonth: 45, stillCharged: "database storage, bastion disk and the VPC connector (about A$6 a month)" },
    warnings: [
      "Real users: AlgoMinutes processes outside requests and transcriptions. While paused they get errors and queued work waits.",
      "Queued tasks are kept, but Google drops tasks older than their retention (up to 31 days). Avoid pausing longer than 30 days.",
      "The bastion VM gets a new public IP after resume (now 35.201.12.2).",
      "No database backups run while it is paused.",
    ],
    steps: [
      { key: "alerts", type: "alerts", project: "algominutes-staging", label: "Alert emails" },
      ...algoJobs.map(n => ({ key: "job:" + n, type: "job", project: "algominutes-staging", location: "australia-southeast1", name: n, label: "Scheduled job " + n })),
      ...algoQueues.map(n => ({ key: "queue:" + n, type: "queue", project: "algominutes-staging", location: "australia-southeast1", name: n, label: "Task queue " + n })),
      { key: "vm", type: "vm", project: "algominutes-staging", zone: "australia-southeast1-a", name: "algominutes-staging-bastion", label: "Bastion VM" },
      { key: "db", type: "sql", project: "algominutes-staging", name: "algominutes-staging-pg", label: "Database algominutes-staging-pg", critical: true },
    ],
  },
  {
    id: "wassup", name: "Wassup Meeting", group: "algorythmos", project: "wassup-meeting",
    identity: "biteperk-switch", bucket: "bp-shared-artifacts-switch-state",
    watchCloudRun: { location: "us-central1" },
    saving: { cur: "AUD", perMonth: 2, stillCharged: "database storage and the sql-connector (about A$3 a month)" },
    warnings: ["services/deploy.sh in the wasssup-meeting repo sets transcoder back to always-on (about A$20 a month) on the next deploy; the card will flag it."],
    steps: [
      { key: "alerts", type: "alerts", project: "wassup-meeting", label: "Alert emails" },
      { key: "job:ingest", type: "job", project: "wassup-meeting", location: "us-central1", name: "firebase-schedule-ingestBillingCosts-us-central1", label: "Scheduled job ingestBillingCosts" },
      { key: "queue:audio", type: "queue", project: "wassup-meeting", location: "us-central1", name: "audio-jobs", label: "Task queue audio-jobs" },
      { key: "db", type: "sql", project: "wassup-meeting", name: "wassup-meeting-pg", label: "Database wassup-meeting-pg", critical: true },
    ],
  },
  {
    id: "voxtable-stg", name: "VoxTable staging", group: "biteperk", project: "bp-voxtable-stg",
    comingSoon: "Now billed to Biteperk-Main. Needs the Terraform change (step 7 of the plan) so a normal apply doesn't undo the pause.",
    saving: { cur: "AUD", perMonth: 210, stillCharged: "database storage" },
    steps: [],
  },
  {
    id: "voxtable-prod", name: "VoxTable prod", group: "biteperk", project: "bp-voxtable-prod",
    locked: true, lockedReason: "Billing is disabled on this project (not running). Prod never gets a switch, and the switch has no access to it.",
    steps: [],
  },
  {
    // Throwaway resources for testing the switch safely. Costs nothing (free-tier VM).
    id: "sandbox", name: "Switch sandbox", group: "test", project: "bp-shared-artifacts",
    identity: "biteperk-switch", bucket: "bp-shared-artifacts-switch-state",
    saving: { cur: "AUD", perMonth: 0, stillCharged: "nothing meaningful" },
    steps: [
      { key: "alerts", type: "alerts", project: "bp-shared-artifacts", label: "Alert emails" },
      { key: "job", type: "job", project: "bp-shared-artifacts", location: "us-central1", name: "switch-sandbox-job", label: "Scheduled job switch-sandbox-job" },
      { key: "queue", type: "queue", project: "bp-shared-artifacts", location: "us-central1", name: "switch-sandbox-queue", label: "Task queue switch-sandbox-queue" },
      { key: "vm", type: "vm", project: "bp-shared-artifacts", zone: "us-central1-a", name: "switch-sandbox-vm", label: "VM switch-sandbox-vm", critical: true },
    ],
  },
];

export const byId = id => PRODUCTS.find(p => p.id === id);
export const switchable = p => !!p && !p.locked && !p.comingSoon && p.steps.length > 0;
