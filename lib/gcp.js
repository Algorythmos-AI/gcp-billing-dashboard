// Keyless Google Cloud access for the dashboard's server functions.
// Vercel's OIDC token is exchanged (Workload Identity Federation) for a short-lived Google
// token that can only act as one specific service account. No keys are stored anywhere.
// Lives outside /api so Vercel doesn't turn it into a function of its own.
import { getVercelOidcToken } from "@vercel/functions/oidc";
import { ExternalAccountClient } from "google-auth-library";

// Each company has its own identities inside its own Google organisation, because the
// Algorythmos organisation only allows its own accounts to be granted access.
export const IDENTITIES = {
  // Read-only: billing exports in BigQuery.
  biteperk: {
    projectNumber: "194287509090",          // bp-shared-artifacts (holds the "vercel" pool)
    queryProject: "bp-shared-artifacts",
    serviceAccount: "billing-dashboard@bp-shared-artifacts.iam.gserviceaccount.com",
  },
  algorythmos: {
    projectNumber: "43914754953",           // algominutes-production (holds the "vercel" pool)
    queryProject: "algominutes-production",
    serviceAccount: "billing-dashboard@algominutes-production.iam.gserviceaccount.com",
  },
  // Operators for the on/off switch: start/stop, pause/resume and snooze only. No delete.
  "biteperk-switch": {
    projectNumber: "194287509090",
    serviceAccount: "billing-switch@bp-shared-artifacts.iam.gserviceaccount.com",
  },
  "algorythmos-switch": {
    projectNumber: "43914754953",
    serviceAccount: "billing-switch@algominutes-production.iam.gserviceaccount.com",
  },
};

export class GoogleError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason || "";
  }
}

function client(id) {
  const g = IDENTITIES[id];
  if (!g) throw new Error("Unknown identity " + id);
  return ExternalAccountClient.fromJSON({
    type: "external_account",
    audience: `//iam.googleapis.com/projects/${g.projectNumber}/locations/global/workloadIdentityPools/vercel/providers/vercel`,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${g.serviceAccount}:generateAccessToken`,
    // Call with no arguments: Google's library passes its own audience, which would make
    // Vercel mint a token for the wrong audience.
    subject_token_supplier: { getSubjectToken: () => getVercelOidcToken() },
  });
}

// Access tokens last an hour; reuse them across calls within one warm function instance.
const cache = new Map();
export async function accessToken(id) {
  const hit = cache.get(id);
  if (hit && hit.expires > Date.now() + 60_000) return hit.token;
  const { token } = await client(id).getAccessToken();
  cache.set(id, { token, expires: Date.now() + 45 * 60_000 });
  return token;
}

// fetch() wrapper: JSON in and out, Google error messages surfaced in plain form.
export async function gfetch(id, url, { method = "GET", body, headers = {} } = {}) {
  const token = await accessToken(id);
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    const err = json?.error;
    throw new GoogleError(res.status, err?.message || text.slice(0, 300) || `HTTP ${res.status}`, err?.status || err?.errors?.[0]?.reason);
  }
  return json ?? {};
}
