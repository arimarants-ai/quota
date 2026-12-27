// Files whose rows are already gone (schema v74). A deleted group writes down every file it
// had; this removes them, at once from notify and every hour from wheelday, and crosses off
// only the ones that really went. Anything else is handed out again later.
export type GoneFile = { id: number; store: 'r2' | 'proof' | 'avatars'; path: string };
export type GoneDeps = {
  due: (max: number) => Promise<GoneFile[]>;
  done: (ids: number[]) => Promise<unknown>;
  removeR2: (path: string) => Promise<boolean>;
  removeFiles: (bucket: string, paths: string[]) => Promise<boolean>;
};
export const GONE_MAX = 200;            // handed out in one go
export const GONE_ROUNDS = 5;           // and this many goes in one run, so one run ends
const AT_ONCE = 10;

export async function removeGone(d: GoneDeps): Promise<{ removed: number; left: number }> {
  let removed = 0, left = 0;
  for (let round = 0; round < GONE_ROUNDS; round++) {
    const files = await d.due(GONE_MAX);
    if (!files.length) break;
    const ok: number[] = [];
    for (const bucket of ['proof', 'avatars'] as const) {
      const mine = files.filter(f => f.store === bucket);
      if (mine.length && await d.removeFiles(bucket, mine.map(f => f.path)).catch(() => false)) ok.push(...mine.map(f => f.id));
    }
    const r2 = files.filter(f => f.store === 'r2');
    for (let i = 0; i < r2.length; i += AT_ONCE) {
      await Promise.all(r2.slice(i, i + AT_ONCE).map(async f => { if (await d.removeR2(f.path).catch(() => false)) ok.push(f.id); }));
    }
    if (ok.length) await d.done(ok);
    removed += ok.length; left += files.length - ok.length;
    if (files.length < GONE_MAX) break;
  }
  return { removed, left };
}

/** The database and the two stores, for the functions that run it. */
export const goneDeps = (rest: (path: string, init?: RequestInit) => Promise<any>, url: string, key: string, removeR2: (path: string) => Promise<boolean>): GoneDeps => ({
  due: async max => await rest('rpc/gone_files_due', { method: 'POST', body: JSON.stringify({ p_max: max }) }) ?? [],
  done: ids => rest('rpc/gone_files_done', { method: 'POST', body: JSON.stringify({ p_ids: ids }) }),
  removeR2,
  removeFiles: async (bucket, paths) => {
    const res = await fetch(`${url}/storage/v1/object/${bucket}`, {
      method: 'DELETE', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: paths }),
    });
    await res.body?.cancel();
    return res.ok;
  },
});
