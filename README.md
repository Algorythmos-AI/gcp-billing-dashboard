# gcp-billing-dashboard

Private Cloud Billing dashboard for the Algorythmos and Biteperk Google Cloud accounts, on Vercel behind Vercel login.

## Deploys
- A merge to `main` deploys to production. Vercel is connected to this repo.
- Pull requests get preview deploys, but Google's sign-in only accepts production deploys (the workload-identity condition pins `environment == production`), so previews show every account as an error. Check UI changes locally instead.

## Local
```
npm test                      # unit tests
node dev/fixture-server.mjs   # the page with synthetic data on http://127.0.0.1:3480
```
To read live data from a production deploy: `vercel curl /api/data --deployment <url>`.

## Google access
- `api/data.js` reads each billing account's BigQuery export, plus its open/closed status from the Cloud Billing API. The read-only service accounts need **Billing Account Viewer** on each billing account.
- `scripts/setup-*.sh` rebuild the keyless sign-in, the service accounts, the export dataset and the switch-state bucket.
- The Algorythmos side lives in `algominutes-production`. That project must stay billed, or the Algorythmos figures and switches stop.
