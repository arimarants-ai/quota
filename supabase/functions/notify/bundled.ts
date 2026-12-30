// GENERATED — do not edit. Built from rest.ts, push.ts, ../media/r2.ts, ../media/gone.ts, message.ts, index.ts by test/bundle.mjs.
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

// Pure notification-text logic, kept out of index.ts so it can be tested without Deno.
// `exact` is there when the goal is not a whole number, and is the goal; `target` is then it
// rounded up, for apps from before decimals (schema v75).
export type Quota = { metric: string; target: number; exact?: number };
const goalOf = (q: Quota) => q.exact ?? q.target;
const tidy = (n: number) => Math.round(n * 100) / 100;
export type Post = { metric: string; amount: number };

/**
 * How often a group's goal is (schema v60). A month's or a year's quota is a total, so the
 * posts that count towards it are the whole stretch's, not the day's. A week's is still a
 * day's quota, done on some days of the week, so a post is measured against its day.
 */
export type Schedule = 'daily' | 'days' | 'weekly' | 'monthly' | 'yearly';
export const isTotal = (s?: string | null) => s === 'monthly' || s === 'yearly';
/** The first day of the stretch `day` (YYYY-MM-DD) falls in, for the posts that add up. */
export function totalFrom(schedule: string | null | undefined, day: string): string {
  return schedule === 'monthly' ? `${day.slice(0, 7)}-01` : schedule === 'yearly' ? `${day.slice(0, 4)}-01-01` : day;
}

/** A push's two lines. The title is what the lock screen shows first, so it says who. */
export type Lines = { title: string; body: string };

/**
 * Text for a new post. `dayPosts` is everything the poster has logged in this
 * group today, including the post that just landed — or, for a group whose goal is a
 * month's or a year's total, everything this stretch. `challenge` is what the wheel
 * gave them, when the post was marked as done with it: "25 decline pushups"
 * rather than "25 pushups". `seed` picks the wording (the post's id), so the same
 * news does not read the same way every time. `nudge` is whether the reader still owes
 * something in this group: somebody who is done, or resting, gets the news and is not told
 * it is their turn.
 */
export function messageFor(name: string, metric: string, amount: number, quotas: Quota[], dayPosts: Post[], challenge?: string | null, where?: string | null, schedule?: string | null, seed = 0, nudge = true): Lines {
  const totals = new Map<string, number>();
  for (const p of dayPosts) totals.set(p.metric, tidy((totals.get(p.metric) ?? 0) + p.amount));

  const hit = (q: Quota, minus = 0) => tidy((totals.get(q.metric) ?? 0) - minus) >= goalOf(q);
  // Only the post that crosses the line announces the goal, so it fires once a day.
  const justFinished = quotas.length > 0
    && quotas.every(q => hit(q))
    && !quotas.every(q => hit(q, q.metric === metric ? amount : 0));

  const what = challenge ? `${amount} ${challenge} ${metric}` : `${amount} ${metric}`;
  const wheresit = where ? ` in ${where}` : '';
  if (justFinished) {
    const goal = schedule === 'monthly' ? "this month's goal" : schedule === 'yearly' ? "this year's goal" : "today's goal";
    return { title: `✅ ${name} hit the goal`, body: `${name} finished ${goal}${wheresit} 🎉${nudge ? ' You next?' : ''}` };
  }
  const bodies = [
    `${what}${wheresit}. Go watch it${nudge ? ', then post yours' : ''} 👀`,
    `🔥 ${name}'s in with ${what}.${nudge ? ' Your turn?' : ''}`,
    `📹 New proof from ${name}${wheresit}.`,
  ];
  return { title: `💪 ${name} just posted`, body: bodies[Math.abs(Math.trunc(seed)) % bodies.length] };
}

/**
 * Text for a flag: one person questioning whether a post met the challenge, and the group
 * deciding. Four different people want four different sentences out of the same two events,
 * so who is being told is an argument rather than something guessed from the row.
 *
 * `mine` is true when the post being questioned is the reader's own. Everyone else in the
 * group is being asked to vote; the person it is about is being told, and has no vote.
 */
export function flagFor(name: string, what: string, mine: boolean): Lines {
  return mine ? { title: `🚩 ${name} questioned your post`, body: 'The group is voting on it now. Tap to see.' }
              : { title: '🗳️ Your vote counts', body: `${name} questioned ${what}. Have your say.` };
}
// `cut` is how much of it an upheld flag took off, as "20 of 60 pushups", when that was not
// the whole post. The rest of the post still counts.
export function verdictFor(what: string, upheld: boolean, mine: boolean, cut?: string | null): Lines {
  if (upheld && cut) {
    return mine ? { title: `🔁 ${cut} removed`, body: `The group took ${cut} off. There's still time today to make it up 💪` }
                : { title: '🗳️ The votes are in', body: `The group removed ${cut}.` };
  }
  if (mine) {
    return upheld ? { title: '🔁 Redo needed', body: `The group says your ${what} needs a redo. There's still time today, you've got this 💪` }
                  : { title: '✅ Your post stands', body: `The group let your ${what} stand. Nice work 🙌` };
  }
  return { title: '🗳️ The votes are in', body: upheld ? `The group says ${what} needs a redo.` : `The group let ${what} stand.` };
}

/**
 * A message in a chat. `where` is the group's name when it is a group's chat, and nothing
 * when it is between two people. `replied` is when it answers something you said.
 *
 * Who, and what they did, but never the words: a notification is a reason to open the app,
 * and what somebody said is read there, in the conversation it belongs to.
 */
export function chatFor(name: string, where?: string | null, replied = false): Lines {
  if (replied) return { title: `↩️ ${name} replied to you`, body: where ? `Jump back into ${where}` : `${name} replied to your message` };
  return where ? { title: `💬 ${name} messaged ${where}`, body: 'Tap to read it' }
               : { title: `💬 Message from ${name}`, body: 'Tap to see what they said' };
}

/** Who did it, by the name they chose, falling back to the one they signed up with. */
export type Who = { username: string; display_name?: string | null };
export const who = (p: Who) => p.display_name || p.username;

/**
 * Text for everything that is not a post. Kept here with the rest so it can be read
 * beside what a post says, and tested without Deno or a database. Who, never the words
 * of a comment: those are read in the app, under the post they belong to.
 */
export function socialFor(kind: 'friend' | 'group' | 'comment' | 'reply' | 'like' | 'reaction' | 'story_like' | 'story_reaction' | 'comment_like' | 'message_reaction' | 'accepted_friend' | 'joined_group' | 'mention', name: string, extra?: string | null): Lines {
  const reacted = (on: string) => ({
    title: `${extra ? `${extra} ` : ''}${name} reacted`,
    body: `${name} reacted ${extra ?? ''} to your ${on}`.replace(/ {2,}/g, ' '),
  });
  switch (kind) {
    case 'friend': return { title: '👋 New friend request', body: `${name} wants to keep you accountable. Accept?` };
    case 'accepted_friend': return { title: `🤝 You and ${name} are friends`, body: `${name} accepted your request. Say hi!` };
    case 'group': return { title: "🎉 You're in!", body: `${name} added you to ${extra}. See what the crew's up to 👀` };
    case 'joined_group': return { title: `🙌 Welcome, ${name}!`, body: `${name} just joined ${extra}.` };
    case 'like': return { title: `❤️ ${name} liked your proof`, body: 'Nice work, keep it rolling 💪' };
    case 'reaction': return reacted('proof');
    case 'story_like': return { title: `❤️ ${name} liked your story`, body: 'Stories vanish in a day. Go see who else watched.' };
    case 'story_reaction': return reacted('story');
    case 'message_reaction': return reacted('message');
    case 'comment_like': return { title: `👍 ${name} liked your comment`, body: "Looks like you're funny 😄" };
    case 'mention': return { title: `${name} mentioned you`, body: extra ? `In ${extra}. Tap to see it` : 'Tap to see it' };
    case 'reply': return { title: `↩️ ${name} replied`, body: `${name} replied to your comment. Keep the convo going!` };
    default: return { title: `💬 ${name} commented`, body: `${name} commented on your proof. Tap to see what they said 👀` };
  }
}

/**
 * Asking to join a group (schema v74): to its owner, and to whoever they let in. A no is
 * never sent. And a group its owner deleted, to everybody who was in it.
 */
export function joinRequestFor(name: string, group: string): Lines {
  return { title: `🙋 ${name} wants to join`, body: `${name} asked to join ${group}. Accept or decline?` };
}
export function joinAcceptedFor(group: string): Lines {
  return { title: "🎉 You're in!", body: `You were accepted into ${group}. See what the crew's up to 👀` };
}
export function groupDeletedFor(name: string, group: string): Lines {
  return { title: `${group} was deleted`, body: `${name} deleted the group. Your badges are still yours.` };
}

/**
 * A forfeit. The group hears who owes and what, in the words the group chose; the person
 * who owed hears when somebody else marked it paid. Never money, so never an amount.
 */
export function forfeitFor(name: string, forfeit: string): Lines {
  return { title: `😬 ${name} owes the crew`, body: `Forfeit: ${forfeit}. Time to collect` };
}
export function forfeitPaidFor(name: string): Lines {
  return { title: "✅ You're square", body: `${name} marked your forfeit paid. Debt cleared 🙌` };
}

/**
 * Reports. What a reason is called when a person reads it: the database's own words are
 * for the database. Shared with the moderation function, so the push and the email and the
 * app never call the same thing two different names.
 */
export const REASON_LABEL: Record<string, string> = {
  spam: 'spam', harassment: 'harassment', hate: 'hate', sexual: 'sexual content',
  violence: 'violence', self_harm: 'self-harm', fake: 'fake proof', other: 'something else',
};
export const reasonLabel = (r: string | null | undefined) => REASON_LABEL[String(r ?? '')] ?? String(r ?? 'something').replace(/_/g, '-');

const IMAGE = /\.(jpe?g|png|webp|heic|heif|gif|avif)$/i;
/** What the reported thing is, in a word: a post is a video unless its file is a picture. */
export function thingWord(what: string | null | undefined, path?: string | null): string {
  if (what === 'post') return path && IMAGE.test(path) ? 'photo' : 'video';
  if (what === 'story' || what === 'comment' || what === 'message') return what;
  if (what === 'user') return 'profile';
  return 'post';
}

/** The moderators' push for a new report. Who, what, where and why, and nothing about who reported it. */
export function reportFor(name: string | null | undefined, thing: string, group: string | null | undefined, reason: string | null | undefined): string {
  const who = name ? `${name}'s` : 'A';
  const what = name ? thing : thing.toLowerCase();
  return `${who} ${what}${group ? ` in ${group}` : ''} was reported for ${reasonLabel(reason)}. Tap to review.`;
}

/** The thank-you the person who reported something hears, once it has been decided. */
export function reportDecidedFor(removed: boolean): Lines {
  return { title: '🙏 Thanks for reporting', body: removed ? 'We took it down.' : "We looked into it and it's staying up." };
}

// Fan out a push notification to a group when someone posts proof.
// Called by the posts_notify trigger in schema.sql (v4).

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const VAPID_PUBLIC = Deno.env.get('VAPID_PUBLIC_KEY')!;
const VAPID_PRIVATE = Deno.env.get('VAPID_PRIVATE_KEY')!;
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') ?? 'mailto:support@hitquota.app';
const HOOK_SECRET = Deno.env.get('HOOK_SECRET')!;
const SITE_URL = Deno.env.get('SITE_URL') ?? 'https://app.hitquota.app';

const rest = restWith(SUPABASE_URL, SERVICE_KEY);
// Apple counts how often a sender changes its provider token, and every cold start here used
// to mint one of its own. One is kept in the database and every instance uses it (v73).
shareApnsToken((token, kid) => rest('rpc/share_push_token', { method: 'POST', body: JSON.stringify({ p_kid: kid, p_token: token }) }));

Deno.serve(async (req) => {
  // The trigger is the only caller; a shared secret keeps the endpoint from being driven by anyone else.
  if (!sameSecret(req.headers.get('x-hook-secret'), HOOK_SECRET)) return new Response('forbidden', { status: 403 });

  // The trigger says what kind of thing happened rather than leaving it to be guessed
  // from the shape of the row: an invite carries a group_id too, and reading one as a post
  // would tell a whole group somebody had done nought pushups.
  const { kind = 'post', record } = await req.json();

  const blast = async (ids: string[], payload: string) => {
    if (!ids.length) return Response.json({ sent: 0, reason: 'nobody to notify' });
    const subs: (Subscription & { endpoint: string })[] =
      await rest(`push_subscriptions?user_id=in.(${ids.join(',')})&select=endpoint,p256dh,auth`);
    const results = await Promise.all(subs.map(async (s) => {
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
    return Response.json({
      sent: results.filter(r => r.status >= 200 && r.status < 300).length,
      pruned: dead.length,
      failed: results.filter(r => r.status && (r.status < 200 || r.status >= 300) && r.status !== 404 && r.status !== 410),
    });
  };

  // Muting is a decision one person makes about one group, so it is read per recipient
  // rather than off the group. A list of people is filtered in the query; a single
  // recipient is asked about here.
  //
  // What muting covers: everything the group generates. What it does not: a flag or a
  // verdict on your own post, because that decides whether your own day counted, and that
  // is a consequence rather than chatter.
  const hears = async (uid: string, gid: number | null | undefined) => {
    if (!gid) return true;
    const rows = await rest(`group_members?group_id=eq.${gid}&user_id=eq.${uid}&select=muted`);
    return !rows.length || !rows[0].muted;
  };

  // A notification is worth tapping only if it lands on the thing it is about: the post
  // for something about a post, and the comment itself for something about a comment.
  const atPost = (id: number) => `${SITE_URL}/#post-${id}`;
  const atComment = (id: number) => `${SITE_URL}/#comment-${id}`;
  // A like or a reaction, which the app takes on to the list of who. Beside the hash, as
  // below: an app from before the list still lands on the post or the comment.
  const atLikers = (hash: string) => `${SITE_URL}/?who=1${hash}`;
  // A line in a chat. Which one goes beside the hash: an app from before mentions reads only
  // the hash, exactly as it always was, and still opens the chat.
  const atMessage = (gid: number, id: number) => `${SITE_URL}/?m=${id}#chat-g:${gid}`;

  // Everybody a comment or a message names. The database works it out from the words and the
  // group (v76), so nothing the phone claims is taken for it. Whoever is new is told here;
  // everybody named is handed back, so the ordinary notification can leave them out.
  const mention = async (what: 'comment' | 'message', id: number, actor: string, url: string, group: string | null) => {
    if (!id) return new Set<string>();
    const rows = await rest('rpc/take_mentions', { method: 'POST', body: JSON.stringify({ p_what: what, p_id: id }) })
      .catch(e => { console.error('notify: take_mentions failed', String(e)); return []; }) as { user_id: string; fresh: boolean }[];
    const fresh = rows.filter(r => r.fresh).map(r => r.user_id);
    if (fresh.length) {
      const [from] = await rest(`profiles?id=eq.${actor}&select=username,display_name`);
      if (from) await blast(fresh, JSON.stringify({ ...socialFor('mention', who(from), group), url, tag: `mention-${what}-${id}` }));
    }
    return new Set(rows.map(r => r.user_id));
  };
  // Somebody who blocked whoever wrote this does not hear about it.
  const blockers = async (actor: string) => new Set<string>((await rest(`blocks?user_id=eq.${actor}&select=by_user`)
    .catch(() => []) as { by_user: string }[]).map(b => b.by_user));

  // Words that were changed: only somebody named now who was not before.
  if (kind === 'comment_edited' || kind === 'message_edited') {
    const { id, post_id, group_id: gid, user_id: actor } = record ?? {};
    if (!id || !actor) return new Response('ignored', { status: 200 });
    const [post] = post_id ? await rest(`posts?id=eq.${post_id}&removed_at=is.null&select=group_id`) : [];
    const where = post_id ? post?.group_id : gid;
    if (!where) return new Response('ignored', { status: 200 });
    const [group] = await rest(`groups?id=eq.${where}&select=name`);
    await mention(post_id ? 'comment' : 'message', id, actor, post_id ? atComment(id) : atMessage(where, id), group?.name ?? null);
    return new Response('ok', { status: 200 });
  }

  // A report. Only the people in `moderators` hear about it: whose it is, what it is, where,
  // and why, in words — never who reported it. The tap opens that report in the app.
  // The tag is the report's own, so two reports never replace each other on a lock screen.
  if (kind === 'report') {
    const { id, what, reason, user_id: owner, thing_id, media_path } = record ?? {};
    let gid: number | null = record?.group_id ?? null;
    // Where it was said, read off the thing itself when the report did not say.
    if (!gid && thing_id && (what === 'comment' || what === 'message')) {
      if (what === 'message') gid = (await rest(`messages?id=eq.${thing_id}&select=group_id`).catch(() => []))[0]?.group_id ?? null;
      else {
        const [c] = await rest(`comments?id=eq.${thing_id}&select=post_id`).catch(() => []);
        if (c) gid = (await rest(`posts?id=eq.${c.post_id}&select=group_id`).catch(() => []))[0]?.group_id ?? null;
      }
    }
    const [mods, [poster], group] = await Promise.all([
      rest('moderators?select=user_id') as Promise<{ user_id: string }[]>,
      owner ? rest(`profiles?id=eq.${owner}&select=username,display_name`).catch(() => []) : Promise.resolve([]),
      gid ? rest(`groups?id=eq.${gid}&select=name`).catch(() => []) : Promise.resolve([]),
    ]);
    return blast(mods.map(m => m.user_id), JSON.stringify({
      title: 'Quota: new report',
      body: reportFor(poster ? who(poster) : null, thingWord(what, media_path), group?.[0]?.name ?? null, reason),
      url: `${SITE_URL}/#report-${id ?? ''}`, tag: `report-${id ?? Date.now()}`,
    }));
  }

  if (kind === 'invite') {
    const { type, from_user, to_user, group_id: gid } = record ?? {};
    if (!from_user || !to_user) return new Response('ignored', { status: 200 });
    const [[from], group] = await Promise.all([
      rest(`profiles?id=eq.${from_user}&select=username,display_name`),
      gid ? rest(`groups?id=eq.${gid}&select=name`) : Promise.resolve([]),
    ]);
    if (!from) return new Response('ignored', { status: 200 });
    const isGroup = type === 'group' && group?.[0];
    return blast([to_user], JSON.stringify({
      ...socialFor(isGroup ? 'group' : 'friend', who(from), isGroup ? group[0].name : null),
      url: `${SITE_URL}/#${isGroup ? 'groups' : 'friends'}`,
      tag: `invite-${record.id ?? to_user}`,
    }));
  }

  // Somebody asked to join a group. Only its owner is told, because only its owner can answer.
  if (kind === 'join_request') {
    const { group_id: gid, user_id: asker } = record ?? {};
    if (!gid || !asker) return new Response('ignored', { status: 200 });
    const [[group], [from]] = await Promise.all([
      rest(`groups?id=eq.${gid}&select=name,created_by`),
      rest(`profiles?id=eq.${asker}&select=username,display_name`),
    ]);
    if (!group?.created_by || !from) return new Response('ignored', { status: 200 });
    return blast([group.created_by], JSON.stringify({
      ...joinRequestFor(who(from), group.name), url: `${SITE_URL}/#groups`, tag: `join-${gid}-${asker}`,
    }));
  }

  // And was let in. They are told, and so is the rest of the group, the way it is when
  // somebody accepts an invite; not the owner, who did it.
  if (kind === 'join_accepted') {
    const { group_id: gid, user_id: joined } = record ?? {};
    if (!gid || !joined) return new Response('ignored', { status: 200 });
    const [[group], members, [from]] = await Promise.all([
      rest(`groups?id=eq.${gid}&select=name,created_by`),
      rest(`group_members?group_id=eq.${gid}&user_id=neq.${joined}&muted=is.false&select=user_id`),
      rest(`profiles?id=eq.${joined}&select=username,display_name`),
    ]);
    if (!group || !from) return new Response('ignored', { status: 200 });
    await blast([joined], JSON.stringify({ ...joinAcceptedFor(group.name), url: `${SITE_URL}/#group-${gid}`, tag: `joined-${gid}` }));
    return blast(members.map((m: { user_id: string }) => m.user_id).filter((u: string) => u !== group.created_by), JSON.stringify({
      ...socialFor('joined_group', who(from), group.name), url: `${SITE_URL}/#groups`, tag: `joined-${gid}-${joined}`,
    }));
  }

  // A group came to an end. Its rows are gone, so who was in it and what it was called come
  // with the call; `people` is empty when nobody else was in it. Then its files, which were
  // written down as it went. Any that do not go now, wheelday tries again.
  if (kind === 'group_ended') {
    const { group_id: gid, name, by, people = [] } = record ?? {};
    const [from] = by ? await rest(`profiles?id=eq.${by}&select=username,display_name`).catch(() => []) : [];
    const told = people.length && name ? await blast(people, JSON.stringify({
      ...groupDeletedFor(from ? who(from) : 'The owner', name), url: `${SITE_URL}/#groups`, tag: `group-gone-${gid}`,
    })).then(r => r.json()).catch(e => ({ error: String(e) })) : { sent: 0 };
    const files = await removeGone(goneDeps(rest, SUPABASE_URL, SERVICE_KEY, removeObject))
      .catch(e => { console.error('notify: could not remove a deleted group\'s files', String(e)); return { error: String(e) }; });
    return Response.json({ told, files });
  }

  // A story is gone in a day, so its notification goes to the story rather than to a post.
  if (kind === 'story_like' || kind === 'story_reaction') {
    const { story_id, user_id: actor, emoji } = record ?? {};
    if (!story_id || !actor) return new Response('ignored', { status: 200 });
    const [[story], [from]] = await Promise.all([
      rest(`stories?id=eq.${story_id}&select=user_id`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
    ]);
    if (!story || !from || story.user_id === actor) return new Response('ignored', { status: 200 });
    return blast([story.user_id], JSON.stringify({
      ...socialFor(kind, who(from), kind === 'story_reaction' ? emoji : null),
      url: `${SITE_URL}/#story-${story.user_id}`,
      tag: kind === 'story_reaction' ? `story-reaction-${story_id}-${emoji}` : `story-like-${story_id}`,
    }));
  }

  // Somebody liked a comment. The person to tell is whoever wrote it, not whoever owns
  // the post it sits under.
  if (kind === 'comment_like') {
    const { comment_id, user_id: actor } = record ?? {};
    if (!comment_id || !actor) return new Response('ignored', { status: 200 });
    const [[comment], [from]] = await Promise.all([
      rest(`comments?id=eq.${comment_id}&select=user_id,body,post_id`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
    ]);
    if (!comment || !from || comment.user_id === actor) return new Response('ignored', { status: 200 });
    const [onPost] = await rest(`posts?id=eq.${comment.post_id}&select=group_id`);
    if (!(await hears(comment.user_id, onPost?.group_id))) return new Response('muted', { status: 200 });
    return blast([comment.user_id], JSON.stringify({
      ...socialFor('comment_like', who(from)),
      url: atLikers(`#comment-${comment_id}`),
      tag: `comment-like-${comment_id}`,
    }));
  }

  // Somebody said yes. A friendship names a pair and nothing else, so who to tell is
  // whichever half of it did not just accept.
  if (kind === 'accepted_friend') {
    const { a, b, actor } = record ?? {};
    if (!a || !b || !actor) return new Response('ignored', { status: 200 });
    const tell = actor === a ? b : a;
    const [from] = await rest(`profiles?id=eq.${actor}&select=username,display_name`);
    if (!from) return new Response('ignored', { status: 200 });
    return blast([tell], JSON.stringify({
      ...socialFor('accepted_friend', who(from)),
      url: `${SITE_URL}/#friends`, tag: `accepted-${actor}`,
    }));
  }

  // Somebody joined a group. Only when they did it themselves — create_group() and an
  // invite being written both land in the same table, and neither is news.
  if (kind === 'accepted_group') {
    const { group_id: gid, user_id: joined, actor } = record ?? {};
    if (!gid || !joined || actor !== joined) return new Response('ignored', { status: 200 });
    const [[group], members, [from]] = await Promise.all([
      rest(`groups?id=eq.${gid}&select=name`),
      rest(`group_members?group_id=eq.${gid}&user_id=neq.${joined}&muted=is.false&select=user_id`),
      rest(`profiles?id=eq.${joined}&select=username,display_name`),
    ]);
    if (!group || !from || !members.length) return new Response('nobody to notify', { status: 200 });
    return blast(members.map((m: { user_id: string }) => m.user_id), JSON.stringify({
      ...socialFor('joined_group', who(from), group.name),
      url: `${SITE_URL}/#groups`, tag: `joined-${gid}-${joined}`,
    }));
  }

  // Somebody said something. A group's chat goes to the group; a private one goes to the
  // other half of the pair. The link is the chat as the person reading it names it, which
  // for a private one is the sender rather than themselves.
  if (kind === 'message') {
    const { id, group_id: gid, a, b, user_id: actor, reply_to } = record ?? {};
    if (!actor) return new Response('ignored', { status: 200 });
    const [[from], [answered]] = await Promise.all([
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
      reply_to ? rest(`messages?id=eq.${reply_to}&select=user_id`) : Promise.resolve([]),
    ]);
    if (!from) return new Response('ignored', { status: 200 });
    // Whoever wrote what this answers, unless that is the person answering it.
    const to = answered && answered.user_id !== actor ? answered.user_id : null;
    if (gid) {
      const [[group], members] = await Promise.all([
        rest(`groups?id=eq.${gid}&select=name`),
        rest(`group_members?group_id=eq.${gid}&user_id=neq.${actor}&muted=is.false&select=user_id`),
      ]);
      if (!group) return new Response('ignored', { status: 200 });
      const [told, no] = await Promise.all([mention('message', id, actor, atMessage(gid, id), group.name), blockers(actor)]);
      const everyone = members.map((m: { user_id: string }) => m.user_id).filter((u: string) => !told.has(u) && !no.has(u));
      const url = `${SITE_URL}/#chat-g:${gid}`, tag = `chat-g-${gid}`;
      // A muted group is muted for replies too: `members` already leaves them out.
      if (to && everyone.includes(to)) {
        await blast([to], JSON.stringify({ ...chatFor(who(from), group.name, true), url, tag }));
      }
      return blast(everyone.filter((u: string) => u !== to), JSON.stringify({
        ...chatFor(who(from), group.name), url, tag,
      }));
    }
    const other = a === actor ? b : a;
    if (!other) return new Response('ignored', { status: 200 });
    return blast([other], JSON.stringify({
      ...chatFor(who(from), null, to === other),
      url: `${SITE_URL}/#chat-u:${actor}`, tag: `chat-u-${actor}`,
    }));
  }

  // A forfeit. Written once when the group is first told somebody owes, and changed once
  // when somebody else marks it paid. A row written already paid is only news to the one
  // who owed it.
  if (kind === 'forfeit' || kind === 'forfeit_paid') {
    const { group_id: gid, user_id: owes, settled_by: by, settled_at } = record ?? {};
    if (!gid || !owes) return new Response('ignored', { status: 200 });
    const [[group], [owing]] = await Promise.all([
      rest(`groups?id=eq.${gid}&select=name,forfeit`),
      rest(`profiles?id=eq.${owes}&select=username,display_name`),
    ]);
    if (!group || !owing || !group.forfeit) return new Response('ignored', { status: 200 });
    const url = `${SITE_URL}/#group-${gid}`;
    if (kind === 'forfeit_paid' || settled_at) {
      if (!by || !(await hears(owes, gid))) return new Response('muted', { status: 200 });
      const [marker] = await rest(`profiles?id=eq.${by}&select=username,display_name`);
      if (!marker) return new Response('ignored', { status: 200 });
      return blast([owes], JSON.stringify({ ...forfeitPaidFor(who(marker)), url, tag: `forfeit-${gid}-${owes}` }));
    }
    const members = await rest(`group_members?group_id=eq.${gid}&user_id=neq.${owes}&muted=is.false&select=user_id`);
    return blast(members.map((m: { user_id: string }) => m.user_id), JSON.stringify({
      ...forfeitFor(who(owing), group.forfeit), url, tag: `forfeit-${gid}-${owes}`,
    }));
  }

  // Somebody reacted to a line. Only whoever wrote it is told.
  if (kind === 'message_reaction') {
    const { message_id, user_id: actor, emoji } = record ?? {};
    if (!message_id || !actor) return new Response('ignored', { status: 200 });
    const [[msg], [from]] = await Promise.all([
      rest(`messages?id=eq.${message_id}&select=user_id,group_id,a,b`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
    ]);
    if (!msg || !from || msg.user_id === actor) return new Response('ignored', { status: 200 });
    if (!(await hears(msg.user_id, msg.group_id))) return new Response('muted', { status: 200 });
    const where = msg.group_id ? `g:${msg.group_id}` : `u:${actor}`;
    return blast([msg.user_id], JSON.stringify({
      ...socialFor('message_reaction', who(from), emoji),
      url: `${SITE_URL}/#chat-${where}`, tag: `msgreact-${message_id}-${emoji}`,
    }));
  }

  // Somebody questioned a post, or the group finished deciding about one. Everyone in the
  // group hears either way, and the person it is about hears a different sentence: they are
  // being told, not asked, because they do not get a vote on their own.
  if (kind === 'flag' || kind === 'flag_closed') {
    const { id, post_id, by_user, outcome, amount } = record ?? {};
    if (!post_id) return new Response('ignored', { status: 200 });
    const [[post], [raiser]] = await Promise.all([
      rest(`posts?id=eq.${post_id}&removed_at=is.null&select=user_id,group_id,metric,amount,challenge`),
      by_user ? rest(`profiles?id=eq.${by_user}&select=username,display_name`) : Promise.resolve([{}]),
    ]);
    if (!post) return new Response('ignored', { status: 200 });
    const members = await rest(`group_members?group_id=eq.${post.group_id}&muted=is.false&select=user_id`);
    const what = `${post.amount} ${post.challenge ? `${post.challenge} ` : ''}${post.metric}`;
    const url = id ? `${SITE_URL}/#flag-${id}` : atPost(post_id);
    // Part of it rather than the whole post (schema v69). No amount is the whole post.
    const cut = amount != null && amount < post.amount ? `${amount} of ${what}` : null;
    // The owner is told about their own; everyone else is asked. Two blasts rather than
    // one, because the same words cannot be right for both.
    const others = members.map((m: { user_id: string }) => m.user_id)
      .filter((u: string) => u !== post.user_id && (kind === 'flag_closed' || u !== by_user));
    const line = (mine: boolean) => kind === 'flag'
      ? flagFor(raiser?.username ? who(raiser) : 'Someone', what, mine)
      : verdictFor(what, outcome === 'upheld', mine, cut);
    const tag = `flag-${id ?? post_id}${kind === 'flag_closed' ? '-done' : ''}`;
    await blast([post.user_id], JSON.stringify({ ...line(true), url, tag }));
    return blast(others, JSON.stringify({ ...line(false), url, tag }));
  }

  // A comment tells whoever owns the post. A reply also tells whoever wrote the comment it
  // answers, and says it is a reply; nobody is told twice about the same one.
  if (kind === 'comment') {
    const { id, post_id, user_id: actor, reply_to } = record ?? {};
    if (!post_id || !actor) return new Response('ignored', { status: 200 });
    const [[post], [from], [answered]] = await Promise.all([
      rest(`posts?id=eq.${post_id}&removed_at=is.null&select=user_id,group_id`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
      reply_to ? rest(`comments?id=eq.${reply_to}&select=user_id`) : Promise.resolve([]),
    ]);
    if (!post || !from) return new Response('ignored', { status: 200 });
    const url = id ? atComment(id) : atPost(post_id);
    const to = answered && answered.user_id !== actor ? answered.user_id : null;
    const [group] = await rest(`groups?id=eq.${post.group_id}&select=name`).catch(() => []);
    const [told, no] = await Promise.all([mention('comment', id, actor, url, group?.name ?? null), blockers(actor)]);
    if (to && !told.has(to) && !no.has(to) && await hears(to, post.group_id)) {
      await blast([to], JSON.stringify({ ...socialFor('reply', who(from)), url, tag: `reply-${reply_to}` }));
    }
    if (post.user_id === actor || post.user_id === to || told.has(post.user_id) || no.has(post.user_id) || !(await hears(post.user_id, post.group_id))) {
      return new Response(to ? 'replied' : 'ignored', { status: 200 });
    }
    return blast([post.user_id], JSON.stringify({
      ...socialFor('comment', who(from)), url, tag: `comment-${post_id}`,
    }));
  }

  if (kind === 'like' || kind === 'reaction') {
    const { post_id, user_id: actor, emoji } = record ?? {};
    if (!post_id || !actor) return new Response('ignored', { status: 200 });
    const [[post], [from]] = await Promise.all([
      rest(`posts?id=eq.${post_id}&removed_at=is.null&select=user_id,group_id`),
      rest(`profiles?id=eq.${actor}&select=username,display_name`),
    ]);
    // Nobody needs telling about their own.
    if (!post || !from || post.user_id === actor) return new Response('ignored', { status: 200 });
    if (!(await hears(post.user_id, post.group_id))) return new Response('muted', { status: 200 });
    return blast([post.user_id], JSON.stringify({
      ...socialFor(kind, who(from), kind === 'reaction' ? emoji : null),
      url: atLikers(`#post-${post_id}`),
      // A reaction is tagged by the emoji so two different ones do not replace each other.
      tag: kind === 'reaction' ? `reaction-${post_id}-${emoji}` : `${kind}-${post_id}`,
    }));
  }

  if (!record?.group_id) return new Response('ignored', { status: 200 });
  const { group_id, user_id, metric, amount, day, challenge } = record;

  // The whole row rather than named columns: a project that has not run v60 has no schedule
  // column, and naming one it lacks would fail the request and send nothing at all.
  const [[group], [poster], members] = await Promise.all([
    rest(`groups?id=eq.${group_id}&select=*`),
    rest(`profiles?id=eq.${user_id}&select=username,display_name`),
    rest(`group_members?group_id=eq.${group_id}&user_id=neq.${user_id}&muted=is.false&select=user_id`),
  ]);
  if (!group || !poster || !members.length) return new Response('nobody to notify', { status: 200 });
  // A month's or a year's goal is a total, so what counts is the stretch so far; anything
  // else is measured against the day. Either way it already includes the row that fired this.
  const from = totalFrom(group.schedule, day);
  const dayPosts = await rest(`posts?group_id=eq.${group_id}&user_id=eq.${user_id}&day=gte.${from}&day=lte.${day}&removed_at=is.null&select=metric,amount`);

  // Who still owes something here, each on their own clock (v73). Only they are told it is
  // their turn; anybody done, or on a day off, gets the same news without the nudge. If the
  // question cannot be answered nobody is nudged: the news is still right, and "your turn"
  // to somebody who is finished is not.
  const owing = new Set<string>((await rest('rpc/group_owing', { method: 'POST', body: JSON.stringify({ p_group: group_id }) })
    .catch(e => { console.error('notify: group_owing failed', String(e)); return []; }) as { user_id: string }[]).map(r => r.user_id));
  const ids = members.map((m: { user_id: string }) => m.user_id);
  // The post's id picks the wording, so a run of posts does not all read the same.
  const note = (nudge: boolean) => JSON.stringify({
    ...messageFor(poster.display_name || poster.username, metric, amount, group.quotas ?? [], dayPosts, challenge, group.name, group.schedule, Number(record.id) || 0, nudge),
    url: atPost(record.id), tag: `group-${group_id}`,
  });
  await blast(ids.filter((u: string) => owing.has(u)), note(true));
  return blast(ids.filter((u: string) => !owing.has(u)), note(false));
});
