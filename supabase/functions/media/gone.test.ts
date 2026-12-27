// node --experimental-strip-types supabase/functions/media/gone.test.ts
import assert from 'node:assert/strict';
import { GONE_MAX, GONE_ROUNDS, removeGone, type GoneFile } from './gone.ts';

const run = async (files: GoneFile[], bad: (p: string) => boolean = () => false) => {
  const queue = [...files], done: number[] = [], asked: string[] = [];
  const out = await removeGone({
    due: async max => queue.splice(0, max),
    done: async ids => { done.push(...ids); },
    removeR2: async p => { asked.push(p); if (p === 'throws') throw new Error('no'); return !bad(p); },
    removeFiles: async (b, ps) => { asked.push(...ps.map(p => `${b}:${p}`)); return !ps.some(bad); },
  });
  return { out, done, asked };
};
{
  const r = await run([{ id: 1, store: 'r2', path: 'a' }, { id: 2, store: 'r2', path: 'bad' }, { id: 3, store: 'r2', path: 'throws' },
    { id: 4, store: 'proof', path: 'p' }, { id: 5, store: 'avatars', path: 'bad' }], p => p === 'bad');
  assert.deepEqual(r.done.sort(), [1, 4], 'only what really went is crossed off');
  assert.deepEqual(r.out, { removed: 2, left: 3 });
  assert.ok(r.asked.includes('proof:p') && r.asked.includes('avatars:bad') && r.asked.includes('a'), 'each asked of the store it is in');
}
{
  const r = await run([]);
  assert.deepEqual(r.out, { removed: 0, left: 0 });
}
{
  const many = Array.from({ length: GONE_MAX * (GONE_ROUNDS + 1) }, (_, i) => ({ id: i, store: 'r2' as const, path: `k${i}` }));
  const r = await run(many);
  assert.equal(r.out.removed, GONE_MAX * GONE_ROUNDS, 'one run ends, and the rest wait for the next');
}
console.log('PASS: files left by a deleted group are removed, and the ones that did not go are kept for next time');
