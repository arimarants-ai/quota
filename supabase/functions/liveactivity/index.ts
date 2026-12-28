// The lock screen card, while Quota is shut: louder at each stage to midnight, ended the
// moment a goal is done, and taken away at midnight if it was not (schema.sql v71).
//
// pg_cron calls this every minute while any card is up (schema.sql v71; every five before).
// public.live_activity_due() decides what each card gets and claims it as it returns it, so
// an overlapping run or a retried call cannot push the same stage twice. This only sends,
// and lets a card go when Apple says its token is gone. No token is ever logged or returned.
//
// It also starts the card at 22:15 where the person is, on phones that can be sent one
// (schema.sql v77, countdown_starts_due), claimed the same way: one a phone a day.
import { notThere, restWith } from '../notify/rest.ts';
import { sameSecret, sendLiveActivity, shareApnsToken } from '../notify/push.ts';
import { cardPayload, startAgain, startPayload, type CardRow, type StartRow } from './message.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const HOOK_SECRET = Deno.env.get('HOOK_SECRET')!;

const rest = restWith(SUPABASE_URL, SERVICE_KEY);
// Apple counts how often a sender changes its provider token, and every cold start here used
// to mint one of its own. One is kept in the database and every instance uses it (v73).
shareApnsToken((token, kid) => rest('rpc/share_push_token', { method: 'POST', body: JSON.stringify({ p_kid: kid, p_token: token }) }));

Deno.serve(async (req) => {
  // The cron job is the only caller.
  if (!sameSecret(req.headers.get('x-hook-secret'), HOOK_SECRET)) return new Response('forbidden', { status: 403 });

  // Before v77 there is no such function, and the cards already up still have to be seen to.
  const starts: StartRow[] = await rest('rpc/countdown_starts_due', { method: 'POST', body: '{}' }).catch((e) => {
    if (!notThere(e)) console.error('liveactivity: no starts', String(e));
    return [];
  });
  const started = await Promise.all(starts.map(async (s) => {
    const row = `live_activity_starts?phone=eq.${encodeURIComponent(s.phone)}`;
    let status = 0;
    try { status = await sendLiveActivity(s.token, startPayload(s)); } catch (e) { console.error('liveactivity: a start did not go out', String(e)); }
    // Not this phone's token any more, or the app is gone; or Apple could not take it now.
    if (status === 410) await rest(`${row}&token=eq.${s.token}`, { method: 'DELETE' }).catch(() => {});
    else if (startAgain(status)) await rest(`${row}&started_day=eq.${s.day}`, { method: 'PATCH', body: JSON.stringify({ started_day: null }) }).catch(() => {});
    if (status !== 410 && (status < 200 || status >= 300)) console.error('liveactivity: a start was refused', status);
    return status;
  }));

  const cards: CardRow[] = await rest('rpc/live_activity_due', { method: 'POST', body: '{}' });
  const results = await Promise.all(cards.map(async (c) => {
    try {
      return { id: c.activity_id, event: c.event, status: await sendLiveActivity(c.token, cardPayload(c)) };
    } catch (e) {
      return { id: c.activity_id, event: c.event, status: 0, error: String(e) };
    }
  }));

  // Apple does not know the token any more (the card is gone, or the app is): stop carrying it.
  const dead = results.filter(r => r.status === 410).map(r => r.id);
  for (const id of dead) {
    await rest(`live_activity_tokens?activity_id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  }
  const failed = results.filter(r => r.status !== 410 && (r.status < 200 || r.status >= 300));
  if (failed.length) console.error('liveactivity: pushes refused', failed.map(r => ({ status: r.status, error: r.error })));
  return Response.json({
    started: started.filter(s => s >= 200 && s < 300).length,
    cards: cards.length,
    updated: results.filter(r => r.event === 'update' && r.status >= 200 && r.status < 300).length,
    ended: results.filter(r => r.event === 'end' && r.status >= 200 && r.status < 300).length,
    missed: results.filter(r => r.event === 'missed' && r.status >= 200 && r.status < 300).length,
    pruned: dead.length,
    failed: failed.length,
  });
});
