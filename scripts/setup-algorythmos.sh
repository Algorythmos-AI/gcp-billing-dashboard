#!/usr/bin/env bash
# One-time setup so the billing dashboard can read Algorythmos Pty Ltd's billing data.
# Creates, inside algominutes-prod (Algorythmos organisation):
#   - BigQuery dataset billing_export (US) for the billing export to write into
#   - read-only service account billing-dashboard@algominutes-prod
#   - keyless sign-in for the Vercel project gcp-billing-dashboard (production only)
# Safe to re-run: steps that already exist are reported and skipped.
set -uo pipefail

ACCOUNT="algorythmos.france@gmail.com"
PROJECT="algominutes-prod"
SA="billing-dashboard@${PROJECT}.iam.gserviceaccount.com"
TEAM="skalaliyas-projects"
VERCEL_PROJECT="gcp-billing-dashboard"
export CLOUDSDK_CORE_ACCOUNT="$ACCOUNT"

PN=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)') || exit 1
echo "Project $PROJECT ($PN), signed in as $ACCOUNT"

step() { echo; echo "== $1"; }

step "Dataset billing_export"
# Created through the API with an explicit access list: `bq mk` would add the (gmail) creator
# as owner, which the Algorythmos organisation policy rejects.
TOKEN=$(gcloud auth print-access-token)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  "https://bigquery.googleapis.com/bigquery/v2/projects/${PROJECT}/datasets" \
  -d "{\"datasetReference\":{\"projectId\":\"${PROJECT}\",\"datasetId\":\"billing_export\"},\"location\":\"US\",
       \"description\":\"Cloud Billing export for Algorythmos Pty Ltd\",
       \"access\":[{\"role\":\"OWNER\",\"specialGroup\":\"projectOwners\"},{\"role\":\"WRITER\",\"specialGroup\":\"projectWriters\"},
                   {\"role\":\"READER\",\"specialGroup\":\"projectReaders\"},{\"role\":\"READER\",\"userByEmail\":\"${SA}\"}]}" \
  | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('error',{}).get('message') or 'Created '+d['id'])"
unset TOKEN

step "Read-only service account"
gcloud iam service-accounts create billing-dashboard --project "$PROJECT" \
  --display-name "Billing dashboard (read-only, used by Vercel)" || true
gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" \
  --role roles/bigquery.jobUser --condition=None --format=none

step "Read access to billing_export only"
TMP=$(mktemp)
bq show --format=prettyjson "$PROJECT:billing_export" > "$TMP"
python3 - "$TMP" "$SA" <<'EOF'
import json, sys
path, sa = sys.argv[1], sys.argv[2]
access = json.load(open(path)).get("access", [])
if not any(a.get("userByEmail") == sa for a in access):
    access.append({"role": "READER", "userByEmail": sa})
json.dump({"access": access}, open(path, "w"))
EOF
bq update --source "$TMP" "$PROJECT:billing_export"
rm -f "$TMP"

step "APIs for keyless sign-in"
gcloud services enable iamcredentials.googleapis.com sts.googleapis.com --project "$PROJECT"

step "Workload identity pool and Vercel provider"
gcloud iam workload-identity-pools create vercel --location global --project "$PROJECT" \
  --display-name "Vercel" || true
gcloud iam workload-identity-pools providers create-oidc vercel --location global \
  --workload-identity-pool vercel --project "$PROJECT" \
  --issuer-uri "https://oidc.vercel.com/${TEAM}" \
  --allowed-audiences "https://vercel.com/${TEAM}" \
  --attribute-mapping "google.subject=assertion.sub,attribute.project=assertion.project,attribute.environment=assertion.environment" \
  --attribute-condition "assertion.project == '${VERCEL_PROJECT}' && assertion.environment == 'production'" || true

step "Allow only the Vercel project to act as the service account"
gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/${PN}/locations/global/workloadIdentityPools/vercel/attribute.project/${VERCEL_PROJECT}" \
  --format=none

echo
echo "Done. Last step, in the console as $ACCOUNT:"
echo "Billing > Algorythmos Pty Ltd > Billing export > Standard usage cost > Edit settings"
echo "  project: $PROJECT   dataset: billing_export   > Save"
