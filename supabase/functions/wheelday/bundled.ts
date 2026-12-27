// GENERATED — do not edit. Built from ../notify/rest.ts, ../notify/push.ts, ../media/r2.ts, ../media/gone.ts, message.ts, due.ts, sweep.ts, health.ts, index.ts by test/bundle.mjs.
// This is the same function in one file, for pasting into the Supabase dashboard when
// the CLI is not to hand. Deploying either one gives the same behaviour.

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

// Web Push: VAPID auth (RFC 8292) + aes128gcm payload encryption (RFC 8291/8188).
// Web Crypto only, so this runs unchanged on Deno and Node.

const enc = new TextEncoder();
const subtle = crypto.subtle;

export const b64u = (b: ArrayBuffer | Uint8Array): string => {
  const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = '';
  for (const byte of bytes) s += String.fromCharCode(byte);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const unb64u = (s: string): Uint8Array => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
  return Uint8Array.from(b, c => c.charCodeAt(0));
};

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

// HKDF-SHA256 (extract + expand in one call).
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8);
  return new Uint8Array(bits);
}

// The VAPID keypair is ECDSA; the JWK needs x and y, which we split off the public key.
async function vapidKey(publicKey: string, privateKey: string) {
  const raw = unb64u(publicKey);                       // 0x04 || X(32) || Y(32)
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error('VAPID public key must be a 65-byte uncompressed P-256 point');
  return subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', ext: true,
    x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33, 65)), d: privateKey,
  }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

/** Signed `Authorization: vapid ...` header value for one push endpoint. */
export async function vapidHeader(endpoint: string, publicKey: string, privateKey: string, subject: string) {
  const { origin } = new URL(endpoint);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({
    aud: origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject,
  })));
  const signed = `${head}.${body}`;
  const key = await vapidKey(publicKey, privateKey);
  // Web Crypto returns the raw r||s ECDSA signature, which is exactly what JWS wants.
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(signed));
  return `vapid t=${signed}.${b64u(sig)}, k=${publicKey}`;
}

/** Encrypt a payload for one subscription. Returns the aes128gcm body. */
export async function encrypt(plaintext: string, p256dh: string, auth: string, salt?: Uint8Array) {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  salt ??= crypto.getRandomValues(new Uint8Array(16));

  // Fresh sender keypair per message, per RFC 8291.
  const as = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await subtle.exportKey('raw', as.publicKey));

  const shared = new Uint8Array(await subtle.deriveBits(
    { name: 'ECDH', public: await subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []) },
    as.privateKey, 256,
  ));

  const ikm = await hkdf(authSecret, shared, cat(enc.encode('WebPush: info'), new Uint8Array([0]), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const key = await subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // 0x02 marks the last record; there is only ever one record here.
  const padded = cat(enc.encode(plaintext), new Uint8Array([2]));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, padded));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return cat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}

export type Subscription = { endpoint: string; p256dh: string; auth: string };

// ---- the native app
// The App Store and Play Store app cannot use Web Push: its token comes from Apple (APNs)
// or Google (FCM) and is stored in the same table, with an endpoint of `apns:<token>` or
// `fcm:<token>`. Everything else about a notification is the same payload the web one
// gets, so both callers (notify and wheelday) go on calling send() and nothing else.
//
// The keys are read here rather than passed in, so neither caller has to change:
//   APNS_KEY (the .p8 file's contents), APNS_KEY_ID, APNS_TEAM_ID, APNS_TOPIC (bundle id)
//   FCM_SERVICE_ACCOUNT (the service account JSON from Firebase)
const env = (k: string): string | undefined =>
  (globalThis as any).Deno?.env.get(k) ?? (globalThis as any).process?.env?.[k];

const pemBody = (pem: string) => unb64u(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_'));

/** A signed JWT. ES256 (APNs) comes back from Web Crypto as raw r||s, which is what JWS wants. */
export async function jwt(header: object, claims: object, pem: string, alg: 'ES256' | 'RS256') {
  const signed = `${b64u(enc.encode(JSON.stringify(header)))}.${b64u(enc.encode(JSON.stringify(claims)))}`;
  const algo = alg === 'ES256' ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const key = await subtle.importKey('pkcs8', pemBody(pem), algo, false, ['sign']);
  const sig = await subtle.sign(alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : 'RSASSA-PKCS1-v1_5', key, enc.encode(signed));
  return `${signed}.${b64u(sig)}`;
}

// Google's access token lasts an hour. Kept for 50 minutes rather than fetched per message.
const held: Record<string, { v: string; at: number }> = {};
const reuse = async (k: string, make: () => Promise<string>) => {
  if (held[k] && Date.now() - held[k].at < 50 * 60e3) return held[k].v;
  held[k] = { v: await make(), at: Date.now() };
  return held[k].v;
};

// Apple's own token: one for every instance of every function, not one each. A cold start
// that minted its own was a "token update" to Apple, and enough of those in 20 minutes is
// refused with 429 TooManyProviderTokenUpdates. The caller says where the shared one is
// kept (share_push_token, schema v73): it is offered a fresh one and hands back the one
// everybody is using. If it cannot be asked, this instance's own does, as before.
type Shared = { token: string; made_at: string };
type Sharer = (token: string, kid: string) => Promise<Shared[] | Shared | null>;
let sharer: Sharer | null = null;
export const shareApnsToken = (fn: Sharer) => { sharer = fn; };
export const APNS_TOKEN_MS = 45 * 60e3;      // the same age share_push_token replaces one at
let apns: { v: string; at: number } | null = null, apnsAsk: Promise<string> | null = null;
const apnsToken = (key: string, kid: string, iss: string) => {
  if (apns && Date.now() - apns.at < APNS_TOKEN_MS) return Promise.resolve(apns.v);
  // One question at a time: a blast to twenty phones asks for this twenty times at once.
  return apnsAsk ??= (async () => {
    const mine = await jwt({ alg: 'ES256', kid }, { iss, iat: Math.floor(Date.now() / 1000) }, key, 'ES256');
    let got: Shared | null = null;
    if (sharer) {
      try { const r = await sharer(mine, kid); got = Array.isArray(r) ? r[0] ?? null : r; }
      catch (e) { console.error('push: no shared Apple token, using this instance\'s own', String(e).slice(0, 200)); }
    }
    apns = got?.token ? { v: got.token, at: Date.parse(got.made_at) || Date.now() } : { v: mine, at: Date.now() };
    return apns.v;
  })().finally(() => { apnsAsk = null; });
};

type Note = { title?: string; body?: string; url?: string; tag?: string };

/** What Apple is sent. The address rides alongside aps, where the app reads it on a tap. */
export const apnsBody = (n: Note) => JSON.stringify({
  aps: { alert: { title: n.title ?? 'Quota', body: n.body ?? '' }, sound: 'default', ...(n.tag ? { 'thread-id': n.tag } : {}) },
  url: n.url ?? '',
});
/** What Google is sent. Data values must be strings. */
export const fcmBody = (token: string, n: Note) => JSON.stringify({
  message: { token, notification: { title: n.title ?? 'Quota', body: n.body ?? '' }, data: { url: n.url ?? '' },
    android: n.tag ? { notification: { tag: n.tag } } : undefined },
});

// One request to Apple, for a notification or a Live Activity alike: the provider token, the
// production host first and the sandbox only when production does not know the token, and
// 410 for a token neither knows, so the caller prunes it.
async function apnsPost(token: string, o: { type: 'alert' | 'liveactivity'; topic: string; body: string; collapse?: string }): Promise<number> {
  const key = env('APNS_KEY'), kid = env('APNS_KEY_ID'), iss = env('APNS_TEAM_ID');
  if (!key || !kid || !iss) throw new Error('APNs is not set up: APNS_KEY, APNS_KEY_ID and APNS_TEAM_ID are missing');
  const auth = await apnsToken(key, kid, iss);
  const post = (host: string) => fetch(`https://${host}/3/device/${token}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${auth}`, 'apns-topic': o.topic,
      'apns-push-type': o.type, 'apns-priority': '10',
      ...(o.collapse ? { 'apns-collapse-id': o.collapse.slice(0, 64) } : {}),
    },
    body: o.body,
  });
  // A build run from Xcode gets a token from Apple's sandbox, and one from TestFlight or the
  // App Store gets a production one. Nothing on the token says which, so production is tried
  // first and the sandbox only when production does not know the token.
  let res = await post('api.push.apple.com');
  let why = res.ok ? '' : (await res.json().catch(() => ({}))).reason ?? '';
  if (res.status === 400 && why === 'BadDeviceToken') {
    res = await post('api.sandbox.push.apple.com');
    why = res.ok ? '' : (await res.json().catch(() => ({}))).reason ?? '';
    if (res.status === 400 && why === 'BadDeviceToken') return 410;   // neither knows it: prune
  }
  // Which of Apple's several 429s it was: the token changed too often, or too much sent to
  // one phone. Only ever Apple's word for it, never the provider token or the phone's.
  if (res.status === 429) console.error('push: Apple said 429', o.type, why || 'no reason given');
  return res.status === 410 || why === 'Unregistered' ? 410 : res.status;
}

const appTopic = () => env('APNS_TOPIC') ?? 'app.hitquota.quota';

const sendApns = (token: string, n: Note) =>
  apnsPost(token, { type: 'alert', topic: appTopic(), body: apnsBody(n), collapse: n.tag });

/** Update or end a Live Activity: its own push type, and its own topic off the app's. */
export const sendLiveActivity = (token: string, body: string) =>
  apnsPost(token, { type: 'liveactivity', topic: `${appTopic()}.push-type.liveactivity`, body });

async function sendFcm(token: string, n: Note): Promise<number> {
  const raw = env('FCM_SERVICE_ACCOUNT');
  if (!raw) throw new Error('FCM is not set up: FCM_SERVICE_ACCOUNT is missing');
  const sa = JSON.parse(raw);
  const access = await reuse('fcm', async () => {
    const now = Math.floor(Date.now() / 1000);
    const assertion = await jwt({ alg: 'RS256', typ: 'JWT' }, {
      iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    }, sa.private_key, 'RS256');
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${assertion}`,
    });
    if (!r.ok) throw new Error(`FCM sign-in refused: ${r.status} ${await r.text()}`);
    return (await r.json()).access_token;
  });
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method: 'POST', headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
    body: fcmBody(token, n),
  });
  return res.status === 404 ? 410 : res.status;   // UNREGISTERED: the app is gone from that phone
}

/** Send one notification. Returns the HTTP status so callers can prune dead endpoints. */
export async function send(sub: Subscription, payload: string, opts: {
  publicKey: string; privateKey: string; subject: string; ttl?: number;
}): Promise<number> {
  const native = /^(apns|fcm):(.+)$/.exec(sub.endpoint);
  if (native) {
    const n: Note = JSON.parse(payload);
    return native[1] === 'apns' ? sendApns(native[2], n) : sendFcm(native[2], n);
  }
  const body = await encrypt(payload, sub.p256dh, sub.auth);
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(sub.endpoint, opts.publicKey, opts.privateKey, opts.subject),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(opts.ttl ?? 86400),
    },
    body,
  });
  return res.status;
}

// Whether the secret a caller sent is the one this function was given. Every byte is
// looked at whatever the first difference, so how long it takes says nothing about it.
export function sameSecret(given: string | null, want: string | undefined): boolean {
  if (!want || given == null) return false;
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(want);
  let d = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) d |= (a[i] ?? 0) ^ b[i];
  return d === 0;
}

// Talking to Cloudflare R2 through its S3 API. aws4fetch rather than the AWS SDK: it is a
// few kilobytes of SigV4 and nothing else, which is all a signed URL needs.
//
// Needs R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET as function
// secrets. Nothing here ever prints them.
import { AwsClient } from 'npm:aws4fetch@1.0.20';

const r2env = (k: string) => (typeof Deno !== 'undefined' ? Deno.env.get(k) : undefined) ?? '';

let client: AwsClient | null = null;
const r2 = () => client ??= new AwsClient({
  accessKeyId: r2env('R2_ACCESS_KEY_ID'), secretAccessKey: r2env('R2_SECRET_ACCESS_KEY'),
  service: 's3', region: 'auto',
});
// Path-style, so every object is under /<bucket>/ on one host — which is also what lets
// the app's service worker know an R2 file by its path whatever the signature on it.
export const objectUrl = (key: string) =>
  `https://${r2env('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com/${r2env('R2_BUCKET')}/${key.split('/').map(encodeURIComponent).join('/')}`;

const stamp = (d: Date) => d.toISOString().replace(/[:-]|\.\d{3}/g, '');

// A URL that does one thing to one object until it runs out. Every header given here is
// signed, so whoever uses the URL has to send exactly these values.
export async function presign(method: 'GET' | 'PUT', key: string, seconds: number,
  headers: Record<string, string> = {}, signedAt?: Date): Promise<string> {
  const url = `${objectUrl(key)}?X-Amz-Expires=${seconds}`;
  const signed = await r2().sign(url, {
    method, headers,
    aws: { signQuery: true, allHeaders: true, ...(signedAt ? { datetime: stamp(signedAt) } : {}) },
  });
  return signed.url;
}

// Deleting something already gone is a success in S3, which is what a retry wants.
export async function removeObject(key: string): Promise<boolean> {
  const res = await r2().fetch(objectUrl(key), { method: 'DELETE' });
  await res.body?.cancel();
  return res.ok || res.status === 404;
}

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

// What a spin-day reminder says. Kept apart from index.ts so it can be run and checked
// without a Deno runtime or any of the secrets.
export type Due = { user_id: string; wheel_name: string; group_name: string };

/**
 * What the end of somebody's day says. The line is what is left, worked out by the
 * database — "40 pushups", or "40 pushups, 20 situps" when two quotas are short.
 *
 * It says the number and it says there is still time, and it does not say anything about
 * a streak: somebody who is about to lose one knows, and somebody who is not would be
 * being nagged about nothing.
 */
export const END_OF_DAY_TITLE = '🌙 Not done yet';
export function endOfDayFor(line: string): string {
  const what = (line ?? '').trim();
  return what ? `${what} to go. Still time tonight 💪` : "Your day's not done yet. Still time tonight 💪";
}

export const SPIN_TITLE = "🎡 It's spin day!";
// One notification per person, however many wheels came due at once: three separate
// buzzes for the same trip to the app is how notifications get turned off.
export function remindersFor(due: Due[]): Map<string, string> {
  const byUser = new Map<string, Due[]>();
  for (const d of due) byUser.set(d.user_id, [...(byUser.get(d.user_id) ?? []), d]);
  const out = new Map<string, string>();
  for (const [uid, rows] of byUser) {
    const names = [...new Set(rows.map(r => r.wheel_name))];
    const groups = [...new Set(rows.map(r => r.group_name))];
    const what = names.length === 1 ? names[0]
      : names.length === 2 ? `${names[0]} and ${names[1]}`
      : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    const where = groups.length === 1 ? groups[0] : `${groups.length} groups`;
    out.set(uid, `Spin ${what} in ${where} before you post. What will you get? 🎲`);
  }
  return out;
}


// ---- the day's one notification
// What notices_due_now() hands back, per person per kind.
export type Notice = {
  user_id: string;
  kind: 'open' | 'lastcall' | 'lapsed' | 'challenge' | 'period' | 'awards' | 'beat';
  hours: number;
  group_name: string;              // the group, or for a challenge the wheel
  others: number;                  // other people in that group who have posted today
  mates: number;                   // how many other people are in it at all
  line: string;                    // what is still owed today: "40 pushups, 20 situps"
  done: number;                    // challenge days done
  needs: number;                   // challenge days required
  unit?: string;                   // 'month' or 'year', for a period reminder (schema v60)
  days_left?: number;              // and how many days of it are left, today included
  since_days?: number | null;      // for a lapsed one, days since their last post (schema v63)
  streak?: number | null;          // for the night one, their current day streak (schema v71)
  // The month's awards (schema v64, day_notices_now): the month they are for, and for 'beat'
  // who leads Most in one video, with what, and how many groups the person has awards in.
  award_month?: string | null;     // its first day, '2026-10-01'
  award_leaders?: string[] | null;
  award_amount?: number | null;
  award_metric?: string | null;
  award_groups?: number | null;
};

const hrs = (n: number) => `${n} ${n === 1 ? 'hour' : 'hours'}`;
export type Lines = { title: string; body: string };

/**
 * Which of a few wordings somebody gets today. A function of who, which day and what kind,
 * so a second run the same day says the same thing, and because the day is added rather than
 * hashed, tomorrow is always the next one along: never the same twice in a row.
 * `day` is days since 1970 (UTC), the date the hourly run happens on.
 */
export const today = (now = Date.now()) => Math.floor(now / 86400000);
export function pick<T>(list: T[], user: string, day: number, kind: string): T {
  let h = 0;
  for (const c of `${user}:${kind}`) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return list[(h + day) % list.length];
}

/**
 * The window opening. What today's goal is and who is waiting; without those it says how
 * long there is, because "post today" is not news and "four hours" is.
 */
export function windowFor(n: Notice, day = today()): Lines {
  const title = '☀️ New day, fresh streak';
  const line = (n.line ?? '').trim(), g = n.group_name;
  if (!line || !g) {
    const h = Math.max(1, Math.round(n.hours));
    return { title, body: `${hrs(h)} to post today. ${g ? `${g} is waiting on you 🔥` : "You've got this 💪"}` };
  }
  return { title, body: pick([
    `Today's goal: ${line}. ${g} is waiting on you 🔥`,
    `🔥 Streak day. ${line} and you're on the board.`,
    `💪 Small rep, big streak. Knock out ${line} before lunch?`,
    `👀 ${g} is already warming up. Your move.`,
  ], n.user_id, day, n.kind) };
}

/**
 * The night one, around 9 PM where the person is (schema v71). It is about your own streak:
 * that is the number you are keeping, and saying so is the nudge. Never "don't be the one
 * who breaks the streak": one person's missed day is not the group's failure, and a
 * reminder is not the place to hang it on anybody.
 *
 * The pool is every line that is true for them tonight, built from their own numbers; pick()
 * chooses one, so tonight's is not last night's. A line that needs a number the database
 * did not send (the streak, from schema v71; what is left; the crew) is left out rather
 * than printed with a blank in it.
 */
export function lastCallFor(n: Notice, day = today()): Lines {
  const raw = n.streak;
  const streak = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  const owed = (n.line ?? '').trim(), g = (n.group_name ?? '').trim();
  const h = Number.isFinite(n.hours) ? Math.round(n.hours) : 0;
  const days = (x: number) => `${x} ${x === 1 ? 'day' : 'days'}`;
  const pool: Lines[] = [];
  if (streak === 0) pool.push({ title: 'Day one starts tonight 🌱', body: 'Plant the flag. One post and you officially have a streak.' });
  if (streak !== null && streak >= 1 && streak <= 6) {
    pool.push({ title: `Day ${streak + 1} is knocking 🚪`, body: `${days(streak)} in. Don't leave it standing out in the hallway 😅` });
  }
  if (streak !== null && streak >= 7) {
    pool.push({ title: `${days(streak)}. Don't you dare 😤`, body: `${days(streak)} of showing up. Tonight keeps the streak breathing 🔥` });
  }
  if (streak !== null && streak >= 30) {
    pool.push({ title: `${days(streak)} and counting 👑`, body: "You're basically a legend now. Legends post before bed." });
  }
  if (g && n.others > 0 && n.mates > 0) {
    pool.push({ title: `${g} is moving 👀`, body: `${n.others} of ${n.mates} already posted. Don't be the plot twist 🎬` });
  }
  if (owed) pool.push({ title: 'So close 🤏', body: `Just ${owed} left. Knock them out, then sleep like a champ 😴` });
  if (h >= 3) pool.push({ title: 'Still plenty of time ⏰', body: `${hrs(h)} left. Not an emergency yet. Let's keep it that way 😎` });
  if (streak !== null && streak >= 1) pool.push({ title: 'Your streak texted me 😬', body: 'It says it misses you. Post something, quick 💬' });
  if (!pool.length) return { title: '🌙 Not done yet', body: "Still time to post tonight. You've got this 💪" };
  return pick(pool, n.user_id, day, n.kind);
}

/**
 * A challenge whose cycle shuts tonight, with days still owed on it. It takes the evening
 * instead of last call rather than as well as it: two messages in an evening is how an app
 * gets muted.
 */
export function challengeFor(n: Notice): Lines {
  const h = Math.max(1, Math.round(n.hours));
  const short = Math.max(0, (n.needs ?? 0) - (n.done ?? 0));
  const name = n.group_name || 'your challenge';
  const Name = name[0].toUpperCase() + name.slice(1);
  const got = n.needs > 0 ? `${n.done} of ${n.needs} days done. ` : '';
  return { title: '🏁 Final stretch!', body: short === 1 && n.done > 0
    ? `${got}One more post tonight and ${name} is yours 🔥 ${hrs(h)} left.`
    : `${got}${Name} ends tonight 🔥 ${hrs(h)} left.` };
}

/**
 * A month's or a year's total that is still short in its last three days (schema v60). The
 * only thing those groups are ever told: what is left and how long there is.
 */
export function periodFor(n: Notice): Lines {
  const unit = n.unit || 'month', left = Math.max(1, Math.round(n.days_left ?? 1));
  const owed = (n.line ?? '').trim();
  const what = owed ? `${owed} to go${n.group_name ? ` in ${n.group_name}` : ''}.` : `${n.group_name || 'Your group'} isn't in yet.`;
  return { title: left === 1 ? `📅 Last day of the ${unit}` : `📅 ${left} days left this ${unit}`,
           body: `${what} Finish the ${unit} strong 🏁` };
}

/**
 * For somebody who has not posted in three days or more. It replaces the window one rather
 * than arriving beside it. It says how long it has really been (since_days, schema v63);
 * without the number it does not guess one. From a week on it is a fresh start, with no
 * guilt in it: the crew is the reason to come back, not a debt.
 */
export function lapsedFor(n: Notice, day = today()): Lines {
  const d = Number.isFinite(n.since_days as number) ? Math.round(n.since_days as number) : null;
  const crew = n.group_name || 'Your crew';
  if (d !== null && d >= 7) {
    return { title: '🌱 Fresh start today?', body: pick([
      `It's been ${d} days. No guilt, just one small post to get rolling. ${crew} is cheering for you 🙌`,
      `🙌 ${crew} would love to see you back. One post is all it takes.`,
    ], n.user_id, day, 'lapsed7') };
  }
  const since = d !== null && d >= 3 ? `${d} days since your last post.` : "It's been a few days.";
  const back = `${since} One quick rep and you're back 💪`;
  if (!n.group_name) return { title: '👋 Your crew misses you', body: back };
  const spot = `🌱 Your spot in ${n.group_name} is still yours. Jump back in with one post.`;
  return { title: `👋 ${n.group_name} misses you`, body: pick(
    n.others > 0 ? [back, spot, '💬 Your crew posted today. Come see what you missed 👀'] : [back, spot],
    n.user_id, day, n.kind) };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthOf = (d?: string | null) => MONTHS[+(d ?? '').slice(5, 7) - 1] ?? '';
// "Sam's", "Mornings'".
const whose = (s: string) => /s$/i.test(s) ? `${s}'` : `${s}'s`;
const listOf = (xs: string[]) => xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;

/**
 * The 1st, in the morning: last month's awards are in. It does not say who won: that is what
 * opening the app is for, and a lock screen that gave it away would be the whole of it.
 */
export function awardsFor(n: Notice): Lines {
  const month = monthOf(n.award_month), more = Math.max(0, (n.award_groups ?? 1) - 1);
  const title = month ? `🏆 ${month} awards are in!` : '🏆 Your awards are in!';
  const tail = 'Did you take one home? 👀';
  if (!n.group_name) return { title, body: `Your group's awards just dropped. ${tail}` };
  return { title, body: more
    ? `Your awards just dropped, from ${n.group_name} and ${more} more ${more === 1 ? 'group' : 'groups'}. ${tail}`
    : `${whose(n.group_name)} awards just dropped. ${tail}` };
}

/**
 * Three days left in the month, to everybody but whoever leads Most in one video: their name
 * and their number, which is the thing to beat.
 */
export function beatFor(n: Notice): Lines {
  const who = (n.award_leaders ?? []).filter(Boolean);
  if (!who.length || !(n.award_amount! > 0)) {
    return { title: '🥇 Most in one video', body: '3 days left to take Most in one video. Think you can? 😏' };
  }
  const names = listOf(who);
  return { title: who.length === 1 ? `🥇 ${whose(names)} on top` : `🥇 ${names} are on top`,
           body: `3 days left to beat ${whose(names)} ${n.award_amount} ${n.award_metric ?? ''}`.trimEnd() + ' for Most in one video. Think you can? 😏' };
}

// The tag per kind. The tag is what makes today's replace yesterday's rather than stacking
// up on the lock screen, and it is the iOS thread: the titles changing does not touch it.
export const NOTICE_META: Record<Notice['kind'], { tag: string }> = {
  open: { tag: 'day-open' },
  lastcall: { tag: 'day-last' },
  lapsed: { tag: 'day-open' },     // the one it stands in for
  challenge: { tag: 'day-last' },  // likewise: it takes last call's place
  period: { tag: 'day-open' },     // it stands in for the window that day
  awards: { tag: 'day-open' },     // and so do both of these
  beat: { tag: 'day-open' },
};

export function noticeFor(n: Notice, day = today()): Lines {
  return n.kind === 'open' ? windowFor(n, day)
    : n.kind === 'challenge' ? challengeFor(n)
    : n.kind === 'lastcall' ? lastCallFor(n, day)
    : n.kind === 'period' ? periodFor(n)
    : n.kind === 'awards' ? awardsFor(n)
    : n.kind === 'beat' ? beatFor(n)
    : lapsedFor(n, day);
}

// The two questions the hourly run asks the database. Each claims what it returns, so an
// answer that is not used is a reminder nobody ever gets: that is what happened when one
// failing took the function down after the other had already answered. So each is asked on
// its own, and one failing never costs the other's.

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

// Clearing out yesterday's stories.
//
// This was two deletes in a pg_cron job. Supabase now refuses direct deletion from
// storage.objects, and because pg_cron runs a job body as a single transaction the second
// statement's error rolled back the first — so nothing expired at all. It was failing 24
// times out of 24 runs, with ten stories still sitting there when it was found, and
// nothing anywhere said so.
//
// Deleting a file is the storage API's job, so it belongs in the function that already
// runs on this beat and already holds the service key.
//
// Kept apart from index.ts, like message.ts and push.ts, so it can be run and checked
// without a Deno runtime or any of the secrets.

// media_store says which place holds the file: 'r2', or the stories bucket otherwise.
export type StoryRow = { id: number; media_path: string | null; media_store?: string | null };

export type SweepDeps = {
  // Expired rows, oldest first, at most `limit` of them.
  list: (cutoff: string, limit: number) => Promise<StoryRow[]>;
  // Remove these files from the stories bucket. Resolves false if the bucket said no.
  removeFiles: (paths: string[]) => Promise<boolean>;
  // The same for files on R2 (schema v50).
  removeR2: (paths: string[]) => Promise<boolean>;
  // Drop these rows.
  removeRows: (ids: number[]) => Promise<void>;
  now?: () => number;
};

export const STORY_HOURS = 24;
export const SWEEP_MAX = 100;            // an hourly job has no business clearing a year at once

/**
 * Files first, then rows.
 *
 * The row is the only thing that knows where the file is, so deleting it first would
 * strand the file with nothing left pointing at it — which is the one outcome worse than
 * leaving both alone. If the bucket refuses, nothing is deleted and the whole lot comes
 * round again next hour.
 *
 * A text story has no file, so it is only ever a row. A sweep of nothing but text stories
 * must still delete them, and must not call the storage API to do it.
 */
export async function sweepStories(d: SweepDeps) {
  const now = d.now ? d.now() : Date.now();
  const cutoff = new Date(now - STORY_HOURS * 3600e3).toISOString();
  const old = await d.list(cutoff, SWEEP_MAX);
  if (!old.length) return { rows: 0, files: 0, held: false };

  const paths = old.map(s => s.media_path).filter((p): p is string => !!p);
  const onR2 = new Set(old.filter(s => s.media_store === 'r2' && s.media_path).map(s => s.media_path));
  const r2 = paths.filter(p => onR2.has(p)), bucket = paths.filter(p => !onR2.has(p));
  if ((bucket.length && !(await d.removeFiles(bucket))) || (r2.length && !(await d.removeR2(r2)))) {
    // Held rather than half-done: the rows stay, so next hour finds the same files again.
    return { rows: 0, files: 0, held: true };
  }
  await d.removeRows(old.map(s => s.id));
  return { rows: old.length, files: paths.length, held: false };
}

// Telling somebody when the machinery itself has stopped.
//
// stories-expire failed 24 times out of 24 runs and nothing said so. That is the whole
// problem with work that happens on a timer: when it stops, nothing happens — which looks
// exactly like nothing needing to happen. No error in the app, nothing in the logs anybody
// reads, no user complaint, because the thing that broke is the thing nobody watches.
//
// So the hourly function that is already running checks whether any of its siblings have
// been failing, and if so pushes once to whoever owns the project. Once a day, not once an
// hour: an alarm that goes off every hour is an alarm that gets silenced.
//
// Kept apart from index.ts, like message.ts and sweep.ts, so it can be run and checked
// without a Deno runtime or any of the secrets.

export type CronFail = { jobname: string; failures: number; last_message: string | null };

// A cron job that runs every ten minutes will rack up a lot of failures, and one that runs
// daily may only have the one. Both matter, so the count is reported rather than used as a
// threshold — anything that failed at all in the last day is worth knowing about.
export function cronAlertBody(rows: CronFail[]): string {
  const real = rows.filter(r => r.failures > 0);
  if (!real.length) return '';
  const worst = real[0];
  const why = (worst.last_message ?? '').split('\n')[0].trim().slice(0, 90);
  const head = real.length === 1
    ? `${worst.jobname} has failed ${worst.failures} ${worst.failures === 1 ? 'time' : 'times'} in the last day.`
    : `${real.length} scheduled jobs are failing — worst is ${worst.jobname}, ${worst.failures} times.`;
  return why ? `${head} ${why}` : head;
}

// Nothing is sent when nothing is wrong, which is the only way the one that does arrive
// means anything.
export const cronAlertDue = (rows: CronFail[]) => rows.some(r => r.failures > 0);

// Tell people it is wheel spin day.
//
// Everything else the app pushes happens because someone did something. This one has to
// happen at a time, and "morning" is a different moment for each person, so pg_cron calls
// this once an hour and public.wheel_due_now() works out whose morning it is. That
// function also claims each reminder as it returns it, so an overlapping run or a retried
// call cannot wake the same person twice for the same spin.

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
