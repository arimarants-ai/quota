// The database, as the service role, over PostgREST. Shared by notify, wheelday and
// liveactivity, because all three were losing work to the same thing.
//
// Supabase's gateway stamps the service key's token as it passes, and PostgREST's clock can
// be a moment behind it: the answer is then 401 PGRST303 "JWT issued at future". Nothing ran,
// so asking again is safe, and a moment later it is no longer the future.

/** A refusal, with what PostgREST called it, so a caller can tell "not there" from "not now". */
export class RestError extends Error {
  status: number; code: string;
  constructor(path: string, status: number, body: string) {
    super(`${path.split('?')[0]} -> ${status} ${body}`);
    this.status = status;
    let code = '';
    try { code = JSON.parse(body).code ?? ''; } catch { /* not PostgREST talking */ }
    this.code = code;
  }
}
/** The function asked for does not exist in this database: its block has not been run. */
export const notThere = (e: unknown) => e instanceof RestError && (e.code === 'PGRST202' || e.code === '42883');

const tooEarly = (e: RestError) => e.status === 401 && e.code === 'PGRST303' && /future/i.test(e.message);
export const EARLY_WAITS = [250, 500, 1000, 2000];   // four more tries, 3.75 seconds in all

export type Rest = (path: string, init?: RequestInit) => Promise<any>;
export const restWith = (url: string, key: string, wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms))): Rest =>
  async (path, init = {}) => {
    for (let i = 0; ; i++) {
      const res = await fetch(`${url}/rest/v1/${path}`, {
        ...init,
        headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...init.headers },
      });
      if (res.ok) { const text = await res.text(); return text ? JSON.parse(text) : null; }
      const e = new RestError(path, res.status, await res.text());
      if (i >= EARLY_WAITS.length || !tooEarly(e)) throw e;
      await wait(EARLY_WAITS[i]);
    }
  };
