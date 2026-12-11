// node --experimental-strip-types supabase/functions/apple/secret.test.ts
// The client secret is checked the way Apple checks it: the signature against the public
// half of the key, and the claims Apple reads. A throwaway key, generated here.
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { clientSecret, tokenSub } from './index.ts';

const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); console.log('  ok  ' + msg); };
const { privateKey, publicKey } = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const der = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', privateKey)).toString('base64');
// As it would be pasted into a secret: PEM, with its newlines written as \n.
const pem = `-----BEGIN PRIVATE KEY-----\\n${der.match(/.{1,64}/g)!.join('\\n')}\\n-----END PRIVATE KEY-----`;
const now = Date.UTC(2026, 11, 10);
const jwt = await clientSecret({ teamId: 'TEAM123456', keyId: 'KEY1234567', clientId: 'app.hitquota.quota', privateKey: pem, now });
const [h, b, s] = jwt.split('.');
const dec = (x: string) => JSON.parse(Buffer.from(x, 'base64url').toString());
ok(dec(h).alg === 'ES256' && dec(h).kid === 'KEY1234567', 'the header names ES256 and the key');
const c = dec(b);
ok(c.iss === 'TEAM123456' && c.sub === 'app.hitquota.quota' && c.aud === 'https://appleid.apple.com', '  the claims are the team, the app and Apple');
ok(c.iat === now / 1000 && c.exp - c.iat === 300, '  and it lasts five minutes');
ok(await webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, Buffer.from(s, 'base64url'), new TextEncoder().encode(`${h}.${b}`)),
  '  and the signature checks out against the public key');
ok(tokenSub(`x.${Buffer.from(JSON.stringify({ sub: '001.abc' })).toString('base64url')}.y`) === '001.abc' && tokenSub('junk') === '',
  'who an ID token is about, and nobody for one that is not');
