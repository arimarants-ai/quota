// The two questions the hourly run asks the database. Each claims what it returns, so an
// answer that is not used is a reminder nobody ever gets: that is what happened when one
// failing took the function down after the other had already answered. So each is asked on
// its own, and one failing never costs the other's.
import { notThere, type Rest } from '../notify/rest.ts';
import type { Due, Notice } from './message.ts';

export async function askBoth(rest: Rest, log: (what: string, e: unknown) => void) {
  const ask = (fn: string) => rest(`rpc/${fn}`, { method: 'POST', body: '{}' });
  const failed: string[] = [];
  const lost = (fn: string) => (e: unknown) => { failed.push(fn); log(`${fn} failed`, e); return []; };
  const [due, notices] = await Promise.all([
    ask('wheel_due_now').catch(lost('wheel_due_now')) as Promise<Due[]>,
    // notices_due_now is the same notices from before v64, for a project without that block.
    // Only then: it claims under the same names, so asking it after day_notices_now had
    // merely failed could claim a notice in the older words, or one already claimed.
    ask('day_notices_now').catch(e => notThere(e)
      ? ask('notices_due_now').catch(e2 => notThere(e2) ? [] : lost('notices_due_now')(e2))
      : lost('day_notices_now')(e)) as Promise<Notice[]>,
  ]);
  return { due, notices, failed };
}
