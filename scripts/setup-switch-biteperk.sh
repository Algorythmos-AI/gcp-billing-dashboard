#!/usr/bin/env bash
# One-time setup for the dashboard's on/off switch, Biteperk side (and Wassup Meeting).
# Creates:
#   - operator account billing-switch@bp-shared-artifacts (keyless, usable only by the
#     production deployment of the Vercel project gcp-billing-dashboard)
#   - a narrow custom role (start/stop, pause/resume, snooze, read; no delete) granted only on
#     bp-shared-artifacts (sandbox) and wassup-meeting. bp-voxtable-prod gets nothing.
#   - private state bucket gs://bp-shared-artifacts-switch-state
#   - the sandbox: a free-tier VM, a yearly scheduler job and a queue, for safe testing
# Safe to re-run.
set -uo pipefail

BP="biteperk@gmail.com"; WS="skalaliya@gmail.com"
HOST="bp-shared-artifacts"; HOST_NUM="194287509090"
SA="billing-switch@${HOST}.iam.gserviceaccount.com"
BUCKET="bp-shared-artifacts-switch-state"
ROLE="billingSwitchOperator"
MEMBER_WIF="principalSet://iam.googleapis.com/projects/${HOST_NUM}/locations/global/workloadIdentityPools/vercel/attribute.project/gcp-billing-dashboard"
PERMS="compute.instances.get,compute.instances.list,compute.instances.start,compute.instances.stop,compute.zoneOperations.get,\
cloudsql.instances.get,cloudsql.instances.update,\
cloudscheduler.jobs.get,cloudscheduler.jobs.list,cloudscheduler.jobs.pause,cloudscheduler.jobs.enable,\
cloudtasks.queues.get,cloudtasks.queues.list,cloudtasks.queues.pause,cloudtasks.queues.resume,\
monitoring.alertPolicies.get,monitoring.alertPolicies.list,monitoring.snoozes.create,monitoring.snoozes.get,monitoring.snoozes.list,monitoring.snoozes.update,monitoring.timeSeries.list,\
run.services.get,run.services.list"

ACC="$BP"
step() { echo; echo "== $1"; }
role_in() { # project account
  gcloud iam roles describe "$ROLE" --project "$1" --account "$2" >/dev/null 2>&1 \
    && gcloud iam roles update "$ROLE" --project "$1" --account "$2" --permissions "$PERMS" --quiet >/dev/null \
    || gcloud iam roles create "$ROLE" --project "$1" --account "$2" --title "Billing dashboard switch operator" \
         --description "Start/stop, pause/resume and snooze only. No delete." --permissions "$PERMS" --stage GA --quiet >/dev/null
  gcloud projects add-iam-policy-binding "$1" --account "$2" --member "serviceAccount:$SA" \
    --role "projects/$1/roles/$ROLE" --condition=None --format=none
  echo "granted on $1"
}

step "APIs in $HOST"
gcloud services enable compute.googleapis.com cloudscheduler.googleapis.com cloudtasks.googleapis.com monitoring.googleapis.com storage.googleapis.com sqladmin.googleapis.com --project "$HOST" --account "$BP"

step "Operator account"
gcloud iam service-accounts describe "$SA" --project "$HOST" --account "$ACC" >/dev/null 2>&1 && echo "exists" || gcloud iam service-accounts create billing-switch --project "$HOST" --account "$BP" \
  --display-name "Billing dashboard switch (start/stop only, used by Vercel)" || exit 1
gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$HOST" --account "$BP" \
  --role roles/iam.workloadIdentityUser --member "$MEMBER_WIF" --format=none && echo "Vercel production may act as it"

step "State bucket"
gcloud storage buckets describe "gs://$BUCKET" --account "$ACC" >/dev/null 2>&1 && echo "exists" || gcloud storage buckets create "gs://$BUCKET" --project "$HOST" --account "$BP" --location US \
  --uniform-bucket-level-access --public-access-prevention || exit 1
gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --account "$BP" \
  --member "serviceAccount:$SA" --role roles/storage.objectAdmin --format=none && echo "operator can read/write switch state"

step "Custom role and grants (no access to prod)"
role_in "$HOST" "$BP"
role_in "wassup-meeting" "$WS"

step "Sandbox resources in $HOST (free tier)"
gcloud compute instances describe switch-sandbox-vm --zone us-central1-a --project "$HOST" --account "$BP" >/dev/null 2>&1 && echo "VM exists" || gcloud compute instances create switch-sandbox-vm --project "$HOST" --account "$BP" --zone us-central1-a \
  --machine-type e2-micro --image-family debian-12 --image-project debian-cloud --boot-disk-size 10GB \
  --boot-disk-type pd-standard --no-service-account --no-scopes --labels purpose=switch-sandbox || exit 1
gcloud scheduler jobs describe switch-sandbox-job --location us-central1 --project "$HOST" --account "$BP" >/dev/null 2>&1 && echo "job exists" || gcloud scheduler jobs create http switch-sandbox-job --project "$HOST" --account "$BP" --location us-central1 \
  --schedule "0 0 1 1 *" --uri "https://example.com/" --http-method GET || exit 1
gcloud tasks queues describe switch-sandbox-queue --location us-central1 --project "$HOST" --account "$BP" >/dev/null 2>&1 && echo "queue exists" || gcloud tasks queues create switch-sandbox-queue --project "$HOST" --account "$BP" --location us-central1 || exit 1

echo
echo "Done. Open the dashboard: the Wassup Meeting card and the test product should now show their state."
