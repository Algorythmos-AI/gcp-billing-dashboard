#!/usr/bin/env bash
# Rebuilds the dashboard's Algorythmos side in algominutes-production (algominutes-prod was deleted).
# Creates: keyless Vercel sign-in (pool "vercel"), read-only account billing-dashboard,
# switch operator billing-switch (custom role, no delete, only on algominutes-staging and
# algo-trading-510205), billing export dataset, private switch-state bucket.
# Safe to re-run: existing pieces are detected, real errors stop the script.
set -uo pipefail
AL="algorythmos.france@gmail.com"; export CLOUDSDK_CORE_ACCOUNT="$AL"
HOST="algominutes-production"
NUM=$(gcloud projects describe "$HOST" --format='value(projectNumber)') || exit 1
RO="billing-dashboard@${HOST}.iam.gserviceaccount.com"
OP="billing-switch@${HOST}.iam.gserviceaccount.com"
BUCKET="algominutes-production-switch-state"
ROLE="billingSwitchOperator"
WIF="principalSet://iam.googleapis.com/projects/${NUM}/locations/global/workloadIdentityPools/vercel/attribute.project/gcp-billing-dashboard"
PERMS="compute.instances.get,compute.instances.list,compute.instances.start,compute.instances.stop,compute.zoneOperations.get,\
cloudsql.instances.get,cloudsql.instances.update,\
cloudscheduler.jobs.get,cloudscheduler.jobs.list,cloudscheduler.jobs.pause,cloudscheduler.jobs.enable,\
cloudtasks.queues.get,cloudtasks.queues.list,cloudtasks.queues.pause,cloudtasks.queues.resume,\
monitoring.alertPolicies.get,monitoring.alertPolicies.list,monitoring.snoozes.create,monitoring.snoozes.get,monitoring.snoozes.list,monitoring.snoozes.update,monitoring.timeSeries.list,\
run.services.get,run.services.list"
step() { echo; echo "== $1"; }

step "APIs"
gcloud services enable cloudbilling.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com bigquery.googleapis.com bigquerydatatransfer.googleapis.com sqladmin.googleapis.com storage.googleapis.com --project "$HOST" || exit 1

step "Keyless Vercel sign-in"
gcloud iam workload-identity-pools describe vercel --location global --project "$HOST" >/dev/null 2>&1 && echo "pool exists" || \
  gcloud iam workload-identity-pools create vercel --location global --project "$HOST" --display-name Vercel || exit 1
gcloud iam workload-identity-pools providers describe vercel --workload-identity-pool vercel --location global --project "$HOST" >/dev/null 2>&1 && echo "provider exists" || \
  gcloud iam workload-identity-pools providers create-oidc vercel --location global --workload-identity-pool vercel --project "$HOST" \
    --issuer-uri "https://oidc.vercel.com/skalaliyas-projects" --allowed-audiences "https://vercel.com/skalaliyas-projects" \
    --attribute-mapping "google.subject=assertion.sub,attribute.project=assertion.project,attribute.environment=assertion.environment" \
    --attribute-condition "assertion.project == 'gcp-billing-dashboard' && assertion.environment == 'production'" || exit 1

step "Accounts"
for n in billing-dashboard billing-switch; do
  SA="$n@${HOST}.iam.gserviceaccount.com"
  gcloud iam service-accounts describe "$SA" --project "$HOST" >/dev/null 2>&1 && echo "$n exists" || \
    gcloud iam service-accounts create "$n" --project "$HOST" --display-name "Billing dashboard ($n), used by Vercel" || exit 1
  gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$HOST" --role roles/iam.workloadIdentityUser --member "$WIF" --format=none || exit 1
done
gcloud projects add-iam-policy-binding "$HOST" --member "serviceAccount:$RO" --role roles/bigquery.jobUser --condition=None --format=none || exit 1

step "Billing export dataset (explicit access list; the org rejects gmail owners)"
TOKEN=$(gcloud auth print-access-token)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" "https://bigquery.googleapis.com/bigquery/v2/projects/${HOST}/datasets" \
  -d "{\"datasetReference\":{\"projectId\":\"${HOST}\",\"datasetId\":\"billing_export\"},\"location\":\"US\",\"access\":[{\"role\":\"OWNER\",\"specialGroup\":\"projectOwners\"},{\"role\":\"WRITER\",\"specialGroup\":\"projectWriters\"},{\"role\":\"READER\",\"specialGroup\":\"projectReaders\"},{\"role\":\"READER\",\"userByEmail\":\"${RO}\"}]}" \
  | python3 -c "import sys,json; d=json.load(sys.stdin); m=d.get('error',{}).get('message'); print(m if m else 'created '+d['id'])"
unset TOKEN

step "Switch state bucket"
gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 && echo "exists" || \
  gcloud storage buckets create "gs://$BUCKET" --project "$HOST" --location US --uniform-bucket-level-access --public-access-prevention || exit 1
gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$OP" --role roles/storage.objectAdmin --format=none || exit 1

step "Switch operator role (no delete)"
for P in algominutes-staging algo-trading-510205; do
  gcloud iam roles describe "$ROLE" --project "$P" >/dev/null 2>&1 \
    && gcloud iam roles update "$ROLE" --project "$P" --permissions "$PERMS" --quiet >/dev/null \
    || gcloud iam roles create "$ROLE" --project "$P" --title "Billing dashboard switch operator" --permissions "$PERMS" --stage GA --quiet >/dev/null || exit 1
  gcloud projects add-iam-policy-binding "$P" --member "serviceAccount:$OP" --role "projects/$P/roles/$ROLE" --condition=None --format=none || exit 1
  echo "granted on $P"
done

step "Read-only status of the billing account (open/closed, linked projects)"
gcloud billing accounts add-iam-policy-binding 01FDC8-CD8E58-F91D06 --member "serviceAccount:$RO" --role roles/billing.viewer --format=none || exit 1

echo; echo "Done. Tell Claude; it will point the dashboard and the billing export at $HOST."
