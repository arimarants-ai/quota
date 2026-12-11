// Sign in with Apple, the part Apple asks of the server: the connection to somebody's Apple
// ID is cut when they delete their account (App Review guideline 5.1.1(v)).
//
// To cut it Apple wants a refresh token, and that only comes from trading in the one-time
// authorization code the phone's Apple sheet hands back at sign-in. So:
//   {action: 'link', code}  right after a sign-in with Apple: the code is traded for a
//                           refresh token, kept in public.apple_tokens (schema v68), which
//                           row security closes to everybody but the service role.
//   {action: 'revoke'}      from deleteAccount(), before the account goes: Apple is told to
//                           revoke the token, and the row is deleted.
// Whoever calls is the person it is about: the user comes from their own session.
//
// Needs four secrets, none of which is in this repository:
//   APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (the .p8 file's text, PEM and all),
//   APPLE_CLIENT_ID (app.hitquota.quota: the native app's codes are issued to its bundle ID).
// Without them both actions answer {skipped: true}, so nothing breaks before they are set.
const env = (k: string) => (typeof Deno !== 'undefined' ? Deno.env.get(k) : '') || '';
const SUPABASE_URL = env('SUPABASE_URL');
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const APPLE = 'https://appleid.apple.com';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });

const b64url = (b: Uint8Array | string) =>
  btoa(typeof b === 'string' ? b : String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// The client secret Apple asks for in place of a password: a JWT signed ES256 with the
// Sign in with Apple key. Five minutes is plenty for the one call it is made for.
export async function clientSecret(o: { teamId: string; keyId: string; clientId: string; privateKey: string; now?: number }) {
  const pem = o.privateKey.replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const iat = Math.floor((o.now ?? Date.now()) / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: o.keyId }));
  const body = b64url(JSON.stringify({ iss: o.teamId, iat, exp: iat + 300, aud: APPLE, sub: o.clientId }));
  // WebCrypto signs ECDSA as r||s, which is the form a JWS wants.
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

// Who an Apple ID token is about. It came straight from Apple over TLS, so it is read, not
// verified: it is only used to check the code belongs to the Apple ID on this account.
export const tokenSub = (idToken: string) => {
  try { return JSON.parse(atob(idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub || ''; } catch { return ''; }
};

const rest = (path: string, init: RequestInit = {}) => fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
  ...init,
  headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
});

if (typeof Deno !== 'undefined') Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const who = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, Authorization: req.headers.get('Authorization') || '' } });
  if (!who.ok) return json({ error: 'not signed in' }, 401);
  const user = await who.json();
  const { action, code } = await req.json().catch(() => ({}));

  const [teamId, keyId, privateKey, clientId] = ['APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY', 'APPLE_CLIENT_ID'].map(env);
  if (!teamId || !keyId || !privateKey || !clientId) return json({ skipped: true });
  const secret = await clientSecret({ teamId, keyId, clientId, privateKey });
  const form = (f: Record<string, string>) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: secret, ...f }) });

  if (action === 'link') {
    if (typeof code !== 'string' || !code) return json({ error: 'no code' }, 400);
    const res = await fetch(`${APPLE}/auth/token`, form({ grant_type: 'authorization_code', code }));
    if (!res.ok) { console.error('Apple refused the code', res.status, await res.text()); return json({ linked: false }, 502); }
    const t = await res.json();
    const apple = (user.identities || []).find((i: { provider: string }) => i.provider === 'apple');
    if (!t.refresh_token || !apple || tokenSub(t.id_token || '') !== (apple.identity_data?.sub || apple.id)) return json({ linked: false }, 400);
    const up = await rest('apple_tokens', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ user_id: user.id, refresh_token: t.refresh_token, updated_at: new Date().toISOString() }) });
    if (!up.ok) { console.error('apple_tokens', up.status, await up.text()); return json({ linked: false }, 500); }
    return json({ linked: true });
  }

  if (action === 'revoke') {
    const rows = await (await rest(`apple_tokens?user_id=eq.${user.id}&select=refresh_token`)).json().catch(() => []);
    if (!Array.isArray(rows) || !rows.length) return json({ revoked: false });
    const res = await fetch(`${APPLE}/auth/revoke`, form({ token: rows[0].refresh_token, token_type_hint: 'refresh_token' }));
    if (!res.ok) { console.error('Apple refused the revoke', res.status, await res.text()); return json({ revoked: false }, 502); }
    await rest(`apple_tokens?user_id=eq.${user.id}`, { method: 'DELETE' });
    return json({ revoked: true });
  }
  return json({ error: 'unknown action' }, 400);
});
