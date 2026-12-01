#!/usr/bin/env bash
# One-time setup for the dashboard's on/off switch, Algorythmos side.
# Creates inside the Algorythmos organisation (its policy only allows its own accounts):
#   - operator account billing-switch@algominutes-prod (keyless, usable only by the
#     production deployment of the Vercel project gcp-billing-dashboard)
#   - a narrow custom role (start/stop, pause/resume, snooze, read; no delete) granted only on
#     algominutes-staging and algo-trading-510205
#   - private state bucket gs://algominutes-prod-switch-state
#   - log-based metric switch_external_requests in algominutes-staging: a COUNT of requests
#     from outside (not uptime checks, scheduler or task queue). No log contents are exposed.
# Safe to re-run.
set -uo pipefail

AL="algorythmos.france@gmail.com"
HOST="algominutes-prod"
HOST_NUM=$(gcloud projects describe "$HOST" --account "$AL" --format='value(projectNumber)') || exit 1
SA="billing-switch@${HOST}.iam.gserviceaccount.com"
BUCKET="algominutes-prod-switch-state"
ROLE="billingSwitchOperator"
MEMBER_WIF="principalSet://iam.googleapis.com/projects/${HOST_NUM}/locations/global/workloadIdentityPools/vercel/attribute.project/gcp-billing-dashboard"
PERMS="compute.instances.get,compute.instances.list,compute.instances.start,compute.instances.stop,compute.zoneOperations.get,\
cloudsql.instances.get,cloudsql.instances.update,\
cloudscheduler.jobs.get,cloudscheduler.jobs.list,cloudscheduler.jobs.pause,cloudscheduler.jobs.enable,\
cloudtasks.queues.get,cloudtasks.queues.list,cloudtasks.queues.pause,cloudtasks.queues.resume,\
monitoring.alertPolicies.get,monitoring.alertPolicies.list,monitoring.snoozes.create,monitoring.snoozes.get,monitoring.snoozes.list,monitoring.snoozes.update,monitoring.timeSeries.list,\
run.services.get,run.services.list"

ACC="$AL"
step() { echo; echo "== $1"; }
role_in() { # project
  gcloud iam roles describe "$ROLE" --project "$1" --account "$AL" >/dev/null 2>&1 \
    && gcloud iam roles update "$ROLE" --project "$1" --account "$AL" --permissions "$PERMS" --quiet >/dev/null \
    || gcloud iam roles create "$ROLE" --project "$1" --account "$AL" --title "Billing dashboard switch operator" \
         --description "Start/stop, pause/resume and snooze only. No delete." --permissions "$PERMS" --stage GA --quiet >/dev/null
  gcloud projects add-iam-policy-binding "$1" --account "$AL" --member "serviceAccount:$SA" \
    --role "projects/$1/roles/$ROLE" --condition=None --format=none
  echo "granted on $1"
}

step "APIs the operator calls from its home project"
gcloud services enable sqladmin.googleapis.com --project "$HOST" --account "$AL" || exit 1

step "Operator account"
gcloud iam service-accounts describe "$SA" --project "$HOST" --account "$ACC" >/dev/null 2>&1 && echo "exists" || gcloud iam service-accounts create billing-switch --project "$HOST" --account "$AL" \
  --display-name "Billing dashboard switch (start/stop only, used by Vercel)" || exit 1
gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$HOST" --account "$AL" \
  --role roles/iam.workloadIdentityUser --member "$MEMBER_WIF" --format=none && echo "Vercel production may act as it"

step "State bucket"
gcloud storage buckets describe "gs://$BUCKET" --account "$ACC" >/dev/null 2>&1 && echo "exists" || gcloud storage buckets create "gs://$BUCKET" --project "$HOST" --account "$AL" --location US \
  --uniform-bucket-level-access --public-access-prevention || exit 1
gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --account "$AL" \
  --member "serviceAccount:$SA" --role roles/storage.objectAdmin --format=none && echo "operator can read/write switch state"

step "Custom role and grants"
role_in "algominutes-staging"
role_in "algo-trading-510205"

step "Outside-traffic counter for AlgoMinutes"
gcloud logging metrics describe switch_external_requests --project algominutes-staging --account "$AL" >/dev/null 2>&1 && echo "exists" || gcloud logging metrics create switch_external_requests --project algominutes-staging --account "$AL" \
  --description "Requests to Cloud Run from outside (excludes uptime checks, Cloud Scheduler, Cloud Tasks, /health). Used by the billing dashboard switch." \
  --log-filter 'resource.type="cloud_run_revision" AND httpRequest.requestUrl:* AND NOT httpRequest.userAgent:"GoogleStackdriverMonitoring" AND NOT httpRequest.userAgent:"Google-Cloud-Scheduler" AND NOT httpRequest.userAgent:"Google-Cloud-Tasks" AND NOT httpRequest.requestUrl:"/health"' \
  || exit 1

echo
echo "Done. Open the dashboard: the Algo Trading and AlgoMinutes cards should now show their state."
