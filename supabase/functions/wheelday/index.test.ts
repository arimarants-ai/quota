// Run: node --experimental-strip-types supabase/functions/wheelday/index.test.ts
//
// The three functions that push, run whole: bundled.ts, exactly as deployed, against a
// stand-in for Supabase and Apple. What is checked is what was lost for weeks: a database
// call refused for a moment used to take the function down after the other one had already
// claimed its reminders.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let n = 0;
const ok = (cond: unknown, msg: string, saw: unknown = '') => {
  if (!cond) throw new Error(`FAIL ${msg}\n  saw: ${typeof saw === 'string' ? saw : JSON.stringify(saw)}`);
  console.log('  ok  ' + msg); n++;
};
const b64u = (b: ArrayBuffer) => Buffer.from(b).toString('base64');
const ec = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
const pem = `-----BEGIN PRIVATE KEY-----\n${b64u(await crypto.subtle.exportKey('pkcs8', ec.privateKey))}\n-----END PRIVATE KEY-----`;
const env: Record<string, string> = { SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'svc', HOOK_SECRET: 'shh',
  APNS_KEY: pem, APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T', VAPID_PUBLIC_KEY: 'x', VAPID_PRIVATE_KEY: 'x' };

let handler: (r: Request) => Promise<Response>;
(globalThis as any).Deno = { env: { get: (k: string) => env[k] }, serve: (h: typeof handler) => { handler = h; } };

type Call = { url: string; body: any; auth: string };
let calls: Call[] = [], logged: string[] = [];
let db: (path: string, body: any, nth: number) => [number, unknown] = () => [200, []];
let apple: () => [number, unknown] = () => [200, {}];
const seen = new Map<string, number>();
(globalThis as any).fetch = async (url: string, init: any = {}) => {
  const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;
  calls.push({ url, body, auth: init.headers?.authorization ?? '' });
  if (url.startsWith('https://api.')) { const [s, b] = apple(); return new Response(JSON.stringify(b), { status: s }); }
  const path = url.replace('https://db.test/rest/v1/', ''), k = path.split('?')[0], nth = (seen.get(k) ?? 0) + 1;
  seen.set(k, nth);
  const [s, b] = db(path, body, nth);
  return new Response(s === 204 ? null : JSON.stringify(b), { status: s });
};
console.error = (...a: unknown[]) => { logged.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')); };
// The waits between tries are real ones in the function; here they only have to be in order.
const waits: number[] = [], realTimeout = setTimeout;
(globalThis as any).setTimeout = (f: () => void, ms: number) => { waits.push(ms); return realTimeout(f, 0); };

const dir = mkdtempSync(join(tmpdir(), 'quota-fn-'));
// A fresh copy each time, which is what a cold start is.
let copy = 0;
const load = async (name: string) => {
  const src = readFileSync(new URL(`../${name}/bundled.ts`, import.meta.url), 'utf8')
    .replace(/^import \{ AwsClient \}.*$/m, 'class AwsClient { constructor(_: any) {} async sign(): Promise<any> {} async fetch(): Promise<any> { return new Response(null, { status: 204 }); } }');
  const f = join(dir, `${name}-${++copy}.ts`);
  writeFileSync(f, src);
  await import(pathToFileURL(f).href);
};
const run = async (body: unknown = {}) => {
  calls = []; logged = []; seen.clear(); waits.length = 0;
  const res = await handler(new Request('https://fn.test/', { method: 'POST', headers: { 'x-hook-secret': 'shh' }, body: JSON.stringify(body) }));
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text as any }; }
};
const EARLY: [number, unknown] = [401, { code: 'PGRST303', details: null, hint: null, message: 'JWT issued at future' }];
const pushes = () => calls.filter(c => c.url.startsWith('https://api.push.apple.com')).map(c => ({ to: c.url.split('/').at(-1), ...c.body.aps?.alert }));

try {
  const DUE = [{ user_id: 'a', wheel_name: 'Legs', group_name: 'Mornings' }];
  const NOTICE = [{ user_id: 'b', kind: 'open', hours: 9, group_name: 'Mornings', others: 0, mates: 2, line: '10 pushups', done: 0, needs: 0 }];
  const phones = (path: string) => [...path.matchAll(/user_id=in\.\(([^)]*)\)/g)].flatMap(m => m[1].split(',')).filter(Boolean)
    .map(u => ({ user_id: u, endpoint: `apns:phone-${u}`, p256dh: '', auth: '' }));
  const base = (path: string, over: Record<string, (nth: number) => [number, unknown]>) => (p: string, _b: any, nth: number): [number, unknown] => {
    const k = p.split('?')[0];
    if (over[k]) return over[k](nth);
    if (k === 'push_subscriptions') return [200, phones(p)];
    if (k === 'rpc/wheel_due_now') return [200, DUE];
    if (k === 'rpc/day_notices_now') return [200, NOTICE];
    return [200, []];
  };

  await load('wheelday');
  db = base('', { 'rpc/wheel_due_now': k => k < 3 ? EARLY : [200, DUE] });
  let r = await run();
  ok(r.status === 200 && pushes().map(p => p.to).sort().join() === 'phone-a,phone-b', 'a token from the future is asked again, and both reminders go out', { r, p: pushes() });
  ok(waits.length === 2 && waits[0] < waits[1], '  after a short wait, then a longer one', waits);

  db = base('', { 'rpc/wheel_due_now': () => EARLY });
  r = await run();
  ok(seen.get('rpc/wheel_due_now') === 5, 'it gives up after four more tries', seen.get('rpc/wheel_due_now'));
  ok(r.status === 200 && pushes().map(p => p.to).join() === 'phone-b', '  and the other reminders, already claimed, still go out', { r, p: pushes() });
  ok(logged.some(l => /wheel_due_now failed/.test(l)) && r.body.failed.join() === 'wheel_due_now', '  and it says so in the log', logged);

  db = base('', { 'rpc/day_notices_now': () => [500, { code: '57014', message: 'statement timeout' }] });
  r = await run();
  ok(!seen.has('rpc/notices_due_now') && pushes().map(p => p.to).join() === 'phone-a', 'a day_notices_now that failed is not asked again in the old words', [...seen]);
  ok(logged.some(l => /day_notices_now failed/.test(l)), '  and is logged', logged);
  db = base('', { 'rpc/day_notices_now': () => [404, { code: 'PGRST202', message: 'Could not find the function' }], 'rpc/notices_due_now': () => [200, NOTICE] });
  r = await run();
  ok(pushes().length === 2 && !r.body.failed.length, '  but one that does not exist falls back to notices_due_now', r);
  db = base('', { push_subscriptions: k => k === 1 ? [500, { message: 'no' }] : [200, phones('user_id=in.(b)')] });
  r = await run();
  ok(r.status === 200 && pushes().map(p => p.to).join() === 'phone-b', 'one kind that cannot be sent does not stop the next', { r, p: pushes() });
  db = base('', { 'rpc/wheel_due_now': () => [401, { code: 'PGRST301', message: 'JWT expired' }] });
  await run();
  ok(seen.get('rpc/wheel_due_now') === 1, 'any other 401 is not worth asking again');

  // ---- the lock screen card, and Apple's token
  const card = { activity_id: 'c1', token: 'tok-secret-1', event: 'update', stage: 3, state: { streak: 4 }, deadline: new Date(Date.now() + 36e5).toISOString() };
  let shared: { token: string; made_at: string } | null = null;
  const cards = (p: string, b: any): [number, unknown] => p === 'rpc/live_activity_due' ? [200, [card]]
    : p === 'rpc/share_push_token' ? [200, [shared ??= { token: b.p_token, made_at: new Date().toISOString() }]] : [200, []];
  db = cards; apple = () => [200, {}];
  await load('liveactivity'); await run();
  const first = calls.find(c => c.url.startsWith('https://api.push'))!.auth;
  await load('liveactivity'); await run();                         // another instance, from cold
  const second = calls.find(c => c.url.startsWith('https://api.push'))!.auth;
  ok(first === second && first === `bearer ${shared!.token}`, 'two instances of a function use one Apple token');
  await run();
  ok(!seen.has('rpc/share_push_token'), '  and a warm one does not ask for it again');
  apple = () => [429, { reason: 'TooManyProviderTokenUpdates' }];
  await run();
  ok(logged.some(l => /429/.test(l) && /TooManyProviderTokenUpdates/.test(l)), "a 429 is logged with Apple's own reason", logged);
  ok(!logged.some(l => l.includes('tok-secret') || l.includes(shared!.token)), '  and never with a token in it', logged);
  db = (p, b) => p === 'rpc/share_push_token' ? [404, { code: 'PGRST202', message: 'no such function' }] : cards(p, b);
  apple = () => [200, {}];
  await load('liveactivity'); r = await run();
  ok(r.body.updated === 1, '  and with nowhere to share one, it uses its own', r);
  db = (p, b, k) => p === 'rpc/live_activity_due' && k === 1 ? EARLY : cards(p, b);
  r = await run();
  ok(r.body.updated === 1, 'the card asks again after a token from the future too', r);

  // ---- a card started from here at 22:15 (schema v77)
  const start = { phone: 'phone-one', token: 'start-secret', state: { streak: 14, unit: 'day', left: '20 pushups', crew: '' }, deadline: new Date(Date.now() + 63e5).toISOString(), day: '2026-12-10' };
  const wrote = () => calls.filter(c => c.url.includes('live_activity_starts'));
  db = (p, b) => p === 'rpc/countdown_starts_due' ? [200, [start]] : cards(p, b);
  r = await run();
  const sent = calls.filter(c => c.url.startsWith('https://api.push'));
  ok(r.body.started === 1 && r.body.updated === 1 && sent[0].url.endsWith('/start-secret') && sent[0].body.aps.event === 'start', 'a card is started on a phone that is due one, beside the ones already up', r);
  ok(!wrote().length, '  and it stays claimed for today');
  apple = () => [410, { reason: 'Unregistered' }];
  await run();
  ok(wrote().length === 1 && /token=eq\.start-secret/.test(wrote()[0].url), '  a token Apple no longer knows is let go', wrote());
  apple = () => [503, { reason: 'ServiceUnavailable' }];
  await run();
  ok(wrote().length === 1 && /started_day=eq\.2026-12-10/.test(wrote()[0].url) && wrote()[0].body.started_day === null, '  one Apple could not take is asked for again in a minute', wrote());
  ok(!logged.some(l => l.includes('start-secret')), '  and no token is ever in the log', logged);
  apple = () => [200, {}];
  db = (p, b) => p === 'rpc/countdown_starts_due' ? [404, { code: 'PGRST202', message: 'no such function' }] : cards(p, b);
  r = await run();
  ok(r.status === 200 && r.body.updated === 1 && r.body.started === 0 && !logged.length, 'before v77 the cards already up go on as they were', logged);

  // ---- a post: the nudge is only for somebody who still owes something
  await load('notify');
  const people = [{ user_id: 'owes' }, { user_id: 'done' }];
  const post = (owing: () => [number, unknown]) => (p: string): [number, unknown] => {
    const k = p.split('?')[0];
    if (k === 'groups') return [200, [{ id: 1, name: 'Mornings', schedule: 'daily', quotas: [{ metric: 'pushups', target: 50 }] }]];
    if (k === 'profiles') return [200, [{ username: 'sam', display_name: 'Sam' }]];
    if (k === 'group_members') return [200, people];
    if (k === 'posts') return [200, [{ metric: 'pushups', amount: 20 }]];
    if (k === 'rpc/group_owing') return owing();
    if (k === 'rpc/share_push_token') return [200, [shared]];
    if (k === 'push_subscriptions') return [200, phones(p)];
    return [200, []];
  };
  const record = { id: 3, group_id: 1, user_id: 'sam', metric: 'pushups', amount: 20, day: '2026-12-20' };
  db = post(() => [200, [{ user_id: 'owes' }, { user_id: 'muted' }]]);
  await run({ kind: 'post', record });
  const said = () => Object.fromEntries(pushes().map(p => [p.to, p.body]));
  ok(/then post yours/.test(said()['phone-owes']) && /Go watch it 👀$/.test(said()['phone-done']), 'somebody done gets the news without "post yours"', said());
  ok(Object.keys(said()).length === 2, '  and nobody who muted the group is brought back in by owing', said());
  db = post(() => [500, { message: 'down' }]);
  await run({ kind: 'post', record });
  ok(Object.values(said()).length === 2 && !Object.values(said()).some(b => /yours/.test(b as string)), 'not knowing who owes, nobody is nudged, and everybody still hears', said());
  db = (p, b, k) => p.startsWith('groups') && k === 1 ? EARLY : post(() => [200, [{ user_id: 'owes' }]])(p);
  await run({ kind: 'post', record });
  ok(Object.values(said()).length === 2, 'a post is told about even when the first read is refused as too early', said());

  // ---- groups: asking, being let in, and one that is deleted (schema v74)
  const files = [{ id: 1, store: 'r2', path: '1/u/a.mp4' }, { id: 2, store: 'avatars', path: 'g/1/a.jpg' }];
  let given = false;
  const groupDb = (p: string): [number, unknown] => {
    const k = p.split('?')[0];
    if (k === 'groups') return [200, [{ name: 'Lock In', created_by: 'owner' }]];
    if (k === 'profiles') return [200, [{ username: 'maya', display_name: 'Maya' }]];
    if (k === 'group_members') return [200, [{ user_id: 'owner' }, { user_id: 'mate' }]];
    if (k === 'rpc/share_push_token') return [200, [shared]];
    if (k === 'push_subscriptions') return [200, phones(p)];
    if (k === 'rpc/gone_files_due') { const r = given ? [] : files; given = true; return [200, r]; }
    return [200, []];
  };
  const titles = () => Object.fromEntries(pushes().map(p => [p.to, p.title]));
  db = groupDb;
  await run({ kind: 'join_request', record: { group_id: 1, user_id: 'maya' } });
  ok(JSON.stringify(titles()) === JSON.stringify({ 'phone-owner': '🙋 Maya wants to join' }), 'a request to join is told to the owner and nobody else', titles());
  await run({ kind: 'join_accepted', record: { group_id: 1, user_id: 'maya' } });
  ok(/You're in/.test(titles()['phone-maya']) && /Maya/.test(titles()['phone-mate']) && !('phone-owner' in titles()), 'being let in is told to them and the group, not to the owner who did it', titles());
  r = await run({ kind: 'group_ended', record: { group_id: 1, name: 'Lock In', by: 'owner', people: ['mate', 'maya'] } });
  ok(Object.keys(titles()).sort().join() === 'phone-mate,phone-maya' && titles()['phone-mate'] === 'Lock In was deleted', 'a deleted group is one push to each of the others', titles());
  ok(calls.some(c => c.url === 'https://db.test/storage/v1/object/avatars' && c.body.prefixes.join() === 'g/1/a.jpg')
    && calls.some(c => c.url.endsWith('rpc/gone_files_done') && c.body.p_ids.sort().join() === '1,2'), '  and its files go from both stores, and are crossed off', { r, calls: calls.map(c => c.url) });
  given = false;
  r = await run({ kind: 'group_ended', record: { group_id: 1, name: 'Lock In', by: 'owner', people: [] } });
  ok(!pushes().length && r.body.files.removed === 2, '  with nobody else in it, only the files', r);

  // ---- names (schema v76): who was named is the database's word, and one push each
  let names: () => [number, unknown] = () => [200, []];
  let asked: any[] = [], blocks: { by_user: string }[] = [];
  const nameDb = (p: string, b: any): [number, unknown] => {
    const k = p.split('?')[0];
    if (k === 'rpc/take_mentions') { asked.push(b); return names(); }
    if (k === 'blocks') return [200, blocks];
    if (k === 'groups') return [200, [{ name: 'Lock In' }]];
    if (k === 'profiles') return [200, [{ username: 'sam', display_name: 'Sam' }]];
    if (k === 'posts') return [200, [{ user_id: 'poster', group_id: 1 }]];
    if (k === 'comments') return [200, [{ user_id: 'asker' }]];
    if (k === 'group_members') return [200, /user_id=eq\.(\w+)/.test(p) ? [{ user_id: RegExp.$1, muted: false }] : [{ user_id: 'poster' }, { user_id: 'mate' }, { user_id: 'foe' }]];
    if (k === 'rpc/share_push_token') return [200, [shared]];
    if (k === 'push_subscriptions') return [200, phones(p)];
    return [200, []];
  };
  db = nameDb;
  const urls = () => Object.fromEntries(calls.filter(c => c.url.startsWith('https://api.push')).map(c => [c.url.split('/').at(-1), JSON.stringify(c.body)]));
  // 'quiet' muted the group: the database gives them back only because they were named themselves.
  names = () => [200, [{ user_id: 'mate', fresh: true }, { user_id: 'quiet', fresh: true }]];
  blocks = [{ by_user: 'foe' }];
  await run({ kind: 'message', record: { id: 40, group_id: 1, user_id: 'sam', body: '@mate @quiet' } });
  ok(titles()['phone-mate'] === 'Sam mentioned you' && titles()['phone-quiet'] === 'Sam mentioned you', 'a name in a chat is a mention, a muted group or not', titles());
  ok(pushes().filter(p => p.to === 'phone-mate').length === 1 && 'phone-poster' in titles() && titles()['phone-poster'] !== 'Sam mentioned you', '  in place of the ordinary one, which everybody else still gets', pushes());
  ok(!('phone-foe' in titles()), '  and nobody who blocked them hears at all', titles());
  ok(/\?m=40#chat-g:1/.test(urls()['phone-mate']) && asked.at(-1).p_what === 'message' && asked.at(-1).p_id === 40, '  a tap goes to that very message', urls());
  blocks = [];
  names = () => [200, [{ user_id: 'poster', fresh: true }]];
  await run({ kind: 'comment', record: { id: 50, post_id: 9, user_id: 'sam', body: '@poster' } });
  ok(pushes().length === 1 && titles()['phone-poster'] === 'Sam mentioned you' && /#comment-50/.test(urls()['phone-poster']), 'named under your own post is one push, not two, and it opens the comment', pushes());
  names = () => [200, [{ user_id: 'poster', fresh: false }, { user_id: 'mate', fresh: true }]];
  await run({ kind: 'comment_edited', record: { id: 50, post_id: 9, user_id: 'sam', body: '@poster @mate' } });
  ok(pushes().map(p => p.to).join() === 'phone-mate', 'an edit is only for whoever is newly named', pushes());
  names = () => [200, [{ user_id: 'mate', fresh: false }]];
  await run({ kind: 'message_edited', record: { id: 40, group_id: 1, user_id: 'sam', body: '@mate!' } });
  ok(!pushes().length, '  and one that names nobody new is for nobody', pushes());
  names = () => [404, { code: 'PGRST202', message: 'no such function' }];
  await run({ kind: 'comment', record: { id: 51, post_id: 9, user_id: 'sam', body: '@poster' } });
  ok(pushes().length === 1 && titles()['phone-poster'] !== 'Sam mentioned you', 'if the names cannot be read, the ordinary one still goes', pushes());
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\nPASS: ${n} checks, the functions that push, run as deployed`);
