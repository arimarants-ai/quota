// Tell people it is wheel spin day.
//
// Everything else the app pushes happens because someone did something. This one has to
// happen at a time, and "morning" is a different moment for each person, so pg_cron calls
// this once an hour and public.wheel_due_now() works out whose morning it is. That
// function also claims each reminder as it returns it, so an overlapping run or a retried
// call cannot wake the same person twice for the same spin.
import { notThere, restWith } from '../notify/rest.ts';
import { sameSecret, send, shareApnsToken, type Subscription } from '../notify/push.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const VAPID_PUBLIC = Deno.env.get('VAPID_PUBLIC_KEY')!;
const VAPID_PRIVATE = Deno.env.get('VAPID_PRIVATE_KEY')!;
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') ?? 'mailto:support@hitquota.app';
const HOOK_SECRET = Deno.env.get('HOOK_SECRET')!;
const SITE_URL = Deno.env.get('SITE_URL') ?? 'https://app.hitquota.app';
// Who to tell when the machinery stops. Unset and none of this runs: an alarm with nowhere
// to ring is not worth a query an hour.
const OWNER_USER_ID = Deno.env.get('OWNER_USER_ID') ?? '';

const rest = restWith(SUPABASE_URL, SERVICE_KEY);
// Apple counts how often a sender changes its provider token, and every cold start here used
// to mint one of its own. One is kept in the database and every instance uses it (v73).
shareApnsToken((token, kid) => rest('rpc/share_push_token', { method: 'POST', body: JSON.stringify({ p_kid: kid, p_token: token }) }));

import { NOTICE_META, SPIN_TITLE, noticeFor, remindersFor, today, type Lines, type Notice } from './message.ts';
import { askBoth } from './due.ts';
import { SWEEP_MAX, sweepStories, type StoryRow } from './sweep.ts';
import { cronAlertBody, cronAlertDue, type CronFail } from './health.ts';
import { removeObject } from '../media/r2.ts';
import { goneDeps, removeGone } from '../media/gone.ts';

// One place that sends, because there are two reasons to now and they prune dead
// subscriptions and count what went out identically.
type Sender = (payload: string, sub: Subscription & { endpoint: string }) => Promise<number>;

// Send one message to each of a set of people, and tidy up after the ones whose browser
// has thrown the subscription away. Both reminders below go through this. Each person has
// their own title as well as their own words, because the day's notices say whose day it is.
async function blast(messages: Map<string, Lines>, tag: string) {
  const ids = [...messages.keys()];
  if (!ids.length) return { people: 0, sent: 0, pruned: 0 };
  const subs: (Subscription & { endpoint: string; user_id: string })[] =
    await rest(`push_subscriptions?user_id=in.(${ids.join(',')})&select=endpoint,p256dh,auth,user_id`);

  const results = await Promise.all(subs.map(async (s) => {
    const payload = JSON.stringify({
      ...messages.get(s.user_id),
      url: `${SITE_URL}/`,
      tag,                           // replaces yesterday's rather than stacking up
    });
    try {
      return { endpoint: s.endpoint, status: await send(s, payload, { publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE, subject: VAPID_SUBJECT }) };
    } catch (e) {
      return { endpoint: s.endpoint, status: 0, error: String(e) };
    }
  }));

  // 404/410 mean the browser threw the subscription away; stop carrying it around.
  const dead = results.filter(r => r.status === 404 || r.status === 410).map(r => r.endpoint);
  for (const endpoint of dead) {
    await rest(`push_subscriptions?endpoint=eq.${encodeURIComponent(endpoint)}`, { method: 'DELETE' }).catch(() => {});
  }
  return {
    people: ids.length,
    sent: results.filter(r => r.status >= 200 && r.status < 300).length,
    pruned: dead.length,
  };
}

Deno.serve(async (req) => {
  // The cron job is the only caller; a shared secret keeps the endpoint from being driven
  // by anyone who finds the URL.
  if (!sameSecret(req.headers.get('x-hook-secret'), HOOK_SECRET)) return new Response('forbidden', { status: 403 });

  // Two questions on the same hourly beat, because both are "whose clock says so right
  // now" and neither is worth a cron job, a function and a secret of its own. Each claims
  // what it returns, so an overlapping run cannot wake anybody twice.
  const problem = (what: string, e: unknown) => console.error(`wheelday: ${what}`, String(e));
  const { due, notices, failed } = await askBoth(rest, problem);
  // They are claimed now, so each kind goes out whatever happens to the one before it.
  const tell = (messages: Map<string, Lines>, tag: string) => blast(messages, tag)
    .catch(e => { failed.push(tag); problem(`could not send ${tag}`, e); return { people: messages.size, sent: 0, pruned: 0 }; });

  const spin = due.length
    ? await tell(new Map([...remindersFor(due)].map(([u, body]) => [u, { title: SPIN_TITLE, body }])), 'wheel-day')
    : { people: 0, sent: 0, pruned: 0 };

  // The database already decided who gets what; all that is left is to say it. Each kind
  // goes out as its own blast because the title and the tag differ, and the tag is what
  // makes the lapsed message replace the window one instead of landing beside it.
  const byKind = new Map<Notice['kind'], Map<string, Lines>>();
  const day0 = today();
  for (const n of notices) {
    const m = byKind.get(n.kind) ?? new Map<string, Lines>();
    m.set(n.user_id, noticeFor(n, day0));
    byKind.set(n.kind, m);
  }
  const day: Record<string, unknown> = {};
  for (const [kind, msgs] of byKind) {
    const meta = NOTICE_META[kind];
    if (!meta) continue;             // a kind from a newer database than this function knows
    day[kind] = await tell(msgs, meta.tag);
  }

  // And the third thing on this beat: yesterday's stories. It is here rather than in
  // pg_cron because deleting a file is the storage API's job and SQL is no longer allowed
  // to do it — see sweep.ts. One under review, or taken down, is kept for the moderators
  // (hidden_at is set on both), so the sweep leaves it alone.
  const swept = await sweepStories({
    list: (cutoff, limit) =>
      rest(`stories?created_at=lt.${encodeURIComponent(cutoff)}&hidden_at=is.null&select=*&order=created_at.asc&limit=${limit}`) as Promise<StoryRow[]>,
    removeFiles: async (paths) => {
      const res = await fetch(`${SUPABASE_URL}/storage/v1/object/stories`, {
        method: 'DELETE',
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefixes: paths }),
      });
      return res.ok;
    },
    // A story on R2 (schema v50) has no bucket to ask; it is removed there, one at a time.
    removeR2: async (paths) => (await Promise.all(paths.map(removeObject))).every(Boolean),
    removeRows: async (ids) => { await rest(`stories?id=in.(${ids.join(',')})`, { method: 'DELETE' }); },
  }).catch(e => { problem('the story sweep failed', e); return { rows: 0, files: 0, held: true, error: String(e) }; });

  // Files a deleted group left that did not go at the time (schema v74). Nothing, before it.
  const gone = await removeGone(goneDeps(rest, SUPABASE_URL, SERVICE_KEY, removeObject))
    .catch(e => { if (!notThere(e)) problem('could not remove a deleted group\'s files', e); return { removed: 0, left: 0 }; });

  // Is anything else on this schedule broken? Nothing else asks, which is how stories-expire
  // managed to fail for a day without a word.
  const health = await (async () => {
    if (!OWNER_USER_ID) return { checked: false };
    const rows: CronFail[] = await (rest('rpc/cron_health', { method: 'POST', body: '{}' }) as Promise<CronFail[]>)
      .catch(e => { problem('cron_health failed', e); return []; });
    if (!cronAlertDue(rows)) return { checked: true, failing: 0 };
    // Once a day, not once an hour: an alarm that goes off hourly gets silenced. The claim
    // is day_reminders, which exists to say exactly this — one row per person per day per
    // kind — so nothing new is needed to remember we have already said it.
    const today = new Date().toISOString().slice(0, 10);
    const claimed = await rest('day_reminders', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify([{ user_id: OWNER_USER_ID, day: today, kind: 'cronalert' }]),
    }).catch(() => []);
    if (!Array.isArray(claimed) || !claimed.length) return { checked: true, failing: rows.length, said: false };
    const sent = await blast(new Map([[OWNER_USER_ID, { title: 'Quota needs a look', body: cronAlertBody(rows) }]]), 'cron-health');
    return { checked: true, failing: rows.length, said: true, sent };
  })();

  return Response.json({ due: due.length, spin, notices: notices.length, failed, day, swept, gone, sweepMax: SWEEP_MAX, health });
});
