// Switch state in Cloud Storage. Each product has one state object, written with a
// generation precondition: a write based on stale state fails with a conflict instead of
// overwriting someone else's progress. History is append-only, one object per event.
import { accessToken } from "./gcp.js";
import { SwitchError } from "./engine.js";

const API = "https://storage.googleapis.com";
const enc = encodeURIComponent;

export function gcsStore({ identity, bucket }) {
  const stateName = id => `products/${id}/state.json`;

  async function authed(url, init = {}) {
    const token = await accessToken(identity);
    return fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  }

  return {
    async get(id) {
      const res = await authed(`${API}/storage/v1/b/${bucket}/o/${enc(stateName(id))}?alt=media`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Can't read switch state (${res.status})`);
      return { data: await res.json(), generation: Number(res.headers.get("x-goog-generation")) };
    },
    // generation 0 means "only if it doesn't exist yet".
    async put(id, data, generation) {
      const res = await authed(`${API}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${enc(stateName(id))}&ifGenerationMatch=${generation}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
      });
      if (res.status === 412) throw new SwitchError("conflict", "State changed underneath us.");
      if (!res.ok) throw new Error(`Can't save switch state (${res.status})`);
      const meta = await res.json();
      return { generation: Number(meta.generation) };
    },
    async history(id, event) {
      const name = `products/${id}/history/${event.at.replace(/[:.]/g, "-")}.json`;
      const res = await authed(`${API}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${enc(name)}&ifGenerationMatch=0`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(event),
      });
      if (!res.ok && res.status !== 412) throw new Error(`Can't save history (${res.status})`);
    },
    async listHistory(id, limit = 10) {
      const res = await authed(`${API}/storage/v1/b/${bucket}/o?prefix=${enc(`products/${id}/history/`)}&fields=items(name)`);
      if (!res.ok) return [];
      const names = ((await res.json()).items || []).map(i => i.name).sort().slice(-limit).reverse();
      const out = [];
      for (const n of names) {
        const r = await authed(`${API}/storage/v1/b/${bucket}/o/${enc(n)}?alt=media`);
        if (r.ok) out.push(await r.json());
      }
      return out;
    },
  };
}
